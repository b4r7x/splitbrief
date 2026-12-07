import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { canonicalizeProjectDir } from '../../../src/cli/setup.js';
import { configPath } from '../../../src/core/config/load/document.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import type { Config } from '../../../src/core/schemas/config.js';
import { readRunRecord } from '../../../src/core/sessions/run/record-io.js';
import { plainUserMessage } from '../../../src/core/types/user-input.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import type { EngineEvent } from '../../../src/engine/events/types.js';
import { runWorkflow } from '../../../src/engine/orchestrator/run/workflow.js';
import { prepareExecution } from '../../../src/engine/runners/prepare-execution/prepare.js';
import { openRunByline } from '#testing/helpers/byline.js';
import { requestBoundaryPause } from '../../../src/features/workflow/run-requests/boundary.js';
import { clearAllHandlers } from '../../../src/features/workflow/run-requests/registry.js';
import { resumeParkedRun } from '../../../src/features/workflow/run-requests/stop-resume.js';
import { runTuiWorkflow } from '../../../src/features/workflow/run-loop/start.js';
import { createProcessScope } from '../../../src/lib/process/registry.js';
import { configStore } from '../../../src/stores/project/config.js';
import { feedbackStore } from '../../../src/stores/ui/feedback.js';
import { stopStore } from '../../../src/stores/workflow/stop.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import {
  cli,
  createStopContinueFixture,
  readState,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';
import { transcriptText } from '../helpers/transcript-text.js';

const files = ['src/alpha.mjs', 'src/beta.mjs'];
const tasks = files.map((file, index) => {
  const id = index === 0 ? 'T001' : 'T002';
  return makeTaskSpec({
    id,
    title: `Write ${file}`,
    suggestedFiles: [file],
    criteria: [`C${index + 1}`],
    checks: [{ id: `${id}-K1`, kind: 'test', value: file }],
  });
});
const review = { kind: 'review', cycle: 0 };
const stopped = 'Stopped before the review';

let fixture: StopContinueFixture | undefined;
let restorePath: (() => void) | undefined;

afterEach(() => {
  clearAllHandlers();
  resetAllStores();
  restorePath?.();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (fixture !== undefined) cleanupTempDir(fixture.tmpDir);
  fixture = undefined;
  restorePath = undefined;
});

async function parkOnSavedSeat({
  reviewer = 'replacement',
  lastBrief = false,
  cadence = 'task',
}: {
  reviewer?: 'replacement' | 'none' | 'disk-restore';
  lastBrief?: boolean;
  cadence?: 'task' | 'end';
} = {}) {
  const result = await runReviewReplay({
    lastBrief,
    cadence,
    onFirstBrief: (projectDir, config, replacement) => {
      writeConfig(projectDir, {
        ...config,
        reviewer: reviewer === 'replacement' ? replacement : 'none',
      });
      configStore.reloadIfChanged();
      if (reviewer === 'disk-restore') {
        writeConfig(projectDir, { ...config, reviewer: replacement });
      }
    },
    stopWhen: (event) => event.type === 'turn_interrupted',
  });
  const { target, ref, callsPath } = result;
  const state = readState(target, ref.sessionId);
  expect(state.pendingScheduledReview).toEqual(
    cadence === 'task' ? { afterTaskId: 'T001' } : undefined,
  );
  expect(state.tasks.map((task) => task.status)).toEqual(
    lastBrief ? ['done'] : ['done', 'pending'],
  );
  expect(readFileSync(callsPath, 'utf8')).toBe('build T001\n');
  return result;
}

