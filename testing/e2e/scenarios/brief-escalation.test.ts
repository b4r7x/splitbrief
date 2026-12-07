import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineEvent } from '../../../src/engine/events/types.js';
import { BuildProgressBlock } from '../../../src/features/workflow/components/build-progress.js';
import { hydrateRun } from '../../../src/features/workflow/run-history.js';
import { loadEvents } from '../../../src/stores/workflow/actions/load.js';
import { InputFooter } from '../../../src/features/workflow/components/input-footer.js';
import { configStore } from '../../../src/stores/project/config.js';
import { addEvent } from '../../../src/stores/workflow/actions/event.js';
import { resetWorkflow } from '../../../src/stores/workflow/actions/reset.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { readyToApplyGuidance } from '../../../src/cli/sessions/resolve.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import type { ConsultAnswer } from '../../../src/core/schemas/consult.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { readRunRecord } from '../../../src/core/sessions/run/record-io.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { passingVerdict } from '#testing/helpers/typed-planner.js';
import type { IsolationStrategy } from '../../../src/core/schemas/enums.js';
import { plainUserMessage } from '../../../src/core/types/user-input.js';
import { applyRecoveryAction } from '../../../src/engine/orchestrator/recovery/actions/apply.js';
import { createRecoveryBus } from '../../../src/engine/orchestrator/recovery/bus.js';
import {
  cli,
  createStopContinueFixture,
  readState,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

const RUN_TIMEOUT_MS = 100_000;

const alpha = makeTaskSpec({
  id: 'T001',
  title: 'Add the alpha value',
  intent: 'Return the alpha value.',
  criteria: ['C1'],
  suggestedFiles: ['src/alpha.mjs', 'src/alpha.test.mjs'],
  checks: [{ id: 'T001-K1', kind: 'test', value: 'src/alpha.test.mjs' }],
});
const beta = makeTaskSpec({
  id: 'T002',
  title: 'Add the beta value',
  intent: 'Return the beta value.',
  criteria: ['C2'],
  suggestedFiles: ['src/beta.mjs', 'src/beta.test.mjs'],
  checks: [{ id: 'T002-K1', kind: 'test', value: 'src/beta.test.mjs' }],
});
const plan = makePlanProposal({
  summary: 'Add two independently tested values.',
  decisions: [],
  criteria: [
    { id: 'C1', text: 'Alpha is the string alpha.', checkIds: ['T001-K1'] },
    { id: 'C2', text: 'Beta is the string beta.', checkIds: ['T002-K1'] },
  ],
  tasks: [alpha, beta],
});
const consult: ConsultAnswer = {
  answer: {
    diagnosis: 'The beta value does not match the value its test expects.',
    action: 'guidance',
    instructions: 'Export the string beta from src/beta.mjs.',
    context: null,
  },
};
const QUESTION = 'Which value should beta export: the string beta or the attempt number?';
const askUser: ConsultAnswer = {
  answer: {
    diagnosis: 'The guidance did not move the failure; the brief leaves the value open.',
    action: 'ask-user',
    question: QUESTION,
    whyOnlyUserCanAnswer: 'Only you know which value the product needs.',
    choices: null,
    default: null,
  },
};
const ALPHA_FILES = {
  'src/alpha.mjs': "export const alpha = 'alpha';\n",
  'src/alpha.test.mjs':
    "import { strict as assert } from 'node:assert';\nimport { alpha } from './alpha.mjs';\nassert.equal(alpha, 'alpha');\n",
};
const BETA_TEST =
  "import { strict as assert } from 'node:assert';\nimport { beta } from './beta.mjs';\nassert.equal(beta, 'beta');\n";
const HALT_ACTIONS = ['retry-same-worker', 'decide-for-me', 'skip-current-task', 'end-run'];
const HALT_MESSAGE = 'T002 needs your answer';
const HALT_CALLS = [
  'plan',
  'implement T001',
  'task-review',
  'implement T002',
  'consult',
  'implement T002',
  'consult',
];

let fixture: StopContinueFixture | undefined;
let restorePath: (() => void) | undefined;

afterEach(() => {
  restorePath?.();
  vi.unstubAllEnvs();
  if (fixture !== undefined) cleanupTempDir(fixture.tmpDir);
  fixture = undefined;
  restorePath = undefined;
});

/**
 * The planner answers the plan, its first consult with guidance and every later consult with a
 * question that has no default, and each task and final review with every id its prompt lists. The implementer lands T001, and writes T002's files on every attempt
 * with a value its test never accepts. The `task` review cadence runs each brief's checks at its
 * gate, so T002's check fails every attempt and the ladder escalates.
 */
function writeRunners(target: StopContinueFixture, callsPath: string) {
  const plannerPath = join(target.tmpDir, 'planner.mjs');
  const implementerPath = join(target.tmpDir, 'implementer.mjs');
  const passing = passingVerdict({
    kind: 'final',
    taskIds: [alpha.id, beta.id],
    criterionIds: ['C1', 'C2'],
  });
  writeFileSync(
    plannerPath,
    `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
let kind;
let answer;
if (prompt.includes('# Final Implementation Review') || prompt.includes('# Task Implementation Review')) {
  kind = prompt.includes('# Final Implementation Review') ? 'final-review' : 'task-review';
  const ids = (label) => {
    const match = prompt.match(new RegExp('^' + label + ' (.+)$', 'm'));
    if (!match) throw new Error('Missing required ids: ' + label);
    return match[1].split(',').map((id) => id.trim()).filter((id) => id !== '' && id !== 'none');
  };
  const passing = ${JSON.stringify(passing)};
  answer = {
    ...passing,
    tasks: ids('Task ids:').map((id) => passing.tasks.find((task) => task.id === id)),
    criteria: ids('Criterion ids:').map((id) => passing.criteria.find((criterion) => criterion.id === id)),
  };
} else if (prompt.includes('# Consult on a failing task') || prompt.includes('# Consult continued')) {
  kind = 'consult';
  const callsPath = ${JSON.stringify(callsPath)};
  const consults = existsSync(callsPath)
    ? readFileSync(callsPath, 'utf8').split('\\n').filter((line) => line.includes('"kind":"consult"')).length
    : 0;
  answer = consults === 0 ? ${JSON.stringify(consult)} : ${JSON.stringify(askUser)};
} else if (prompt.includes('# Plan the change')) {
  kind = 'plan';
  answer = ${JSON.stringify({ result: plan })};
} else {
  throw new Error('Unexpected prompt: ' + prompt);
}
appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify({ kind }) + '\\n');
process.stdout.write(JSON.stringify(answer));
`,
  );
  writeFileSync(
    implementerPath,
    `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
const title = prompt.match(/^## Task: (.+)$/m)?.[1];
const taskId = title === ${JSON.stringify(alpha.title)} ? 'T001' : title === ${JSON.stringify(beta.title)} ? 'T002' : undefined;
if (taskId === undefined) throw new Error('Unexpected brief: ' + prompt);
const callsPath = ${JSON.stringify(callsPath)};
const earlier = existsSync(callsPath)
  ? readFileSync(callsPath, 'utf8').split('\\n').filter((line) => line.includes('"taskId":"' + taskId + '"')).length
  : 0;
appendFileSync(callsPath, JSON.stringify({ kind: 'implement', taskId }) + '\\n');
const files = taskId === 'T001'
  ? ${JSON.stringify(ALPHA_FILES)}
  : {
      'src/beta.mjs': "export const beta = 'attempt " + (earlier + 1) + "';\\n",
      'src/beta.test.mjs': ${JSON.stringify(BETA_TEST)},
    };
for (const [file, source] of Object.entries(files)) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, source);
}
console.log('Implemented ' + taskId);
`,
  );
  const config = loadConfig(target.projectDir).config;
  if (config.planner.kind !== 'shell' || config.implementer.kind !== 'agent') {
    throw new Error('Expected local shell and agent fixture runners');
  }
  writeConfig(target.projectDir, {
    ...config,
    planner: { ...config.planner, args: [plannerPath] },
    implementer: { ...config.implementer, args: [implementerPath] },
    validation: { ...config.validation, testCommand: 'node --test' },
    workflow: { ...config.workflow, review: 'task' },
  });
}

function readCalls(callsPath: string): string[] {
  return readFileSync(callsPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => {
      const call: { kind: string; taskId?: string } = JSON.parse(line);
      return call.taskId === undefined ? call.kind : `${call.kind} ${call.taskId}`;
    });
}

/** Starts the run headless and returns once the planner asked a question about T002 that nobody answered and the run halted. */
async function startEscalatingRun(isolation: IsolationStrategy = 'worktree') {
  const target = createStopContinueFixture(() => '', { isolation });
  fixture = target;
  restorePath = activateSafeCliShimPath(target.tmpDir);
  const offlinePath = join(target.tmpDir, 'offline.mjs');
  writeFileSync(
    offlinePath,
    "globalThis.fetch = async () => { throw new Error('E2E network disabled'); };\n",
  );
  vi.stubEnv('NODE_OPTIONS', `--import=${offlinePath}`);
  const callsPath = join(target.tmpDir, 'calls.jsonl');
  writeRunners(target, callsPath);
  const halted = await cli(target, ['start', 'smoke'], { timeoutMs: RUN_TIMEOUT_MS });
  const sessionId = readActive(target.projectDir);
  if (sessionId === null) throw new Error(`The halted run saved no session: ${halted.stderr}`);
  return {
    target,
    callsPath,
    halted,
    sessionId,
    ref: { projectDir: target.projectDir, sessionId },
  };
}

describe('e2e: brief escalation', () => {
  it.each([1, 2])(
    'skips a checkout brief after %i halt(s) and preserves later user edits',
    async (halts) => {
      const { target, halted, sessionId, ref } = await startEscalatingRun('none');
      expect(halted.exitCode, `${halted.stdout}\n${halted.stderr}`).toBe(1);
      expect(readState(target, sessionId).pendingRecovery?.message).toBe(HALT_MESSAGE);
      writeFileSync(join(target.projectDir, 'init.txt'), 'edited while halted\n');
      writeFileSync(join(target.projectDir, 'scratch.txt'), 'notes while halted\n');

      if (halts === 2) {
        const resumed = await applyRecoveryAction({
          ...ref,
          state: readState(target, sessionId),
          action: 'retry-same-worker',
          comment: plainUserMessage('Export the string beta.'),
          bus: createRecoveryBus(ref),
          config: loadConfig(target.projectDir).config,
        });
        expect(resumed.ok).toBe(true);
        const haltedAgain = await cli(target, ['continue', sessionId], {
          timeoutMs: RUN_TIMEOUT_MS,
        });
        expect(haltedAgain.exitCode, haltedAgain.stderr).toBe(1);
        expect(readState(target, sessionId).pendingRecovery?.message).toBe(HALT_MESSAGE);
      }

      const continued = await cli(target, ['continue', sessionId, '--action', 'skip'], {
        timeoutMs: RUN_TIMEOUT_MS,
      });

      expect(continued.exitCode, `${continued.stdout}\n${continued.stderr}`).toBe(0);
      expect(readState(target, sessionId).tasks[1]?.status).toBe('skipped');
      expect(existsSync(join(target.projectDir, 'src/beta.mjs'))).toBe(false);
      expect(existsSync(join(target.projectDir, 'src/beta.test.mjs'))).toBe(false);
      expect(readFileSync(join(target.projectDir, 'src/alpha.mjs'), 'utf8')).toBe(
        ALPHA_FILES['src/alpha.mjs'],
      );
      expect(readFileSync(join(target.projectDir, 'init.txt'), 'utf8')).toBe(
        'edited while halted\n',
      );
      expect(readFileSync(join(target.projectDir, 'scratch.txt'), 'utf8')).toBe(
        'notes while halted\n',
      );
    },
  );

  it("halts Needs you when nobody answers the planner's question about a brief, with its files taken back", async () => {
    const { target, callsPath, halted, sessionId, ref } = await startEscalatingRun();

    expect(halted.exitCode, `${halted.stdout}\n${halted.stderr}`).toBe(1);
    expect(halted.stdout).toContain('task T001: done');
    expect(halted.stderr).toContain(`Needs you (retry-exhausted): ${HALT_MESSAGE}`);
    expect(halted.stderr).toContain(`Question: ${QUESTION}`);
    expect(halted.stderr).toContain('Recommended: retry-same-worker');
    expect(halted.stderr).toContain(
      `Continue with: splitbrief continue ${sessionId} --project ${target.projectDir}\nIn the terminal, choose Try again in the recovery panel.`,
    );
    expect(halted.stderr).not.toContain('[--plain|--json]');
    expect(readCalls(callsPath)).toEqual(HALT_CALLS);

    const state = readState(target, sessionId);
    expect(state.pendingRecovery).toMatchObject({
      reason: 'retry-exhausted',
      status: 'awaiting-user',
      seat: 'build',
      taskId: 'T002',
      message: HALT_MESSAGE,
      availableActions: HALT_ACTIONS,
      recommendedAction: 'retry-same-worker',
      facts: { question: QUESTION },
    });
    expect(state.pendingRecovery?.details).toContain('Attempts: 2');
    expect(state.tasks.map((task) => ({ id: task.id, status: task.status }))).toEqual([
      { id: 'T001', status: 'done' },
      { id: 'T002', status: 'in_progress' },
    ]);
    if (state.workspace === undefined) throw new Error('The halted run recorded no workspace');
    expect(existsSync(join(state.workspace.path, 'src/beta.mjs'))).toBe(false);

    expect(readRunRecord(ref, false).status).toMatchObject({
      kind: 'open',
      stop: {
        kind: 'waiting-for-you',
        on: { kind: 'halt', issue: { reason: 'retry-exhausted', taskId: 'T002' } },
      },
      resumeAt: { kind: 'brief', taskId: 'T002' },
    });

    const { events } = await readRunEvents(ref);
    expect(events.filter((event) => event.type === 'task_escalating')).toMatchObject([
      { taskId: 'T002', phase: 'escalating' },
    ]);
    expect(
      events.flatMap((event) =>
        event.type === 'consult_answered'
          ? [{ taskId: event.taskId, reason: event.reason, action: event.action }]
          : [],
      ),
    ).toEqual(
      ['guidance', 'ask-user'].map((action) => ({
        taskId: 'T002',
        reason: 'failed',
        action,
      })),
    );
    const prompted = events.filter((event) => event.type === 'recovery_prompted');
    expect(prompted).toHaveLength(1);
    expect(prompted[0]).toMatchObject({
      issueId: state.pendingRecovery?.id,
      reason: 'retry-exhausted',
      taskId: 'T002',
      availableActions: HALT_ACTIONS,
      recommendedAction: 'retry-same-worker',
      resumeCommand: `splitbrief continue ${sessionId} --project ${target.projectDir}`,
    });
  });

  it('continues headless past the halt by skipping the brief and reaches ready to apply', async () => {
    const { target, callsPath, halted, sessionId, ref } = await startEscalatingRun();
    expect(halted.exitCode, `${halted.stdout}\n${halted.stderr}`).toBe(1);
    expect(readState(target, sessionId).pendingRecovery?.message).toBe(HALT_MESSAGE);

    const continued = await cli(target, ['continue', sessionId, '--action', 'skip'], {
      timeoutMs: RUN_TIMEOUT_MS,
    });

    expect(continued.exitCode, `${continued.stdout}\n${continued.stderr}`).toBe(0);
    const state = readState(target, sessionId);
    expect(continued.stderr).toContain(readyToApplyGuidance(ref, state, '--plain').message);
    expect(readCalls(callsPath)).toEqual([...HALT_CALLS, 'final-review']);

    expect(state.pendingRecovery).toBeUndefined();
    expect(state.tasks.map((task) => ({ id: task.id, status: task.status }))).toEqual([
      { id: 'T001', status: 'done' },
      { id: 'T002', status: 'skipped' },
    ]);
    if (state.workspace === undefined) throw new Error('The continued run recorded no workspace');
    expect(existsSync(join(state.workspace.path, 'src/beta.mjs'))).toBe(false);
    expect(existsSync(join(state.workspace.path, 'src/beta.test.mjs'))).toBe(false);
    expect(readFileSync(join(state.workspace.path, 'src/alpha.mjs'), 'utf8')).toBe(
      ALPHA_FILES['src/alpha.mjs'],
    );
    expect(readRunRecord(ref, false).status).toEqual({ kind: 'ready-to-apply', override: false });

    const { events } = await readRunEvents(ref);
    expect(events.filter((event) => event.type === 'recovery_resolved')).toMatchObject([
      {
        reason: 'retry-exhausted',
        action: 'skip-current-task',
        outcome: 'skipped-current-task',
      },
    ]);
    expect(events.filter((event) => event.type === 'task_skipped')).toMatchObject([
      { taskId: 'T002' },
    ]);
  });

  it('shows the guided retry and its check between consults, live and on replay', async () => {
    const { target, ref } = await startEscalatingRun();
    const { events } = await readRunEvents(ref);
    resetWorkflow();
    configStore.load(target.projectDir);
    const footer = renderFeature(createElement(InputFooter, { width: 100, buildBlockShown: true }));
    const build = renderFeature(createElement(BuildProgressBlock, { cols: 100 }));
    try {
      let cursor = 0;
      const holdAt = (match: (event: EngineEvent) => boolean) => {
        const index = events.findIndex((event, i) => i >= cursor && match(event));
        if (index < 0) throw new Error(`Missing event after row ${cursor}: ${match}`);
        for (const event of events.slice(cursor, index + 1)) addEvent(event);
        cursor = index + 1;
      };
      const labels = async (block: string, byline = block) => {
        await flushEffects();
        expect.soft(stripAnsiStyles(build.lastFrame())).toContain(block);
        expect.soft(stripAnsiStyles(footer.lastFrame())).toContain(byline);
      };
      const checkpoint = async (block: string, byline = block) => {
        await labels(block, byline);
        // Reopening reconstructs the stores from the saved events in one batch.
        loadEvents(events.slice(0, cursor));
        await labels(block, byline);
      };
      holdAt((event) => event.type === 'consult_started');
      await checkpoint('Waiting for the consult answer');
      holdAt((event) => event.type === 'consult_answered' && event.action === 'guidance');
      await checkpoint('Between calls');
      holdAt((event) => event.type === 'runner_call_started' && event.role === 'implementer');
      await checkpoint('working on T002', 'Implementing…');
      holdAt((event) => event.type === 'runner_call_completed' && event.role === 'implementer');
      await checkpoint('Between calls');
      holdAt((event) => event.type === 'task_validating' && event.check !== undefined);
      await checkpoint('Check T002-K1 · node --test');
      holdAt((event) => event.type === 'checks_run');
      await checkpoint('Between calls');
      holdAt((event) => event.type === 'consult_started');
      await checkpoint('Waiting for the consult answer');

      await hydrateRun(readRunRecord(ref, false));
      await flushEffects();
      expect(stripAnsiStyles(build.lastFrame())).toContain('Between calls');
      expect(stripAnsiStyles(footer.lastFrame())).not.toContain('Waiting for the consult answer');
    } finally {
      build.unmount();
      footer.unmount();
      resetWorkflow();
      configStore.reset();
    }
  });
});