async function runReviewReplay({
  lastBrief = false,
  cadence = 'task',
  onFirstBrief,
  stopWhen,
  onPark,
}: {
  lastBrief?: boolean;
  cadence?: 'task' | 'end';
  onFirstBrief?: (projectDir: string, config: Config, replacement: Config['planner']) => void;
  stopWhen: (event: EngineEvent) => boolean;
  onPark?: (projectDir: string, config: Config, state: ReturnType<typeof readState>) => void;
}) {
  const target = createStopContinueFixture(() => '', { isolation: 'none' });
  fixture = target;
  restorePath = activateSafeCliShimPath(target.tmpDir);
  vi.stubEnv('XDG_STATE_HOME', target.stateHome);
  const offline = join(target.tmpDir, 'offline.mjs');
  writeFileSync(
    offline,
    "globalThis.fetch = async () => { throw new Error('Network disabled'); };\n",
  );
  vi.stubEnv('NODE_OPTIONS', `--import=${offline}`);
  vi.stubGlobal('fetch', async () => {
    throw new Error('Network disabled');
  });

  const projectDir = await canonicalizeProjectDir({ project: target.projectDir });
  const callsPath = join(target.tmpDir, 'calls.txt');
  const plannerPath = join(target.tmpDir, 'planner.mjs');
  const implementerPath = join(target.tmpDir, 'implementer.mjs');
  const reviewerPath = join(target.tmpDir, 'saved-reviewer.mjs');
  const briefs = tasks.slice(0, lastBrief ? 1 : tasks.length);
  const plan = makePlanProposal({
    summary: 'Add the requested modules.',
    criteria: briefs.map((task, index) => ({
      id: `C${index + 1}`,
      text: `${task.title} with a value export.`,
      checkIds: [`${task.id}-K1`],
    })),
    tasks: briefs,
  });
  writeFileSync(
    plannerPath,
    `for await (const chunk of process.stdin) void chunk;
console.log(${JSON.stringify(JSON.stringify({ result: plan }))});
`,
  );
  writeFileSync(
    implementerPath,
    `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const task = ${JSON.stringify(tasks)}.find((task) => prompt.includes('## Task: ' + task.title));
if (!task) throw new Error('Unexpected brief: ' + prompt);
appendFileSync(${JSON.stringify(callsPath)}, 'build ' + task.id + '\\n');
mkdirSync('src', { recursive: true });
writeFileSync(task.suggestedFiles[0], 'export const value = 1;\\n');
`,
  );
  writeFileSync(
    reviewerPath,
    `import { appendFileSync } from 'node:fs';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const ids = (label) => prompt.match(new RegExp('^' + label + ' (.+)$', 'm'))[1].split(', ');
const taskIds = ids('Task ids:');
appendFileSync(${JSON.stringify(callsPath)}, 'review ' + taskIds.join(',') + '\\n');
console.log(JSON.stringify({
  tasks: taskIds.map((id) => ({ id, plan: 'met', note: '' })),
  criteria: ids('Criterion ids:').map((id) => ({ id, status: 'pass', evidence: 'Export present.' })),
  findings: [],
  fixTasks: [],
  rejected: [],
  ask: null,
}));
`,
  );

  const base = loadConfig(projectDir).config;
  if (base.planner.kind !== 'shell' || base.implementer.kind !== 'agent') {
    throw new Error('Expected fixture runners');
  }
  const replacement = { ...base.planner, model: 'review-fixture', args: [reviewerPath] };
  const config = {
    ...base,
    planner: { ...base.planner, args: [plannerPath] },
    implementer: { ...base.implementer, args: [implementerPath] },
    reviewer: { ...replacement, model: 'original-review-fixture' },
    workflow: { ...base.workflow, review: cadence },
  };
  writeConfig(projectDir, config);
  configStore.load(projectDir);

  const controller = new AbortController();
  const prepared = await prepareExecution({
    projectDir,
    feature: plan.summary,
    effectiveConfig: config,
    configWarnings: [],
    policy: {
      purpose: 'new-workflow',
      interaction: 'headless',
      allowRepoRunners: true,
      allowHooks: false,
      unverifiedAuth: 'allowed',
    },
    signal: controller.signal,
  });
  if (prepared.kind !== 'prepared') throw new Error(`Preparation returned ${prepared.kind}`);

  const ref = prepared.execution.session.ref;
  const live: EngineEvent[] = [];
  const offPark = stopStore.subscribe(() => {
    if (onPark === undefined || stopStore.get().phase !== 'parked') return;
    offPark();
    onPark(projectDir, config, readState(target, ref.sessionId));
  });
  try {
    await runTuiWorkflow({
      prepared: prepared.execution,
      controller,
      scope: createProcessScope(),
      abortedRef: { current: false },
      retentionNoticeHandled: { current: true },
      steer: undefined,
      resumeCause: undefined,
      selectedSkills: undefined,
      continueAtRest: undefined,
      prepareExecution,
      settleRun: async (ref) => readRunRecord(ref, configStore.reviewNone()),
      continuation: {
        runId: 0,
        inlineResume: undefined,
        setInlineResume: vi.fn(),
        handleResume: vi.fn(),
      },
      inputMode: {
        mode: 'normal',
        hint: '',
        questionEpoch: 0,
        setReviewMode: async () => ({ approved: true }),
        setQuestionMode: async () => {
          throw new Error('Unexpected question');
        },
        resolve: vi.fn(),
        resetMode: vi.fn(),
      },
      runWorkflow: (options) =>
        runWorkflow({
          ...options,
          tuiSink: (event) => {
            options.tuiSink?.(event);
            live.push(event);
            if (event.type === 'task_started' && event.taskId === 'T001') {
              onFirstBrief?.(projectDir, config, replacement);
            }
            if (stopWhen(event)) controller.abort();
          },
        }),
    });
  } finally {
    offPark();
  }
  return { target, ref, live, callsPath };
}

function statusCommand(target: StopContinueFixture, projectDir: string) {
  return spawnCli({
    args: ['dist/cli.js', 'status', '--project', projectDir],
    stateHome: target.stateHome,
    timeoutMs: 60_000,
  });
}

function reopenedByline(status: ReturnType<typeof readRunRecord>['status']) {
  return openRunByline({
    status,
    width: 120,
    now: 0,
    wait: null,
    planCard: false,
    failure: null,
    continuable: true,
  });
}

it('Stop now as T001 passes leaves its review for headless Continue before T002', async () => {
  const { target, ref, callsPath, live } = await runReviewReplay({
    stopWhen: (event) => event.type === 'task_completed' && event.taskId === 'T001',
  });
  expect(readFileSync(callsPath, 'utf8')).toBe('build T001\n');
  expect.soft(live.find((event) => event.type === 'turn_interrupted')).toMatchObject({
    step: review,
  });

  const continued = await cli(target, ['continue', ref.sessionId]);
  expect(continued.exitCode, continued.stderr).toBe(0);
  expect(continued.stdout).toContain('task review T001: passed');
  expect(readFileSync(callsPath, 'utf8').trim().split('\n')).toEqual([
    'build T001',
    'review T001',
    'build T002',
    'review T001,T002',
    'review T001,T002',
  ]);
});

it('the live stop row and reopened byline say Stopped before the review', async () => {
  const { ref, live } = await parkOnSavedSeat();
  const record = readRunRecord(ref, false);
  const { events } = await readRunEvents(ref);
  const park = events.find((event) => event.type === 'turn_interrupted');

  expect.soft(transcriptText(live)).toContain(stopped);
  expect.soft(reopenedByline(record.status)).toContain(stopped);
  expect.soft(park).toMatchObject({ step: review, at: 'boundary', cause: 'seat-change' });
  expect(record.status).toMatchObject({ kind: 'open', resumeAt: review });
});

it('restoring the original reviewer on disk reviews T001 without a stop', async () => {
  const { live, callsPath } = await runReviewReplay({
    onFirstBrief: (projectDir, config) => {
      const original = readFileSync(configPath(projectDir), 'utf8');
      writeConfig(projectDir, { ...config, reviewer: 'none' });
      configStore.reloadIfChanged();
      writeFileSync(configPath(projectDir), original);
    },
    stopWhen: (event) => event.type === 'turn_interrupted',
  });

  expect.soft(live.find((event) => event.type === 'turn_interrupted')).toBeUndefined();
  expect(live.find((event) => event.type === 'review_started')).toMatchObject({
    scope: 'task',
    afterTaskId: 'T001',
  });
  expect(readFileSync(callsPath, 'utf8')).toContain('review T001\n');
});

it('a malformed config preserves the requested pause and Continue validates the file again', async () => {
  const steer = plainUserMessage('');
  const notices: ReturnType<typeof feedbackStore.get>[] = [];
  onTestFinished(feedbackStore.subscribe(() => notices.push(feedbackStore.get())));
  const onPark = vi.fn(
    (projectDir: string, config: Config, state: ReturnType<typeof readState>) => {
      const refused = resumeParkedRun(steer);
      const stillParked = stopStore.get().phase;
      writeConfig(projectDir, config);
      const resumed = resumeParkedRun(steer);
      return { state, refused, stillParked, resumed };
    },
  );
  const { ref, live } = await runReviewReplay({
    onFirstBrief: (projectDir) => {
      requestBoundaryPause();
      writeFileSync(configPath(projectDir), 'reviewer: [\n');
    },
    stopWhen: (event) => event.type === 'task_started' && event.taskId === 'T002',
    onPark,
  });
  const step = { kind: 'brief', taskId: 'T002', attempt: 0 };
  const { events } = await readRunEvents(ref);
  const stop = events.find((event) => event.type === 'turn_interrupted');
  expect.soft(stop).toMatchObject({ step, at: 'boundary' });
  expect.soft(stop).not.toHaveProperty('cause');
  expect.soft(transcriptText(live)).toContain('Stopped before T002');
  expect.soft(notices).toContainEqual(
    expect.objectContaining({
      severity: 'error',
      message: expect.stringContaining('config.yaml'),
    }),
  );
  expect(onPark).toHaveReturnedWith(
    expect.objectContaining({
      state: expect.objectContaining({ interruptedStep: expect.objectContaining({ step }) }),
      refused: expect.stringContaining('config.yaml'),
      stillParked: 'parked',
      resumed: true,
    }),
  );
  expect(live).toContainEqual(
    expect.objectContaining({ type: 'workflow_resumed', inProcess: true }),
  );
});

it.each([
  { mode: '--plain', reviewer: 'replacement' },
  { mode: '--json', reviewer: 'replacement' },
  { mode: '--plain', reviewer: 'disk-restore' },
] as const)(
  '$mode continuation after $reviewer matches the stop and reviews T001 before building T002',
  async ({ mode, reviewer }) => {
    const { target, ref, callsPath, live } = await parkOnSavedSeat({ reviewer });
    expect.soft(transcriptText(live)).toContain(stopped);
    expect.soft(live.find((event) => event.type === 'turn_interrupted')).toMatchObject({
      at: 'boundary',
      cause: 'seat-change',
      step: review,
    });
    const before = readRunRecord(ref, false).status;
    const status = await statusCommand(target, ref.projectDir);
    expect.soft(status.exitCode).toBe(0);
    expect.soft(status.stdout).toMatch(/^Task:\s+2\/2\nResume at: the review$/m);
    const controller = new AbortController();
    const continuing = spawnCli({
      args: [
        'dist/cli.js',
        'continue',
        ref.sessionId,
        mode,
        '--allow-repo-runners',
        '--project',
        ref.projectDir,
      ],
      stateHome: target.stateHome,
      reapProjectDir: ref.projectDir,
      signal: controller.signal,
      timeoutMs: 60_000,
    });

    try {
      await vi.waitFor(() => expect(readFileSync(callsPath, 'utf8')).toContain('build T002\n'), {
        timeout: 60_000,
      });
    } finally {
      controller.abort();
      await continuing;
    }
    const { stdout } = await continuing;
    if (mode === '--plain') {
      expect(stdout).toContain('task review T001: passed');
    } else {
      const firstReview = stdout
        .split('\n')
        .find((line) => line.includes('"type":"review_started"'));
      if (firstReview === undefined) throw new Error(`Missing review event in ${stdout}`);
      expect(JSON.parse(firstReview)).toMatchObject({
        type: 'event',
        data: { type: 'review_started', scope: 'task', afterTaskId: 'T001' },
      });
    }
    expect(readFileSync(callsPath, 'utf8').trim().split('\n').slice(0, 3)).toEqual([
      'build T001',
      'review T001',
      'build T002',
    ]);
    const { events } = await readRunEvents(ref);
    expect(events.find((event) => event.type === 'review_started')).toMatchObject({
      scope: 'task',
      afterTaskId: 'T001',
    });
    expect(before).toMatchObject({ kind: 'open', resumeAt: review });
  },
);

it('saving REVIEW None during T001 parks before T002 and continues on BUILD', async () => {
  const { target, ref, callsPath, live } = await parkOnSavedSeat({ reviewer: 'none' });
  const brief = { kind: 'brief', taskId: 'T002', attempt: 0 };
  expect.soft(readState(target, ref.sessionId).interruptedStep).toMatchObject({
    cut: 'boundary',
    step: brief,
  });
  expect.soft(live.find((event) => event.type === 'turn_interrupted')).toMatchObject({
    at: 'boundary',
    cause: 'seat-change',
    step: brief,
  });
  expect.soft(transcriptText(live)).toContain('Stopped before T002');
  const status = await statusCommand(target, ref.projectDir);
  expect.soft(status.exitCode).toBe(0);
  expect.soft(status.stdout).toMatch(/^Task:\s+2\/2\nResume at: T002$/m);

  const continued = await spawnCli({
    args: [
      'dist/cli.js',
      'continue',
      ref.sessionId,
      '--plain',
      '--allow-repo-runners',
      '--project',
      ref.projectDir,
    ],
    stateHome: target.stateHome,
    reapProjectDir: ref.projectDir,
    timeoutMs: 60_000,
  });
  expect(continued.exitCode, continued.stderr).toBe(0);
  expect(readFileSync(callsPath, 'utf8')).toBe('build T001\nbuild T002\n');
  expect(continued.stdout).toContain('review: none (REVIEW is None)');
});

it.each(['task', 'end'] as const)(
  'stops before completion after the last checkout brief on REVIEW None with %s cadence',
  async (cadence) => {
    const { target, ref, callsPath, live } = await parkOnSavedSeat({
      reviewer: 'none',
      lastBrief: true,
      cadence,
    });
    const text = 'Stopped before completion';
    const completion = { kind: 'completion' };
    const { events } = await readRunEvents(ref);
    expect.soft(transcriptText(live)).toContain(text);
    expect.soft(reopenedByline(readRunRecord(ref, true).status)).toContain(text);
    expect.soft(events.find((event) => event.type === 'turn_interrupted')).toMatchObject({
      at: 'boundary',
      cause: 'seat-change',
      step: completion,
    });
    const continued = await spawnCli({
      args: [
        'dist/cli.js',
        'continue',
        ref.sessionId,
        '--plain',
        '--allow-repo-runners',
        '--project',
        ref.projectDir,
      ],
      stateHome: target.stateHome,
      reapProjectDir: ref.projectDir,
      timeoutMs: 60_000,
    });
    expect(continued.exitCode, continued.stderr).toBe(0);
    expect(readFileSync(callsPath, 'utf8')).toBe('build T001\n');
    expect(continued.stdout).toContain('review: none (REVIEW is None)');
  },
);
