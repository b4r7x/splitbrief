import { plainUserMessage } from '../../../core/types/user-input.js';

import { writeSpecFile } from '../../../core/sessions/spec-files.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { describe, expect, it, afterEach, vi } from 'vitest';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { makeNoValidationConfig } from '#testing/helpers/factories/config.js';
import { makeModelCacheAccessor } from '#testing/helpers/factories/model-cache.js';
import {
  disposeWctxIsolations,
  makeCheckoutIsolation,
  makeCopyingIsolation,
  makeWorktreeIsolation,
  makeBusRecorder,
  makeCallbacks,
  makeImplementer,
  makePlanner,
  makeWctx,
  seatChangeScreen,
} from '#testing/helpers/orchestrator-factories.js';
import {
  cannotConsult,
  failedReviewVerdict,
  guidanceConsult,
  passingReviewVerdict,
  planFromTasks,
  typedCallPlanAndReview,
} from '#testing/helpers/typed-planner.js';
import { makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { setupGitSessionProject } from '#testing/helpers/git-session.js';
import type { Config } from '../../../core/schemas/config.js';
import type { StepRef } from '../../../core/schemas/run-step.js';
import type { ConsultAnswer } from '../../../core/schemas/consult.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { Plan } from '../../../core/schemas/plan.js';
import type { ReviewVerdict, TriageResult } from '../../../core/schemas/review/verdict.js';
import { taskId, type Check, type Task } from '../../../core/schemas/task.js';
import type { BoundaryPark, OrchestratorCallbacks, WorkflowSinks } from '../types.js';
import type { Validator } from '../validation/types.js';
import type {
  Implementer,
  ImplementerOptions,
  ImplementerResult,
  RetryOptions,
} from '../../implementers/types.js';
import { createContinuationHolder, type ContinuationHolder } from '../continuation/holder.js';
import { deriveRunStatus } from '../../../core/sessions/run/status.js';
import { createEvidenceLedger } from '../../../core/evidence/ledger-state.js';
import { readEvidenceLedger, writeEvidenceLedger } from '../../../core/evidence/ledger-storage.js';
import type { EvidenceLedger } from '../../../core/schemas/evidence.js';
import { loadState } from '../../../core/state/persistence.js';
import { transition } from '../../../core/state/machine.js';
import { createSteeringPort } from '../../calls/steering.js';
import type { TypedCallContext } from '../../planners/types.js';
import { runBaseTreesRoot, sessionDir, snapshotFilesDir } from '../../../core/paths.js';
import { readMessages } from '../../../core/sessions/log/reader.js';
import { listSnapshots, readManifest } from '../../snapshots/manifest.js';
import { readRunSnapshotLedger } from '../../snapshots/run/ledger.js';
import { sha256Hex } from '../../../utils/sha256.js';
import { createStdoutTextSink } from '../../events/sinks/stdout-text.js';
import { runTasksAndReview } from './task-execution.js';
import { applyRecoveryAction } from '../recovery/actions/apply.js';
import { buildReviewFailedRecoveryIssue } from '../recovery/builders/review-failed.js';
import { processError } from '../../../lib/process/errors.js';
import * as commandRunner from '../../../lib/process/spawn/run-command.js';
import { formatRetryPrompt } from '../../spec/prompts/task.js';
import type { ModelCacheAccessor } from '../../providers/model/runtime-snapshot.js';
import { NO_VISION_REVIEW } from '../review/renders.js';
import { isolateCliPathPerTest } from '#testing/helpers/cli-path-fixture.js';

isolateCliPathPerTest();

/** How many times the session transcript holds this user turn. */
async function userTurns(ref: { projectDir: string; sessionId: string }, text: string) {
  let count = 0;
  for await (const message of readMessages(ref)) {
    if (message.role === 'user' && message.text === text) count += 1;
  }
  return count;
}

/** The sink the TUI installs, holding the run once at the boundary with `park`. */
function pauseOnceSinks(park: BoundaryPark = 'pause'): WorkflowSinks {
  let pending = true;
  return {
    setAbortHandler: () => {},
    setQueueHandler: () => {},
    consumeBoundaryPause: () => {
      const wasPending = pending;
      pending = false;
      return wasPending ? park : undefined;
    },
  };
}

let dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeWctxIsolations();
  for (const d of dirs) cleanupTempDir(d);
  dirs = [];
});

const BRIEF_CHECKS: Check[] = [{ id: 'K1', kind: 'cmd', value: 'tsc --noEmit' }];

/** The first brief check run fails with `error`; every later one passes. */
function failCheckOnce(error: string): void {
  let runs = 0;
  vi.spyOn(commandRunner, 'runCommand').mockImplementation(async () => {
    runs += 1;
    if (runs === 1) {
      throw processError.exitCode({ command: 'tsc', code: 2, stderr: error, output: '' });
    }
    return { stdout: '', stderr: '', code: 0 };
  });
}

function setupProject(files?: Record<string, string>): {
  projectDir: string;
  sessionId: string;
  head: string;
} {
  const { projectDir, sessionId } = setupGitSessionProject({
    prefix: 'task-execution-test',
    sessionId: 'sess-exec',
    files,
  });
  dirs.push(projectDir);
  const head = execSync('git rev-parse HEAD', {
    cwd: projectDir,
    stdio: 'pipe',
    encoding: 'utf8',
  }).trim();
  return { projectDir, sessionId, head };
}

function reviewedState(tasks: Task[], head: string, currentTaskIndex: number): WorkflowState {
  return {
    ...makeImplState(tasks),
    currentTaskIndex,
    changedFilesBaseline: { head, fingerprints: {}, runStartChangedFiles: [] },
  };
}

function plannedState(tasks: Task[], head: string): WorkflowState {
  return {
    ...reviewedState(tasks, head, tasks.length),
    plan: {
      summary: 'Greet people by name',
      decisions: [],
      criteria: [{ id: 'C1', text: 'The greeting is returned', checkIds: ['K1'] }],
      checks: [{ id: 'K1', kind: 'cmd', value: 'node --version' }],
      validation: null,
    },
  };
}

function gatePlan(gate: string[]): Plan {
  return { summary: 'Plan', decisions: [], criteria: [], checks: [], gate, validation: null };
}

/** A run re-entered at an unfinished final review, carrying the cycles already spent. */
function resumedReviewState(tasks: Task[], head: string, cycle: number): WorkflowState {
  return {
    ...reviewedState(tasks, head, tasks.length),
    phase: 'final-review',
    fixCycles: { used: cycle, notes: [] },
  };
}

/** A run at fix cycle 2 whose last answer started that cycle against `blocking`. */
function stuckReviewState(tasks: Task[], head: string, blocking: string[]): WorkflowState {
  return {
    ...resumedReviewState(tasks, head, 2),
    fixCycles: { used: 2, notes: [], open: { cycle: 2 } },
    triage: [
      {
        cycle: 2,
        at: '2026-10-03T00:00:00Z',
        inputIds: [],
        result: {
          fixTasks: [{ ...makeTaskSpec({ id: 'T900' }), findingIds: ['F1'] }],
          rejected: [],
          ask: null,
        },
        blocking,
        scope: 'final',
      },
    ],
  };
}

const SUMMARY_BASE = {
  feature: 'test feature',
  startTime: Date.now() - 1000,
  plannerTool: 'claude-code',
  implementerTool: 'ollama',
};

function runOptions(opts: {
  projectDir: string;
  sessionId: string;
  state: WorkflowState;
  review: ReviewVerdict | ((prompt: string, call: number) => ReviewVerdict);
  /** The triage answer; the default rejects every blocking finding. */
  triage?: ((prompt: string, call: number) => TriageResult | string) | undefined;
  /** The planner's answer to a consult on a failed brief or a stuck review; the default says it cannot fix it. */
  consult?: ((prompt: string) => ConsultAnswer) | undefined;
  onComplete: () => void;
  sinks?: WorkflowSinks | undefined;
  signal?: AbortSignal | undefined;
  onContinuationNeeded?: OrchestratorCallbacks['onContinuationNeeded'] | undefined;
  continuation?: ContinuationHolder | undefined;
  skillsContext?: string | undefined;
  implementer?: Implementer | undefined;
  config?: Config | undefined;
  validator?: Validator | undefined;
  modelCache?: ModelCacheAccessor | undefined;
}) {
  const { bus, events } = makeBusRecorder();
  const reviewPrompts: string[] = [];
  const triagePrompts: string[] = [];
  const reviewer = makePlanner({
    typedCall: typedCallPlanAndReview(
      () => planFromTasks(opts.state.tasks),
      (prompt, call) => {
        reviewPrompts.push(prompt);
        const verdict = typeof opts.review === 'function' ? opts.review(prompt, call) : opts.review;
        if (
          opts.triage === undefined ||
          (verdict.findings.length === 0 && prompt.includes('## Pending Inputs\nNone.'))
        )
          return verdict;
        triagePrompts.push(prompt);
        const fixWork = opts.triage(prompt, call);
        return typeof fixWork === 'string' ? fixWork : { ...verdict, ...fixWork };
      },
      opts.consult ?? (() => cannotConsult()),
    ),
  });
  const implementer =
    opts.implementer ??
    makeImplementer({
      // Each brief writes the file it declared, so a run with more than one brief
      // does not read as an undeclared write.
      implement: vi.fn().mockImplementation(async (call: ImplementerOptions) => {
        const file = call.task.suggestedFiles[0];
        mkdirSync(join(call.projectDir, dirname(file)), { recursive: true });
        writeFileSync(join(call.projectDir, file), `export const value = ${Date.now()};\n`);
        return { success: true, output: 'code', usage: { inputTokens: 10, outputTokens: 5 } };
      }),
    });
  const wctx = makeWctx({
    projectDir: opts.projectDir,
    sessionId: opts.sessionId,
    isolation: makeCopyingIsolation({ projectDir: opts.projectDir, sessionId: opts.sessionId }),
    config: opts.config ?? makeNoValidationConfig({ workflow: {} }),
    callbacks: makeCallbacks({
      onComplete: opts.onComplete,
      ...(opts.onContinuationNeeded !== undefined && {
        onContinuationNeeded: opts.onContinuationNeeded,
      }),
    }).callbacks,
    bus,
    planner: reviewer,
    reviewer,
    implementer,
    ...(opts.sinks !== undefined && { sinks: opts.sinks }),
    ...(opts.signal !== undefined && { signal: opts.signal }),
    ...(opts.continuation !== undefined && { continuation: opts.continuation }),
    ...(opts.validator !== undefined && { validator: opts.validator }),
    ...(opts.modelCache !== undefined && { modelCache: opts.modelCache }),
    ...(opts.skillsContext !== undefined && {
      context: { name: 'demo', dir: opts.projectDir, skillsContext: opts.skillsContext },
    }),
  });
  return {
    events,
    reviewPrompts,
    triagePrompts,
    implementer,
    options: {
      wctx,
      state: opts.state,
      planning: {
        disposition: 'ready-for-tasks' as const,
        state: opts.state,
        tasks: opts.state.tasks,
      },
      summaryBase: { ...SUMMARY_BASE, projectDir: opts.projectDir, sessionId: opts.sessionId },
      setTrackedState: vi.fn(),
      setCurrentTask: vi.fn(),
    },
  };
}

describe('runTasksAndReview workspace', () => {
  it('the build start records the workspace once with its base snapshot', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const stop = new AbortController();
    stop.abort();
    const first = runOptions({
      projectDir,
      sessionId,
      state: reviewedState([], head, 0),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
      signal: stop.signal,
    });

    try {
      const result = await runTasksAndReview(first.options);
      const workspace = result.state.workspace;
      expect(workspace).toBeDefined();
      if (workspace === undefined) throw new Error('Missing recorded workspace');
      expect(loadState({ projectDir, sessionId })?.workspace).toEqual(workspace);
      expect(await readManifest(projectDir, sessionId, workspace.base.snapshotId)).toMatchObject({
        name: 'workspace-base',
        phase: 'manual',
      });
      const snapshots = await listSnapshots(projectDir, sessionId);
      expect(
        snapshots.manifests.filter((manifest) => manifest.name === 'workspace-base'),
      ).toHaveLength(1);
      expect(
        first.events
          .filter((event) => event.type === 'snapshot_created')
          .map((event) => event.name),
      ).toEqual(['run-baseline', 'workspace-base']);

      const continued = await runTasksAndReview({ ...first.options, state: result.state });
      expect(continued.state.workspace).toEqual(workspace);
      expect(await listSnapshots(projectDir, sessionId)).toEqual(snapshots);
      expect(first.events.filter((event) => event.type === 'snapshot_created')).toHaveLength(2);
    } finally {
      await first.options.wctx.isolation.dispose();
    }
  });

  it('a moved workspace halts the continued run', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const { options, implementer } = runOptions({
      projectDir,
      sessionId,
      state: reviewedState([makeTask()], head, 0),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
    });
    try {
      const opened = await options.wctx.isolation.open({ config: options.wctx.config });
      const recordedPath = `${opened.projectDir}-gone`;
      const state: WorkflowState = {
        ...options.state,
        workspace: {
          kind: opened.kind,
          path: recordedPath,
          base: { snapshotId: 'baseline', head: opened.head },
        },
      };

      const continued = runTasksAndReview({ ...options, state });
      await expect(continued).rejects.toMatchObject({
        kind: 'run-workspace-moved',
        message: expect.stringContaining(recordedPath),
      });
      await expect(continued).rejects.toThrow(opened.projectDir);
      expect(implementer.implement).not.toHaveBeenCalled();
    } finally {
      await options.wctx.isolation.dispose();
    }
  });

  it('a continued in-place run in a moved project stops with the folder that the run started in', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const { options, implementer } = runOptions({
      projectDir,
      sessionId,
      state: reviewedState([makeTask()], head, 0),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
    });
    options.wctx.isolation = makeCheckoutIsolation({ projectDir, sessionId });
    try {
      const opened = await options.wctx.isolation.open({ config: options.wctx.config });
      expect(opened.kind).toBe('checkout');
      const startedIn = `${opened.projectDir}-before-the-move`;
      const state: WorkflowState = {
        ...options.state,
        workspace: {
          kind: opened.kind,
          path: startedIn,
          base: { snapshotId: 'baseline', head: opened.head },
        },
      };

      await expect(runTasksAndReview({ ...options, state })).rejects.toMatchObject({
        kind: 'isolation-project-moved',
        message: `This run started in ${startedIn}. Move the project back to that folder and start SPLITBRIEF there to continue the run, or end the run.`,
      });
      expect(implementer.implement).not.toHaveBeenCalled();
    } finally {
      await options.wctx.isolation.dispose();
    }
  });
});

describe('pre-final-review checkpoint', () => {
  async function readCheckpoint(projectDir: string, sessionId: string) {
    const ledger = await readRunSnapshotLedger(projectDir, sessionId);
    const id = ledger?.runSnapshotIds.at(-1);
    if (id === undefined) throw new Error('Missing pre-final-review checkpoint');
    expect(ledger?.runSnapshotKinds?.[id]).toBe('pre-final-review');
    const manifest = await readManifest(projectDir, sessionId, id);
    const filesDir = snapshotFilesDir({ projectDir, sessionId }, id);
    return {
      id,
      manifest,
      storedFiles: Object.fromEntries(
        manifest.fileEntries.map((entry) => [
          entry.path,
          readFileSync(join(filesDir, entry.encodedName), 'utf8'),
        ]),
      ),
    };
  }

  it.each(['worktree', 'staged-copy', 'staged-copy without Git'] as const)(
    '%s checkpoint reads reviewed bytes and excludes later checkout edits',
    async (mode) => {
      const files = {
        'init.txt': 'init',
        'shared.ts': 'original\n',
        'deleted.ts': 'delete in workspace\n',
        '.gitignore': 'ignored.txt\n',
      };
      const git = mode !== 'staged-copy without Git';
      const repo = git ? setupProject(files) : undefined;
      const projectDir = repo?.projectDir ?? createTempDir('checkpoint-without-git');
      const sessionId = repo?.sessionId ?? 'sess-exec';
      if (!git) {
        dirs.push(projectDir);
        for (const [file, bytes] of Object.entries(files)) {
          writeFileSync(join(projectDir, file), bytes);
        }
      }
      const reviewed = {
        'shared.ts': 'workspace result\n',
        'workspace.ts': 'workspace addition\n',
        '.gitignore': 'ignored.txt\nbuild-output/\n',
        ...(!git && { 'ignored.txt': 'workspace output\n' }),
      };
      const task = makeTask({
        suggestedFiles: ['shared.ts', 'workspace.ts', '.gitignore', 'deleted.ts', 'ignored.txt'],
      });
      const { options } = runOptions({
        projectDir,
        sessionId,
        state: repo === undefined ? makeImplState([task]) : reviewedState([task], repo.head, 0),
        implementer: makeImplementer({
          implement: async ({ projectDir: workspaceDir }) => {
            writeFileSync(join(projectDir, 'shared.ts'), 'later checkout edit\n');
            writeFileSync(join(projectDir, 'checkout.ts'), 'checkout addition\n');
            for (const [file, bytes] of Object.entries(reviewed)) {
              writeFileSync(join(workspaceDir, file), bytes);
            }
            if (git) writeFileSync(join(workspaceDir, 'ignored.txt'), 'workspace output\n');
            rmSync(join(workspaceDir, 'deleted.ts'));
            return { success: true, output: 'done' };
          },
        }),
        review: (prompt) => passingReviewVerdict(prompt),
        onComplete: vi.fn(),
      });
      if (mode === 'worktree') {
        options.wctx.isolation = makeWorktreeIsolation({ projectDir, sessionId });
      }

      try {
        const result = await runTasksAndReview(options);
        expect(result.state.workspace?.kind).toBe(mode === 'worktree' ? mode : 'staged-copy');
        expect(result.state.reviewStatus).toBe('passed');
        if (result.state.workspace === undefined) throw new Error('Missing run workspace');
        expect(readFileSync(join(result.state.workspace.path, 'ignored.txt'), 'utf8')).toBe(
          'workspace output\n',
        );
        const checkpoint = await readCheckpoint(projectDir, sessionId);
        const hashes = Object.entries({ ...reviewed, 'init.txt': files['init.txt'] }).map(
          ([file, bytes]) => [file, sha256Hex(bytes)],
        );
        expect(checkpoint.manifest.fileHashes).toEqual(Object.fromEntries(hashes));
        expect(checkpoint.storedFiles).toEqual(reviewed);
      } finally {
        await options.wctx.isolation.dispose();
      }
    },
  );

  it('resumed final review captures the reopened workspace', async () => {
    const { projectDir, sessionId, head } = setupProject({ 'shared.ts': 'original\n' });
    const stop = new AbortController();
    const task = makeTask({ suggestedFiles: ['shared.ts'], status: 'done' });
    const first = runOptions({
      projectDir,
      sessionId,
      state: reviewedState([task], head, 1),
      review: (prompt) => {
        stop.abort();
        return passingReviewVerdict(prompt);
      },
      onComplete: vi.fn(),
      signal: stop.signal,
    });
    first.options.wctx.isolation = makeWorktreeIsolation({ projectDir, sessionId });
    const stopped = await runTasksAndReview(first.options).finally(() =>
      first.options.wctx.isolation.dispose(),
    );
    expect(stopped.state.phase).toBe('final-review');
    const saved = loadState({ projectDir, sessionId });
    if (saved?.workspace === undefined) throw new Error('Missing saved workspace');
    const before = await readCheckpoint(projectDir, sessionId);
    writeFileSync(join(saved.workspace.path, 'shared.ts'), 'reviewed after reopening\n');
    writeFileSync(join(projectDir, 'shared.ts'), 'later checkout edit\n');
    const resumed = runOptions({
      projectDir,
      sessionId,
      state: saved,
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
    });

    const result = await runTasksAndReview(resumed.options);
    expect(result.state.workspace).toEqual(saved.workspace);
    expect(result.state.reviewStatus).toBe('passed');
    const checkpoint = await readCheckpoint(projectDir, sessionId);
    expect(checkpoint.id).not.toBe(before.id);
    expect(checkpoint.storedFiles['shared.ts']).toBe('reviewed after reopening\n');
  });

  it('REVIEW None takes its checkpoint from the isolated result', async () => {
    const { projectDir, sessionId, head } = setupProject({ 'shared.ts': 'original\n' });
    const { options } = runOptions({
      projectDir,
      sessionId,
      state: reviewedState([makeTask({ suggestedFiles: ['shared.ts'] })], head, 0),
      config: makeNoValidationConfig({ reviewer: 'none', workflow: {} }),
      implementer: makeImplementer({
        implement: async ({ projectDir: workspaceDir }) => {
          writeFileSync(join(workspaceDir, 'shared.ts'), 'workspace result\n');
          writeFileSync(join(projectDir, 'shared.ts'), 'later checkout edit\n');
          return { success: true, output: 'done' };
        },
      }),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
    });

    const result = await runTasksAndReview(options);
    expect(result.state.reviewStatus).toBe('none');
    const checkpoint = await readCheckpoint(projectDir, sessionId);
    expect(checkpoint.storedFiles['shared.ts']).toBe('workspace result\n');
  });
});

describe('runTasksAndReview boundary pause', { timeout: 120_000 }, () => {
  it('parks between briefs, records the brief it stopped before, and continues into it', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [
      makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'] }),
      makeTask({ id: 'T002', suggestedFiles: ['src/beta.ts'] }),
    ];
    const parks: { partial: string; at: string }[] = [];
    let resumedAt = 0;
    const { events, implementer, options } = runOptions({
      projectDir,
      sessionId,
      state: reviewedState(tasks, head, 0),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
      sinks: { ...pauseOnceSinks(), getContinuationResumedAt: () => resumedAt },
      onContinuationNeeded: async (partial, at) => {
        parks.push({ partial, at });
        resumedAt = Date.now();
        return plainUserMessage('use the shared helper');
      },
    });

    const result = await runTasksAndReview(options);

    expect(parks).toEqual([{ partial: '', at: 'boundary' }]);
    const interrupted = events.find((e) => e.type === 'turn_interrupted');
    expect(interrupted).toMatchObject({
      source: 'user',
      at: 'boundary',
      step: { kind: 'brief', taskId: 'T002', attempt: 0 },
    });
    expect(interrupted).not.toHaveProperty('cause');
    expect(events.filter((e) => e.type === 'workflow_resumed')).toEqual([
      expect.objectContaining({ phase: 'implementing', inProcess: true, resumedAt }),
    ]);
    // Both briefs ran: the park held the run between them rather than ending it.
    expect(implementer.implement).toHaveBeenCalledTimes(2);
    expect(result.completed).toBe(true);
    // The park was cleared when the operator continued.
    expect(result.state.interruptedStep).toBeUndefined();
  });

  it.each<[string, 'worktree' | 'none', StepRef]>([
    ['hands a worktree to Apply', 'worktree', { kind: 'apply' }],
    ['stops before completion on the project checkout', 'none', { kind: 'completion' }],
  ])('a REVIEW None pass parked after its last brief %s', async (_, isolation, step) => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'] })];
    const { events, options } = runOptions({
      projectDir,
      sessionId,
      state: reviewedState(tasks, head, 0),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
      sinks: pauseOnceSinks(),
      config: makeNoValidationConfig({ reviewer: 'none', workflow: { isolation } }),
    });
    options.wctx.isolation = (
      isolation === 'worktree' ? makeWorktreeIsolation : makeCheckoutIsolation
    )({ projectDir, sessionId });

    try {
      const result = await runTasksAndReview(options);

      expect(result.completed).toBe(false);
      expect(events.find((e) => e.type === 'turn_interrupted')).toMatchObject({
        at: 'boundary',
        step,
      });
      expect(result.state.interruptedStep).toMatchObject({ step, cut: 'boundary' });
    } finally {
      await options.wctx.isolation.dispose();
    }
  });

  it('marks a boundary park that only changes a seat with its cause', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [
      makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'] }),
      makeTask({ id: 'T002', suggestedFiles: ['src/beta.ts'] }),
    ];
    const { events, implementer, options } = runOptions({
      projectDir,
      sessionId,
      state: reviewedState(tasks, head, 0),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
      sinks: pauseOnceSinks('seat-change'),
      onContinuationNeeded: async () => plainUserMessage(''),
    });

    const result = await runTasksAndReview(options);

    expect(events.find((e) => e.type === 'turn_interrupted')).toMatchObject({
      source: 'user',
      at: 'boundary',
      step: { kind: 'brief', taskId: 'T002', attempt: 0 },
      cause: 'seat-change',
    });
    expect(implementer.implement).toHaveBeenCalledTimes(2);
    expect(result.completed).toBe(true);
  });

  it('parks for a seat change before the final review runs again after an answer', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    let reviews = 0;
    const { events, options } = runOptions({
      projectDir,
      sessionId,
      state: reviewedState(tasks, head, tasks.length),
      review: (prompt) => {
        reviews += 1;
        return {
          ...passingReviewVerdict(prompt),
          ...(reviews === 1
            ? { ask: { question: 'Keep the API?', whyOnlyUserCanAnswer: 'The API is public.' } }
            : { rejected: [{ findingId: 'A1', reason: 'Keep the approved API.' }] }),
        };
      },
      onComplete: vi.fn(),
      // The seat is saved while the first review call runs.
      ...seatChangeScreen(() => reviews > 0),
    });
    options.wctx.callbacks.onPlannerReply = async () => plainUserMessage('Keep the API');

    const result = await runTasksAndReview(options);

    const parks = events.filter((e) => e.type === 'turn_interrupted');
    expect(parks).toHaveLength(1);
    expect(parks[0]).toMatchObject({
      at: 'boundary',
      step: { kind: 'review', cycle: 0 },
      cause: 'seat-change',
    });
    expect(reviews).toBe(1);
    expect(result.completed).toBe(false);
  });

  it('parks for a seat change before the final review runs again after the answer to a question that a resumed run asks again', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    let seatSaved = false;
    let reviews = 0;
    const { events, options } = runOptions({
      projectDir,
      sessionId,
      state: {
        ...resumedReviewState(tasks, head, 0),
        pendingTriage: {
          inputs: [],
          question: { question: 'Keep the API?', whyOnlyUserCanAnswer: 'The API is public.' },
        },
        review: {
          cycle: 0,
          verdict: {
            tasks: [{ id: taskId('T001'), plan: 'met', note: '' }],
            criteria: [],
            findings: [],
          },
          outcome: 'pass',
          verification: [],
          at: '2026-10-04T10:00:00.000Z',
        },
      },
      review: (prompt) => {
        reviews += 1;
        return {
          ...passingReviewVerdict(prompt),
          rejected: [{ findingId: 'A1', reason: 'Keep the approved API.' }],
        };
      },
      onComplete: vi.fn(),
      ...seatChangeScreen(() => seatSaved),
    });
    // The seat is saved while the question waits, and then the user answers.
    options.wctx.callbacks.onPlannerReply = async () => {
      seatSaved = true;
      return plainUserMessage('Keep the API');
    };

    const result = await runTasksAndReview(options);

    const parks = events.filter((e) => e.type === 'turn_interrupted');
    expect(parks).toHaveLength(1);
    expect(parks[0]).toMatchObject({
      at: 'boundary',
      step: { kind: 'review', cycle: 0 },
      cause: 'seat-change',
    });
    expect(reviews).toBe(0);
    expect(result.completed).toBe(false);
    // The next entry reviews again on the answer, with no question left to ask.
    expect(result.state.pendingTriage?.question).toBeUndefined();
    expect(result.state.pendingTriage?.inputs).toEqual([
      expect.objectContaining({ id: 'A1', kind: 'answer', text: 'Keep the API' }),
    ]);
  });

  // Run 2026-10-05-s6-central-checks-and-renders-plus-the-carried-in--3, 19:05 and 20:36: the
  // correction typed at "Paused after T001" reached T002's first prompt only, wrote no
  // user_message, and T006's retry prompt went out without it.
  it('a correction typed at the park holds for every attempt of the next brief and is recorded once', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [
      makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'] }),
      makeTask({ id: 'T002', suggestedFiles: ['src/beta.ts'], checks: BRIEF_CHECKS }),
    ];
    const correction = 'Do not run any test, typecheck or lint command.';
    const steers: { call: 'implement' | 'retry'; taskId: string; steer: string | undefined }[] = [];
    const write = (call: ImplementerOptions): void => {
      const file = call.task.suggestedFiles[0];
      mkdirSync(join(call.projectDir, dirname(file)), { recursive: true });
      writeFileSync(join(call.projectDir, file), `export const value = ${Date.now()};\n`);
    };
    const implementer = makeImplementer({
      implement: vi.fn().mockImplementation(async (call: ImplementerOptions) => {
        steers.push({ call: 'implement', taskId: call.task.id, steer: call.continuation?.steer });
        write(call);
        return { success: true, output: 'code' };
      }),
      retry: vi.fn().mockImplementation(async (call: RetryOptions) => {
        steers.push({ call: 'retry', taskId: call.task.id, steer: call.continuation?.steer });
        write(call);
        return { success: true, output: 'fixed' };
      }),
    });
    // T002's brief check fails once, then passes.
    failCheckOnce('TS2322 in src/beta.ts');
    const { events, options } = runOptions({
      projectDir,
      sessionId,
      state: reviewedState(tasks, head, 0),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
      consult: () => guidanceConsult(),
      sinks: pauseOnceSinks(),
      onContinuationNeeded: async () => plainUserMessage(correction),
      continuation: createContinuationHolder(),
      implementer,
      config: makeNoValidationConfig({ workflow: { review: 'task' } }),
    });

    const result = await runTasksAndReview(options);

    expect(steers.filter((entry) => entry.taskId === 'T001')).toEqual([
      { call: 'implement', taskId: 'T001', steer: undefined },
    ]);
    const onT002 = steers.filter((entry) => entry.taskId === 'T002');
    expect(onT002.map((entry) => entry.call)).toEqual(['implement', 'retry']);
    expect(onT002.map((entry) => entry.steer?.includes(correction) === true)).toEqual([true, true]);
    expect(
      events.filter((event) => event.type === 'user_message' && event.text === correction),
    ).toHaveLength(1);
    expect(await userTurns({ projectDir, sessionId }, correction)).toBe(1);
    expect(result.state.lineages?.T002?.corrections).toEqual([correction]);
    expect(loadState({ projectDir, sessionId })?.lineages?.T002?.corrections).toEqual([correction]);
  });

  it('a correction typed at a stop inside a brief holds across empty Continue and a brief retry', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [
      makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], checks: BRIEF_CHECKS }),
    ];
    const correction = 'Keep the helper in src/alpha.ts.';
    const replies = [plainUserMessage(correction)];
    let abortCall: (() => void) | null = null;
    const sinks: WorkflowSinks = {
      setAbortHandler: (handler) => {
        abortCall = handler;
      },
      setQueueHandler: () => {},
    };
    const steers: { call: 'implement' | 'retry'; steer: string | undefined }[] = [];
    let implementCalls = 0;
    const implementer = makeImplementer({
      implement: vi.fn().mockImplementation(async (call: ImplementerOptions) => {
        implementCalls += 1;
        steers.push({ call: 'implement', steer: call.continuation?.steer });
        if (implementCalls <= 2) {
          call.onOutput(`Partial BUILD attempt ${implementCalls}`);
          abortCall?.();
          throw new DOMException('The operation was aborted', 'AbortError');
        }
        mkdirSync(join(call.projectDir, 'src'), { recursive: true });
        writeFileSync(join(call.projectDir, 'src/alpha.ts'), 'export const a = 1;\n');
        return { success: true, output: 'code' };
      }),
      retry: vi.fn().mockImplementation(async (call: RetryOptions) => {
        steers.push({ call: 'retry', steer: call.continuation?.steer });
        writeFileSync(join(call.projectDir, 'src/alpha.ts'), 'export const a = 2;\n');
        return { success: true, output: 'fixed' };
      }),
    });
    failCheckOnce('TS2322 in src/alpha.ts');
    const { events, options } = runOptions({
      projectDir,
      sessionId,
      state: reviewedState(tasks, head, 0),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
      consult: () => guidanceConsult(),
      sinks,
      onContinuationNeeded: async () => replies.shift() ?? plainUserMessage(''),
      continuation: createContinuationHolder(),
      implementer,
      config: makeNoValidationConfig({ workflow: { review: 'task' } }),
    });

    const result = await runTasksAndReview(options);

    expect(steers.map((entry) => entry.call)).toEqual([
      'implement',
      'implement',
      'implement',
      'retry',
    ]);
    expect(steers.map((entry) => entry.steer?.includes(correction) === true)).toEqual([
      false,
      true,
      true,
      true,
    ]);
    expect(
      events.filter((event) => event.type === 'user_message' && event.text === correction),
    ).toHaveLength(1);
    expect(await userTurns({ projectDir, sessionId }, correction)).toBe(1);
    expect(result.state.lineages?.T001?.corrections).toEqual([correction]);
  });

  it('records a boundary park and stops when nothing can continue the run in place', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [
      makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'] }),
      makeTask({ id: 'T002', suggestedFiles: ['src/beta.ts'] }),
    ];
    const { implementer, options } = runOptions({
      projectDir,
      sessionId,
      state: reviewedState(tasks, head, 0),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
      sinks: pauseOnceSinks(),
    });

    const result = await runTasksAndReview(options);

    expect(implementer.implement).toHaveBeenCalledTimes(1);
    expect(result.completed).toBe(false);
    expect(result.state.interruptedStep).toMatchObject({
      step: { kind: 'brief', taskId: 'T002', attempt: 0 },
      source: 'user',
      cut: 'boundary',
    });
  });
});

describe('runTasksAndReview', { timeout: 120_000 }, () => {
  it.each([false, true])(
    'ends an all-skipped run without review, last skip already saved: %s',
    async (alreadySkipped) => {
      const { projectDir, sessionId, head } = setupProject();
      const ref = { projectDir, sessionId };
      const tasks = [
        makeTask({ id: 'T001', status: 'skipped', suggestedFiles: ['src/alpha.ts'] }),
        makeTask({
          id: 'T002',
          dependsOn: [taskId('T001')],
          suggestedFiles: ['src/beta.ts'],
          status: alreadySkipped ? 'skipped' : 'pending',
        }),
      ];
      const state = {
        ...reviewedState(tasks, head, alreadySkipped ? 2 : 1),
        pendingRecovery: makeRecoveryIssue({
          reason: 'dependency-blocked',
          taskId: taskId('T002'),
          availableActions: ['skip-current-task', 'end-run'],
          recommendedAction: 'skip-current-task',
          ...(alreadySkipped && { status: 'applying', selectedAction: 'skip-current-task' }),
        }),
      };
      saveState(ref, state);
      const { options, events, reviewPrompts } = runOptions({
        ...ref,
        state,
        review: (prompt) => passingReviewVerdict(prompt),
        onComplete: vi.fn(),
      });

      const skipped = await applyRecoveryAction({
        ...ref,
        state,
        action: 'skip-current-task',
        bus: options.wctx.bus,
      });
      if (skipped.status === 'skipped-current-task') {
        await runTasksAndReview({ ...options, state: skipped.state });
      }

      expect.soft(reviewPrompts).toHaveLength(0);
      expect.soft(skipped).toMatchObject({ ok: true, status: 'closed' });
      expect(loadState(ref)).toMatchObject({
        closed: { as: 'ended' },
        tasks: [{ status: 'skipped' }, { status: 'skipped' }],
      });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'info',
          message: 'All briefs were skipped, so nothing was built. The run ended without changes.',
        }),
      );
    },
  );

  it('a failing review returns its fix task and the next review passes', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const onComplete = vi.fn();
    let reviews = 0;
    const { events, implementer, triagePrompts, options } = runOptions({
      projectDir,
      sessionId,
      state: plannedState(tasks, head),
      review: (prompt) => {
        reviews += 1;
        return reviews === 1
          ? failedReviewVerdict(prompt, 'src/shared/widget.ts drops the error', {
              taskId: 'T001',
              file: 'src/shared/widget.ts',
            })
          : passingReviewVerdict(prompt);
      },
      triage: () => ({
        fixTasks: [
          {
            ...makeTaskSpec({
              id: 'T002',
              suggestedFiles: ['src/shared/widget.ts'],
              checks: [{ id: 'K2', kind: 'cmd', value: 'node --version' }],
            }),
            findingIds: ['F1'],
          },
        ],
        rejected: [],
        ask: null,
      }),
      onComplete,
    });

    const result = await runTasksAndReview(options);

    expect(result.completed).toBe(true);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(reviews).toBe(2);
    expect(triagePrompts).toHaveLength(1);
    const fixed = result.state.tasks[1];
    expect(fixed?.id).toBe('T002');
    expect(fixed?.batch).toBe(2);
    expect(fixed?.fix).toEqual({
      cycle: 1,
      findings: [
        {
          id: 'F1',
          text: 'src/shared/widget.ts drops the error',
          acceptance: null,
          file: 'src/shared/widget.ts',
        },
      ],
    });
    // The fix task edits a file no task suggested, and the completed brief stays untouched.
    expect(fixed?.suggestedFiles[0]).toBe('src/shared/widget.ts');
    expect(result.state.tasks[0]?.status).toBe('done');
    expect(result.state.fixCycles?.used).toBe(1);
    expect(events.find((e) => e.type === 'review_fix_started')).toMatchObject({
      cycle: 1,
      taskIds: ['T002'],
    });
    expect(vi.mocked(implementer.implement).mock.calls.map((call) => call[0].task.id)).toContain(
      'T002',
    );
  });

  it('takes a seat change before the first fix brief of a fix cycle', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    let reviews = 0;
    const { events, implementer, options } = runOptions({
      projectDir,
      sessionId,
      state: plannedState(tasks, head),
      review: (prompt) => {
        reviews += 1;
        return reviews === 1
          ? failedReviewVerdict(prompt, 'src/shared/widget.ts drops the error', {
              taskId: 'T001',
              file: 'src/shared/widget.ts',
            })
          : passingReviewVerdict(prompt);
      },
      triage: () => ({
        fixTasks: [
          {
            ...makeTaskSpec({
              id: 'T002',
              suggestedFiles: ['src/shared/widget.ts'],
              checks: [{ id: 'K2', kind: 'cmd', value: 'node --version' }],
            }),
            findingIds: ['F1'],
          },
        ],
        rejected: [],
        ask: null,
      }),
      onComplete: vi.fn(),
      // The seat is saved while the review call that returns the fix task runs.
      ...seatChangeScreen(() => reviews > 0),
    });

    const result = await runTasksAndReview(options);

    const parks = events.filter((e) => e.type === 'turn_interrupted');
    expect(parks).toHaveLength(1);
    expect(parks[0]).toMatchObject({
      at: 'boundary',
      step: { kind: 'brief', taskId: 'T002', attempt: 0 },
      cause: 'seat-change',
    });
    expect(implementer.implement).not.toHaveBeenCalled();
    expect(reviews).toBe(1);
    expect(result.completed).toBe(false);
  });

  it('a fix task runs the red it answers again, so a still-red fix retries before the next review', async () => {
    const { projectDir, sessionId, head } = setupProject();
    writeFileSync(
      join(projectDir, 'Makefile'),
      'test:\n\t@test -f src/fixed.ts || (echo "src/widget.ts(1,1): error not fixed" >&2; exit 1)\n',
    );
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const write = (dir: string, file: string) => {
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(join(dir, file), 'export const value = 1;\n');
    };
    const implementer = makeImplementer({
      implement: vi.fn().mockImplementation(async (call: ImplementerOptions) => {
        write(call.projectDir, 'src/widget.ts');
        return { success: true, output: 'code' };
      }),
      retry: vi.fn().mockImplementation(async (call: RetryOptions) => {
        write(call.projectDir, 'src/fixed.ts');
        return { success: true, output: 'fixed code' };
      }),
    });
    let reviews = 0;
    const { options } = runOptions({
      projectDir,
      sessionId,
      state: {
        ...plannedState(tasks, head),
        plan: {
          summary: 'Fix the widget.',
          decisions: [],
          criteria: [],
          checks: [{ id: 'K1', kind: 'cmd', value: 'make test' }],
          validation: null,
        },
      },
      review: (prompt) => {
        reviews += 1;
        return passingReviewVerdict(prompt);
      },
      triage: () => ({
        fixTasks: [
          {
            ...makeTaskSpec({
              id: 'T002',
              suggestedFiles: ['src/widget.ts', 'src/fixed.ts'],
              criteria: [],
              checks: [],
            }),
            findingIds: ['P1'],
          },
        ],
        rejected: [],
        ask: null,
      }),
      consult: () => guidanceConsult(),
      onComplete: vi.fn(),
      implementer,
    });

    try {
      const result = await runTasksAndReview(options);

      expect(result.state.tasks[1]?.fix?.findings[0]).toMatchObject({
        id: 'P1',
        checkIds: ['K1'],
        output: expect.stringContaining('error not fixed'),
      });
      expect(implementer.retry).toHaveBeenCalledTimes(1);
      expect(vi.mocked(implementer.retry).mock.calls[0]?.[0].error).toContain(
        'check K1 did not pass',
      );
      expect(result.state.fixCycles?.used).toBe(1);
      expect(reviews).toBe(2);
      expect(result.completed).toBe(true);
    } finally {
      await options.wctx.isolation.dispose();
    }
  });

  it.each([
    { name: 'records its verdict', stopBeforeVerdict: false },
    { name: 'continues after a verdictless halt', stopBeforeVerdict: true },
  ])('the post-fix review receives a hidden red and $name', async ({ stopBeforeVerdict }) => {
    const { projectDir, sessionId, head } = setupProject();
    writeFileSync(
      join(projectDir, 'Makefile'),
      [
        'test:',
        '\t@if test -f src/widget.ts && ! test -f src/fixed.ts; then echo "src/a.ts(1,1): error A"; fi',
        '\t@echo "src/b.ts(1,1): error B"',
        '\t@if test -f src/fixed.ts; then echo "src/c.ts(1,1): error C"; fi',
        '\t@exit 1',
        '',
      ].join('\n'),
    );
    const tasks = [
      makeTask({ id: 'T001', suggestedFiles: ['src/widget.ts'], checks: [], tests: [] }),
    ];
    const implementer = makeImplementer({
      implement: vi.fn().mockImplementation(async (call: ImplementerOptions) => {
        const file = call.task.id === 'T001' ? 'src/widget.ts' : 'src/fixed.ts';
        mkdirSync(join(call.projectDir, 'src'), { recursive: true });
        writeFileSync(join(call.projectDir, file), 'export const value = 1;\n');
        return { success: true, output: 'code' };
      }),
    });
    const state = reviewedState(tasks, head, 0);
    const { options, reviewPrompts, events } = runOptions({
      projectDir,
      sessionId,
      state: { ...state, plan: gatePlan(['make test']) },
      config: makeNoValidationConfig({ validation: { endChecks: true } }),
      implementer,
      review: (prompt) => passingReviewVerdict(prompt),
      triage: (_prompt, call) => {
        if (stopBeforeVerdict && (call === 2 || call === 3)) return '{}';
        return call === 1
          ? {
              fixTasks: [
                {
                  ...makeTaskSpec({
                    id: 'T002',
                    suggestedFiles: ['src/fixed.ts'],
                    criteria: [],
                    checks: [],
                  }),
                  findingIds: ['V1.1'],
                },
              ],
              rejected: [],
              ask: null,
            }
          : {
              fixTasks: [],
              rejected: [{ findingId: 'V1.1', reason: 'The test records this new failure.' }],
              ask: null,
            };
      },
      onComplete: vi.fn(),
    });

    options.wctx.isolation = makeWorktreeIsolation({ projectDir, sessionId });

    try {
      let result = await runTasksAndReview(options);

      if (stopBeforeVerdict) {
        expect(result.completed).toBe(false);
        expect(result.state.pendingRecovery).toMatchObject({
          reason: 'seat-protocol-error',
          seat: 'review',
        });
        expect(result.state.review?.cycle).toBe(0);
        expect(result.state.pendingTriage?.inputs).toContainEqual(
          expect.objectContaining({
            command: 'make test',
            output: expect.stringContaining('error C'),
          }),
        );
        const corrected = await applyRecoveryAction({
          projectDir,
          sessionId,
          state: result.state,
          action: 'retry-same-worker',
          bus: options.wctx.bus,
        });
        expect(corrected.ok).toBe(true);
        if (!corrected.ok) throw new Error(corrected.message);
        result = await runTasksAndReview({ ...options, state: corrected.state });
      }

      expect(reviewPrompts).toHaveLength(stopBeforeVerdict ? 4 : 2);
      const pending = reviewPrompts.at(-1)?.split('## Pending Inputs\n')[1]?.split('\n## ')[0];
      expect(pending).toContain('**V1.1** (check · defect)');
      expect(pending).toContain('New failures:\n- src/c.ts(1,1): error C');
      expect(pending).not.toContain('src/a.ts(1,1): error A');
      expect(pending).not.toContain('src/b.ts(1,1): error B');
      expect(pending).not.toContain('Output tail:');
      expect(result.state.review?.cycle).toBe(1);
      expect(result.state.tasks[1]).toMatchObject({
        id: 'T002',
        status: 'done',
        fix: {
          cycle: 1,
          findings: [
            {
              id: 'V1.1',
              commands: { V1: 'make test' },
              failureKeys: { V1: ['src/a.ts(1,1): error A'] },
              redKeys: { V1: ['src/a.ts(1,1): error A', 'src/b.ts(1,1): error B'] },
            },
          ],
        },
        checkResults: [{ id: 'V1', status: 'pass' }],
      });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'full_suite',
          id: 'V1',
          moment: 'brief',
          status: 'done',
          passed: true,
          ownLeft: 0,
          others: 2,
        }),
      );
      expect(implementer.implement).toHaveBeenCalledTimes(2);
      expect(implementer.retry).not.toHaveBeenCalled();
    } finally {
      await options.wctx.isolation.dispose();
    }
  });

  it.each([
    { scope: 'final' as const, cycle: 0 },
    { scope: 'task' as const, cycle: 1 },
  ])(
    'continues a post-fix review with inputs left under a $scope review',
    async ({ scope, cycle }) => {
      const { projectDir, sessionId, head } = setupProject();
      const task = makeTask({
        id: 'T001',
        suggestedFiles: ['src/alpha.ts'],
        status: 'done',
        checks: BRIEF_CHECKS,
      });
      const state: WorkflowState = {
        ...resumedReviewState([task], head, 1),
        plan: gatePlan(['node --version']),
        review: {
          scope,
          cycle,
          verdict: failedReviewVerdict('task T001', 'The original check failed.'),
          outcome: 'fail',
          verification: [],
          at: '2026-10-09T10:00:00.000Z',
        },
        pendingTriage: {
          inputs: [
            {
              id: 'P1',
              kind: 'defect',
              source: 'check',
              file: 'src/alpha.ts',
              text: 'The previous pre-review failed.',
              checkIds: ['K1'],
            },
          ],
        },
      };
      const commands: string[] = [];
      const baseCommands: string[] = [];
      const output = 'src/alpha.ts(1,1): error continued pre-review failure.';
      vi.spyOn(commandRunner, 'runCommand').mockImplementation(async (cmd, args, options) => {
        const command = [cmd, ...args].join(' ');
        (options?.cwd?.startsWith(runBaseTreesRoot()) ? baseCommands : commands).push(command);
        if (cmd === 'tsc') throw processError.exitCode({ command, code: 2, stderr: '', output });
        return { stdout: 'ok', stderr: '', code: 0 };
      });
      const { options, reviewPrompts, events } = runOptions({
        projectDir,
        sessionId,
        state,
        config: makeNoValidationConfig({ validation: { endChecks: true } }),
        review: (prompt) => passingReviewVerdict(prompt),
        triage: () => ({
          fixTasks: [],
          rejected: [{ findingId: 'P1', reason: 'The test records this failure.' }],
          ask: null,
        }),
        onComplete: vi.fn(),
      });

      const result = await runTasksAndReview(options);

      expect(commands).toEqual(['tsc --noEmit', 'node --version']);
      expect(baseCommands).toEqual(['node --version']);
      expect(reviewPrompts).toHaveLength(1);
      expect(reviewPrompts[0]).toContain(output);
      expect(reviewPrompts[0]).toContain('**P1** (check · defect)');
      expect(result.state.tasks[0]?.checkResults).toContainEqual({ id: 'K1', status: 'fail' });
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'full_suite', id: 'V1', command: 'node --version' }),
      );
    },
  );

  it('stopping the base check before build leaves no result or base tree', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const task = makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'] });
    const state: WorkflowState = {
      ...reviewedState([task], head, 0),
      plan: gatePlan(['npm test']),
    };
    const cancel = new AbortController();
    const baseStarted = Promise.withResolvers<void>();
    vi.spyOn(commandRunner, 'runCommand').mockImplementation(async (_cmd, _args, options) => {
      if (options?.cwd?.startsWith(runBaseTreesRoot()) !== true) {
        return { stdout: 'ok', stderr: '', code: 0 };
      }
      baseStarted.resolve();
      return new Promise<never>((_, reject) => {
        options.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
          once: true,
        });
      });
    });
    const implementer = makeImplementer({
      implement: vi.fn().mockImplementation(async () => {
        return {
          success: false,
          output: '',
          error: 'Please log out and sign in again.',
          outcome: 'unauthenticated',
          usage: { inputTokens: 3, outputTokens: 0 },
        };
      }),
    });
    const { options, events } = runOptions({
      projectDir,
      sessionId,
      state,
      implementer,
      config: makeNoValidationConfig({
        implementer: { kind: 'cli', tool: 'codex' },
        validation: { endChecks: true },
      }),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
    });

    const pending = runTasksAndReview({
      ...options,
      wctx: { ...options.wctx, signal: cancel.signal },
    });
    await baseStarted.promise;
    cancel.abort();
    const result = await pending;

    expect(result.completed).toBe(false);
    expect(implementer.implement).not.toHaveBeenCalled();
    expect(
      events.flatMap((event) =>
        event.type === 'full_suite' && event.moment === 'base' ? [[event.id, event.status]] : [],
      ),
    ).toEqual([
      ['V1', 'running'],
      ['V1', 'stopped'],
    ]);
    expect(readEvidenceLedger({ projectDir, sessionId })?.commandRuns ?? []).toEqual([]);
    expect(
      readdirSync(runBaseTreesRoot()).filter((name) => name.startsWith(`base-${process.pid}-`)),
    ).toEqual([]);
  });

  it('the no-progress halt names the blockers and offers the exits', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const { events, options, triagePrompts } = runOptions({
      projectDir,
      sessionId,
      state: stuckReviewState(tasks, head, ['finding:F1']),
      review: (prompt) =>
        failedReviewVerdict(prompt, 'src/alpha.ts still crashes', { taskId: 'T001' }),
      onComplete: vi.fn(),
    });

    const result = await runTasksAndReview(options);

    expect(result.completed).toBe(false);
    expect(result.state.reviewStatus).toBe('failed');
    expect(result.state.phase).toBe('complete');
    expect(result.state.pendingRecovery).toMatchObject({
      reason: 'review-failed',
      seat: 'build',
      message: 'Final review made no progress on F1 after fix cycle 2',
    });
    expect(result.state.pendingRecovery?.availableActions).toEqual([
      'revise',
      'accept-as-is',
      'end-run',
    ]);
    expect(result.state.pendingRecovery?.recommendedAction).toBe('revise');
    expect(result.state.reviewedCandidate).toBeDefined();
    expect(triagePrompts).toHaveLength(0);
    expect(events.find((e) => e.type === 'error' && e.code === 'review_failed')).toBeDefined();
    expect(events.find((e) => e.type === 'workflow_complete')).toMatchObject({
      review: 'failed',
      blocking: 1,
    });
  });

  it.each([
    ['worktree', { kind: 'ready-to-apply', override: true }],
    ['checkout', { kind: 'closed', as: 'complete' }],
  ] as const)(
    "completes a %s run on the planner's accept of a stuck final review, with the failed verdict",
    async (kind, status) => {
      const { projectDir, sessionId, head } = setupProject();
      const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
      const onComplete = vi.fn();
      const note = 'The crash path is unreachable from the public API';
      const { events, options } = runOptions({
        projectDir,
        sessionId,
        state: {
          ...stuckReviewState(tasks, head, ['finding:F1']),
          ...(kind === 'checkout' && {
            workspace: { kind: 'checkout', path: projectDir, base: { snapshotId: 'base', head } },
          }),
        },
        review: (prompt) =>
          failedReviewVerdict(prompt, 'src/alpha.ts still crashes', { taskId: 'T001' }),
        consult: () => ({
          answer: { diagnosis: 'The crash is unreachable', action: 'accept', note },
        }),
        onComplete,
        ...(kind === 'checkout' && {
          config: makeNoValidationConfig({ workflow: { isolation: 'none' } }),
        }),
      });

      const result = await runTasksAndReview(options);

      expect(result.completed).toBe(true);
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(result.state.pendingRecovery).toBeUndefined();
      expect(result.state.reviewStatus).toBe('failed');
      expect(result.state.acceptedAsIs).toMatchObject({ note, by: 'planner' });
      expect(
        deriveRunStatus({ reviewNone: false, state: result.state, liveness: 'not-alive' }),
      ).toEqual(status);
      expect(events.filter((e) => e.type === 'workflow_complete')).toMatchObject([
        { review: 'failed', blocking: 1 },
      ]);
    },
  );

  it("gives the next review the result of the planner's verify of a stuck review", async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    let runs = 0;
    vi.spyOn(commandRunner, 'runCommand').mockImplementation(async (cmd, args) => {
      const command = [cmd, ...args].join(' ');
      if (cmd === 'test' && ++runs === 1)
        throw processError.exitCode({ command, code: 1, stderr: '', output: 'flaky red' });
      return { stdout: 'ok', stderr: '', code: 0 };
    });
    const unverified = (prompt: string) => ({
      ...failedReviewVerdict(prompt, 'K9 did not show the greeting works', {
        kind: 'unverified',
        checkIds: ['K9'],
      }),
      fixTasks: [],
      rejected: [{ findingId: 'P1', reason: 'K9 is flaky' }],
    });
    const { reviewPrompts, options } = runOptions({
      projectDir,
      sessionId,
      state: {
        ...resumedReviewState(tasks, head, 0),
        plan: {
          summary: 'Greet.',
          decisions: [],
          criteria: [],
          checks: [{ id: 'K9', kind: 'cmd', value: 'test -e greeting.txt' }],
          validation: null,
        },
      },
      review: (prompt, call) => (call === 1 ? unverified(prompt) : passingReviewVerdict(prompt)),
      consult: () => ({
        answer: { diagnosis: 'K9 is flaky', action: 'verify', checkIds: ['K9'], reason: 'flaky' },
      }),
      onComplete: vi.fn(),
    });

    const result = await runTasksAndReview(options);

    // The pre-review run of K9 is red, and the review sets that red aside as flaky; the planner's
    // verify runs it past that red, and the next review reads the green.
    expect(runs).toBe(2);
    expect(reviewPrompts).toHaveLength(2);
    expect(reviewPrompts[0]).toContain('- plan check K9: fail');
    expect(reviewPrompts[1]).toContain('- plan check K9: pass');
    expect(reviewPrompts[1]).toContain('no-progress → verify: K9 is flaky');
    expect(result.state.reviewStatus).toBe('passed');
  });

  // A checkout run has nothing to apply: accepting the failed review as is records the override,
  // keeps the failed verdict and closes the run, as a passing review would.
  it('the no-progress halt of a checkout run offers accept as is, which closes the run on the failed verdict', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const { options } = runOptions({
      projectDir,
      sessionId,
      state: {
        ...stuckReviewState(tasks, head, ['finding:F1']),
        workspace: { kind: 'checkout', path: projectDir, base: { snapshotId: 'base', head } },
      },
      review: (prompt) =>
        failedReviewVerdict(prompt, 'src/alpha.ts still crashes', { taskId: 'T001' }),
      onComplete: vi.fn(),
      config: makeNoValidationConfig({ workflow: { isolation: 'none' } }),
    });

    const result = await runTasksAndReview(options);

    expect(result.state.pendingRecovery?.reason).toBe('review-failed');
    expect(result.state.pendingRecovery?.availableActions).toEqual([
      'revise',
      'accept-as-is',
      'end-run',
    ]);
    const accepted = await applyRecoveryAction({
      projectDir,
      sessionId,
      state: result.state,
      action: 'accept-as-is',
      bus: makeBusRecorder().bus,
      comment: plainUserMessage('Ship it as is'),
    });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) throw new Error(accepted.message);
    expect(accepted.state.reviewStatus).toBe('failed');
    expect(accepted.state.acceptedAsIs).toBeDefined();
    expect(
      deriveRunStatus({ reviewNone: false, state: accepted.state, liveness: 'not-alive' }),
    ).toEqual({
      kind: 'closed',
      as: 'complete',
    });
  });

  it('End run at the no-progress halt of a checkout run closes it as ended and writes no run.patch', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const { options, triagePrompts } = runOptions({
      projectDir,
      sessionId,
      state: {
        ...stuckReviewState(tasks, head, ['finding:F1']),
        workspace: { kind: 'checkout', path: projectDir, base: { snapshotId: 'base', head } },
      },
      review: (prompt) =>
        failedReviewVerdict(prompt, 'src/alpha.ts still crashes', { taskId: 'T001' }),
      onComplete: vi.fn(),
      config: makeNoValidationConfig({ workflow: { isolation: 'none' } }),
    });

    const result = await runTasksAndReview(options);

    expect(result.completed).toBe(false);
    expect(result.state.reviewStatus).toBe('failed');
    expect(result.state.pendingRecovery).toMatchObject({
      reason: 'review-failed',
      seat: 'build',
      message: 'Final review made no progress on F1 after fix cycle 2',
    });
    expect(triagePrompts).toHaveLength(0);

    const ended = await applyRecoveryAction({
      projectDir,
      sessionId,
      state: result.state,
      action: 'end-run',
      bus: makeBusRecorder().bus,
    });
    expect(ended.ok).toBe(true);
    if (!ended.ok) throw new Error(ended.message);
    expect(ended.status).toBe('closed');
    expect(
      deriveRunStatus({ reviewNone: false, state: ended.state, liveness: 'not-alive' }),
    ).toEqual({
      kind: 'closed',
      as: 'ended',
    });
    expect(existsSync(join(sessionDir(projectDir, sessionId), 'run.patch'))).toBe(false);
  });

  it('a reject that reopens a brief after a failed final review runs the plan checks again before the next verdict', async () => {
    const { projectDir, sessionId, head } = setupProject();
    writeFileSync(
      join(projectDir, 'Makefile'),
      'test:\n\t@test -f fixed.txt || (echo "not fixed" >&2; exit 1)\n',
    );
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const config = makeNoValidationConfig({ workflow: { isolation: 'none' } });
    const failed = runOptions({
      projectDir,
      sessionId,
      state: {
        ...stuckReviewState(tasks, head, ['check:make test:']),
        plan: {
          summary: 'Fix the widget.',
          decisions: [],
          criteria: [],
          checks: [{ id: 'K1', kind: 'cmd', value: 'make test' }],
          validation: null,
        },
        workspace: { kind: 'checkout', path: projectDir, base: { snapshotId: 'base', head } },
      },
      review: (prompt) => passingReviewVerdict(prompt),
      triage: () => ({
        fixTasks: [
          {
            ...makeTaskSpec({ id: 'T002', suggestedFiles: ['src/alpha.ts'] }),
            criteria: [],
            checks: [],
            findingIds: ['P1'],
          },
        ],
        rejected: [],
        ask: null,
      }),
      onComplete: vi.fn(),
      config,
    });
    const halted = await runTasksAndReview(failed.options);
    expect(halted.state.pendingRecovery?.reason).toBe('review-failed');
    expect(halted.state.pendingTriage?.inputs).toContainEqual(
      expect.objectContaining({ id: 'P1', source: 'check' }),
    );

    writeFileSync(join(projectDir, 'fixed.txt'), 'fixed\n');
    const rejected = transition(halted.state, {
      type: 'RECORD_REJECT',
      removed: ['src/alpha.ts'],
      booked: [taskId('T001')],
    });
    const { events, options } = runOptions({
      projectDir,
      sessionId,
      state: rejected,
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
      config,
    });
    const result = await runTasksAndReview(options);

    const planCheck = events.findIndex(
      (event) => event.type === 'full_suite' && event.moment === 'plan' && event.id === 'K1',
    );
    const verdict = events.findIndex(
      (event) => event.type === 'review_step' && event.step === 'verdict',
    );
    expect(planCheck).toBeGreaterThanOrEqual(0);
    expect(planCheck).toBeLessThan(verdict);
    expect(result.state.reviewStatus).toBe('passed');
  });

  it('a fail with only unverified criteria halts without a triage', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const { options, triagePrompts } = runOptions({
      projectDir,
      sessionId,
      state: {
        ...reviewedState(tasks, head, tasks.length),
        plan: {
          summary: 'Greet people by name',
          decisions: [],
          criteria: [{ id: 'C1', text: 'The rendered greeting is checked', checkIds: ['K1'] }],
          checks: [{ id: 'K1', kind: 'render', value: 'greeting-render' }],
          validation: null,
        },
      },
      review: (prompt) => {
        const base = passingReviewVerdict(prompt);
        return {
          ...base,
          criteria: base.criteria.map((criterion) => ({ ...criterion, status: 'unverified' })),
        };
      },
      onComplete: vi.fn(),
      // The render runs and leaves no image, so the reviewer can only call C1 unverified.
      config: makeNoValidationConfig({ workflow: {}, validation: { render: 'true {id} {out}' } }),
    });

    const result = await runTasksAndReview(options);

    expect(result.completed).toBe(false);
    expect(triagePrompts).toHaveLength(0);
    expect(result.state.pendingRecovery).toMatchObject({
      reason: 'review-failed',
      message: 'Final review failed with 1 unverified criterion',
    });
    expect(result.state.pendingRecovery?.availableActions).toContain('revise');
  });

  describe('a review seat with no image input and unverified render criteria', () => {
    const NO_IMAGE_REVIEWER = { kind: 'cli', tool: 'opencode', model: 'text-only' } as const;
    const modelCache = makeModelCacheAccessor({
      providerModels: { opencode: [{ id: NO_IMAGE_REVIEWER.model, supportsImages: false }] },
    });

    async function haltOnUnverified(
      criteria: { id: string; text: string; checkIds: string[] }[],
      reviewer: NonNullable<Config['reviewer']> = NO_IMAGE_REVIEWER,
    ) {
      const { projectDir, sessionId, head } = setupProject();
      const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
      const { options } = runOptions({
        projectDir,
        sessionId,
        state: {
          ...reviewedState(tasks, head, tasks.length),
          plan: {
            summary: 'Greet people by name',
            decisions: [],
            criteria,
            checks: [{ id: 'K1', kind: 'render', value: 'greeting-render' }],
            validation: null,
          },
        },
        review: (prompt) => {
          const base = passingReviewVerdict(prompt);
          return {
            ...base,
            criteria: base.criteria.map((criterion) => ({ ...criterion, status: 'unverified' })),
          };
        },
        onComplete: vi.fn(),
        modelCache,
        config: makeNoValidationConfig({
          workflow: {},
          reviewer,
          validation: { render: 'true {id} {out}' },
        }),
      });
      return (await runTasksAndReview(options)).state.pendingRecovery;
    }

    it('halts on the review seat and recommends Try again when render criteria are the only cause', async () => {
      const issue = await haltOnUnverified([
        { id: 'C1', text: 'The rendered greeting is checked', checkIds: ['K1'] },
      ]);

      expect(issue).toMatchObject({
        reason: 'review-failed',
        seat: 'review',
        message: 'Final review needs a REVIEW seat that reads images',
        recommendedAction: 'retry-same-worker',
      });
      expect(issue?.availableActions).not.toContain('revise');
    });

    it('keeps Review again when a criterion with no render check is also unverified', async () => {
      const issue = await haltOnUnverified([
        { id: 'C1', text: 'The rendered greeting is checked', checkIds: ['K1'] },
        { id: 'C2', text: 'The greeting names the user', checkIds: [] },
      ]);

      expect(issue).toMatchObject({
        reason: 'review-failed',
        message: 'Final review failed with 2 unverified criteria',
        recommendedAction: 'revise',
      });
    });

    it('keeps Review again when a review seat that reads images left a render criterion unverified', async () => {
      const issue = await haltOnUnverified(
        [{ id: 'C1', text: 'The rendered greeting is checked', checkIds: ['K1'] }],
        { kind: 'cli', tool: 'claude-code' },
      );

      expect(issue).toMatchObject({
        reason: 'review-failed',
        seat: 'build',
        message: 'Final review failed with 1 unverified criterion',
        recommendedAction: 'revise',
      });
    });
  });

  it('hands the render to an API reviewer whose detected model takes images, so its render criterion passes', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const png = join(sessionDir(projectDir, sessionId), 'dashboard.png');
    writeFileSync(
      png,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1X8AAAAASUVORK5CYII=',
        'base64',
      ),
    );
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const { options, reviewPrompts } = runOptions({
      projectDir,
      sessionId,
      state: {
        ...reviewedState(tasks, head, tasks.length),
        plan: {
          summary: 'Render the dashboard',
          decisions: [],
          criteria: [{ id: 'C1', text: 'The dashboard is readable', checkIds: ['K1'] }],
          checks: [{ id: 'K1', kind: 'render', value: 'dashboard' }],
          validation: null,
        },
      },
      review: (prompt) => {
        const verdict = passingReviewVerdict(prompt);
        return {
          ...verdict,
          criteria: verdict.criteria.map((criterion) => ({
            ...criterion,
            evidence: 'dashboard: labels are readable and columns align.',
          })),
        };
      },
      onComplete: vi.fn(),
      config: makeNoValidationConfig({
        workflow: {},
        validation: { render: `cp ${png} {out}` },
        reviewer: {
          kind: 'api',
          provider: 'lm-studio',
          model: 'vision-model',
          apiBase: 'http://localhost:1234/v1',
        },
      }),
      modelCache: {
        getProviderModels: () => null,
        getModelsDevCatalog: () => null,
        getScopedProviderRuntime: ({ role }) => ({
          connection: { role, provider: 'lm-studio', contextKey: role },
          state: 'fresh',
          catalog: 'populated',
          models: [{ id: 'vision-model', supportsImages: role === 'reviewer' }],
          fetchedAt: 1,
          validatedAt: 1,
        }),
      },
    });

    const result = await runTasksAndReview(options);

    expect(reviewPrompts).toHaveLength(1);
    expect(reviewPrompts[0]).not.toContain(NO_VISION_REVIEW);
    expect(result.state.pendingRecovery).toBeUndefined();
    expect(result.completed).toBe(true);
  });

  it('pending inputs reach a new review before fix work starts', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const { reviewPrompts, triagePrompts, options } = runOptions({
      projectDir,
      sessionId,
      state: {
        ...resumedReviewState(tasks, head, 2),
        fixCycles: { used: 2, notes: ['log the error, then rethrow it'] },
        reviewStatus: undefined,
        completedAt: undefined,
        pendingTriage: {
          inputs: [
            {
              id: 'U1',
              kind: 'defect',
              source: 'user',
              text: 'log the error, then rethrow it',
              file: null,
            },
          ],
        },
        review: {
          cycle: 2,
          verdict: {
            tasks: [{ id: taskId('T001'), plan: 'met', note: '' }],
            criteria: [{ id: 'C1', status: 'pass', evidence: '' }],
            findings: [],
          },
          outcome: 'fail',
          verification: [],
          at: '2026-10-04T10:00:00.000Z',
        },
      },
      review: (prompt) => passingReviewVerdict(prompt),
      triage: () => ({
        fixTasks: [
          {
            ...makeTaskSpec({ id: 'T002', suggestedFiles: ['src/shared/widget.ts'] }),
            criteria: [],
            checks: [],
            findingIds: ['U1'],
          },
        ],
        rejected: [],
        ask: null,
      }),
      onComplete: vi.fn(),
    });

    const result = await runTasksAndReview(options);

    expect(result.completed).toBe(true);
    // The reviewer judges the correction and then the fixed candidate.
    expect(reviewPrompts).toHaveLength(2);
    expect(triagePrompts).toHaveLength(1);
    expect(triagePrompts[0]).toContain('log the error, then rethrow it');
    expect(result.state.fixCycles?.used).toBe(3);
    expect(result.state.tasks[1]?.fix).toEqual({
      cycle: 3,
      findings: [{ id: 'U1', text: 'log the error, then rethrow it', acceptance: null }],
    });
    expect(result.state.tasks[0]?.status).toBe('done');
  });

  it('obtains a typed review for a correction to an old Markdown-only review', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const old = {
      ...resumedReviewState(tasks, head, 2),
      phase: 'complete' as const,
      reviewStatus: 'failed' as const,
      reviewFixes: { cycle: 2, findings: { T001: ['Old Markdown defect'] } },
      pendingRecovery: buildReviewFailedRecoveryIssue({
        blocking: 1,
        phase: 'complete',
        createdAt: '2026-10-04T00:00:00Z',
      }),
    };
    writeSpecFile(
      { projectDir, sessionId },
      'review.md',
      '### Verdict\nfail\n\n### Findings\n- **Critical**: Old Markdown defect',
    );
    const corrected = await applyRecoveryAction({
      projectDir,
      sessionId,
      state: old,
      action: 'revise',
      bus: makeBusRecorder().bus,
      comment: plainUserMessage('Preserve the old session correction'),
    });
    expect(corrected.ok).toBe(true);
    if (!corrected.ok) throw new Error(corrected.message);
    const { reviewPrompts, triagePrompts, options } = runOptions({
      projectDir,
      sessionId,
      state: corrected.state,
      review: (prompt) => passingReviewVerdict(prompt),
      triage: () => ({
        fixTasks: [],
        rejected: [{ findingId: 'U1', reason: 'The correction is satisfied' }],
        ask: null,
      }),
      onComplete: vi.fn(),
    });
    const result = await runTasksAndReview(options);
    expect(result.completed).toBe(true);
    expect(reviewPrompts).toHaveLength(1);
    expect(triagePrompts).toHaveLength(1);
    expect(triagePrompts[0]).toContain('Preserve the old session correction');
    expect(result.state.tasks[0]).toEqual(tasks[0]);
    expect(result.state.fixCycles?.used).toBe(2);
  });

  it('a twice-invalid review halts with reviewer protocol recovery', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const { reviewPrompts, events, options } = runOptions({
      projectDir,
      sessionId,
      state: plannedState(tasks, head),
      review: (prompt) => ({ ...passingReviewVerdict(prompt), tasks: [] }),
      onComplete: vi.fn(),
    });
    const result = await runTasksAndReview(options);
    expect(result.completed).toBe(false);
    expect(reviewPrompts).toHaveLength(2);
    expect(result.state.pendingRecovery).toMatchObject({
      reason: 'seat-protocol-error',
      seat: 'review',
    });
    expect(result.state.pendingRecovery?.availableActions).toContain('retry-same-worker');
    expect(events.find((event) => event.type === 'workflow_complete')).toBeUndefined();
  });

  it('an invalid fix answer halts on the reviewer seat', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const { events, options } = runOptions({
      projectDir,
      sessionId,
      state: plannedState(tasks, head),
      review: (prompt) =>
        failedReviewVerdict(prompt, 'src/alpha.ts drops the error', { taskId: 'T001' }),
      triage: () => 'not the triage shape',
      onComplete: vi.fn(),
    });

    const result = await runTasksAndReview(options);

    expect(result.completed).toBe(false);
    expect(result.state.pendingRecovery).toMatchObject({
      reason: 'seat-protocol-error',
      seat: 'review',
    });
    expect(events.find((e) => e.type === 'workflow_complete')).toBeUndefined();
  });

  it("closes a continued run with the run's completed briefs, not only the ones it ran", async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [
      makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' }),
      makeTask({ id: 'T002', suggestedFiles: ['src/beta.ts'] }),
    ];
    const { events, options } = runOptions({
      projectDir,
      sessionId,
      state: reviewedState(tasks, head, 1),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
    });

    await runTasksAndReview(options);
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));
    const sink = createStdoutTextSink({ output });
    for (const event of events) sink(event);

    expect(events.filter((e) => e.type === 'task_completed')).toHaveLength(1);
    expect(events.find((e) => e.type === 'workflow_complete')).toMatchObject({
      completedTasks: 2,
    });
    expect(chunks.join('').trimEnd().split('\n').at(-1)).toBe('done: 2 tasks');
  });
});

/**
 * A direct writer that edits nothing, held to the CLI implementer's zero-change
 * rule: only an attempt allowed to change nothing may complete that way.
 */
function noChangeImplementer(): Implementer {
  const attempt = async (call: ImplementerOptions): Promise<ImplementerResult> =>
    call.allowNoChange === true
      ? { success: true, output: 'already done' }
      : {
          success: false,
          output: 'nothing to do',
          error: 'Tool implementer (claude-code) exited without changing any files',
          outcome: 'no-staged-change',
        };
  return makeImplementer({
    implement: vi.fn().mockImplementation(attempt),
    retry: vi.fn().mockImplementation(attempt),
  });
}

describe('runTasksAndReview review fix with nothing to change', { timeout: 120_000 }, () => {
  it('still escalates a brief that is not reopened when it changes nothing', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [
      makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' }),
      makeTask({ id: 'T002', suggestedFiles: ['src/beta.ts'] }),
    ];
    const implementer = noChangeImplementer();
    const { events, options } = runOptions({
      projectDir,
      sessionId,
      state: reviewedState(tasks, head, 1),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
      implementer,
    });

    const result = await runTasksAndReview(options);

    expect(vi.mocked(implementer.implement).mock.calls[0]?.[0].allowNoChange).not.toBe(true);
    expect(events.find((e) => e.type === 'task_escalating')).toMatchObject({ taskId: 'T002' });
    expect(events.find((e) => e.type === 'task_completed')).toBeUndefined();
    expect(result.completed).toBe(false);
    expect(result.state.tasks[1]?.status).not.toBe('done');
  });
});

/** A direct writer that writes its brief's file and records every retry prompt it is given. */
function promptRecordingImplementer(prompts: string[]): Implementer {
  const write = (task: Task, projectDir: string): void => {
    const file = task.suggestedFiles[0];
    mkdirSync(join(projectDir, dirname(file)), { recursive: true });
    writeFileSync(join(projectDir, file), `export const value = ${Date.now()};\n`);
  };
  return makeImplementer({
    implement: vi.fn().mockImplementation(async (call: ImplementerOptions) => {
      write(call.task, call.projectDir);
      return { success: true, output: 'code' };
    }),
    retry: vi.fn().mockImplementation(async (call: RetryOptions) => {
      prompts.push(
        formatRetryPrompt({
          task: call.task,
          context: call.context,
          error: call.error,
          attempt: call.attempt,
          kind: call.kind,
          writesFiles: 'direct',
        }),
      );
      write(call.task, call.projectDir);
      return { success: true, output: 'fixed' };
    }),
  });
}

describe('runTasksAndReview review fix instruction', { timeout: 120_000 }, () => {
  it('leaves the review instruction out of a retry after a validation failure', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [
      makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], checks: BRIEF_CHECKS }),
    ];
    const prompts: string[] = [];
    failCheckOnce('TS2322 in src/alpha.ts');
    const { options } = runOptions({
      projectDir,
      sessionId,
      state: reviewedState(tasks, head, 0),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
      consult: () => guidanceConsult(),
      implementer: promptRecordingImplementer(prompts),
      config: makeNoValidationConfig({ workflow: { review: 'task' } }),
    });

    await runTasksAndReview(options);

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('TS2322 in src/alpha.ts');
    expect(prompts[0]).not.toContain('These findings come from the final review.');
  });
});

describe('runTasksAndReview review halt', { timeout: 120_000 }, () => {
  it('hands the final review the run\u2019s skills context', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const skillsContext = '## Active Project Skills\n\n### AuthSkill\nREVIEW-SKILL-BODY';
    const { reviewPrompts, options } = runOptions({
      projectDir,
      sessionId,
      state: resumedReviewState(tasks, head, 0),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
      skillsContext,
    });

    await runTasksAndReview(options);

    expect(reviewPrompts).toEqual([expect.stringContaining(skillsContext)]);
  });

  it('an operator correction re-reviews without running gates before its fix tasks', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const failed = runOptions({
      projectDir,
      sessionId,
      state: stuckReviewState(tasks, head, ['finding:F1']),
      review: (prompt) =>
        failedReviewVerdict(prompt, 'src/alpha.ts drops the error', { taskId: 'T001' }),
      onComplete: vi.fn(),
    });
    const halted = await runTasksAndReview(failed.options);
    expect(halted.state.pendingRecovery?.availableActions).toContain('revise');
    expect(halted.state.review).toBeDefined();

    const { bus } = makeBusRecorder();
    const corrected = await applyRecoveryAction({
      projectDir,
      sessionId,
      state: halted.state,
      action: 'revise',
      bus,
      comment: plainUserMessage('log the error, then rethrow it'),
    });
    expect(corrected.ok).toBe(true);
    if (!corrected.ok) return;
    expect(corrected.state.phase).toBe('final-review');
    expect(corrected.state.pendingTriage?.inputs[0]?.text).toBe('log the error, then rethrow it');

    const onComplete = vi.fn();
    const { events, implementer, triagePrompts, options } = runOptions({
      projectDir,
      sessionId,
      state: corrected.state,
      review: (prompt) => passingReviewVerdict(prompt),
      triage: () => ({
        fixTasks: [
          {
            ...makeTaskSpec({
              id: 'T002',
              suggestedFiles: ['src/shared/widget.ts'],
              criteria: [],
              checks: [{ id: 'K2', kind: 'cmd', value: 'node --version' }],
            }),
            findingIds: ['U3'],
          },
        ],
        rejected: [],
        ask: null,
      }),
      onComplete,
    });
    // The re-review that answers the correction runs no reviewer checks; the review after the
    // fix task does, once.
    const checkRows = () => events.filter((event) => event.type === 'review_checks').length;
    const answer = options.wctx.reviewer.typedCall;
    let reviewerCalls = 0;
    options.wctx.reviewer = makePlanner({
      typedCall: (ctx) => {
        expect(checkRows()).toBe(reviewerCalls++ === 0 ? 0 : 1);
        return answer(ctx);
      },
    });
    const result = await runTasksAndReview(options);

    // The reviewer answers the correction while completed briefs stay done.
    expect(triagePrompts).toHaveLength(1);
    expect(triagePrompts[0]).toContain('log the error, then rethrow it');
    expect(implementer.retry).not.toHaveBeenCalled();
    const fixed = result.state.tasks[1];
    expect(fixed?.fix?.cycle).toBe(3);
    expect(fixed?.fix?.findings.map((finding) => finding.id)).toEqual(['U3']);
    expect(events.filter((e) => e.type === 'workflow_complete')).toEqual([
      expect.objectContaining({ review: 'passed' }),
    ]);
    expect(checkRows()).toBe(1);
    expect(result.completed).toBe(true);
    expect(result.state.reviewStatus).toBe('passed');
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('parks for a seat change before the review that a typed correction starts', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    let reviews = 0;
    const review = (prompt: string) => {
      reviews += 1;
      return failedReviewVerdict(prompt, 'src/alpha.ts drops the error', { taskId: 'T001' });
    };
    const failed = runOptions({
      projectDir,
      sessionId,
      state: stuckReviewState(tasks, head, ['finding:F1']),
      review,
      onComplete: vi.fn(),
    });
    const halted = await runTasksAndReview(failed.options);
    const corrected = await applyRecoveryAction({
      projectDir,
      sessionId,
      state: halted.state,
      action: 'revise',
      bus: makeBusRecorder().bus,
      comment: plainUserMessage('log the error, then rethrow it'),
    });
    if (!corrected.ok) throw new Error('the halt did not take the correction');
    expect(corrected.state.fixCycles?.used).toBe(2);
    expect(reviews).toBe(1);

    const { events, options } = runOptions({
      projectDir,
      sessionId,
      state: corrected.state,
      review,
      onComplete: vi.fn(),
      // The seat was saved while the review call before the halt ran.
      ...seatChangeScreen(() => reviews > 0),
    });
    const result = await runTasksAndReview(options);

    const parks = events.filter((e) => e.type === 'turn_interrupted');
    expect(parks).toHaveLength(1);
    expect(parks[0]).toMatchObject({
      at: 'boundary',
      step: { kind: 'review', cycle: 2 },
      cause: 'seat-change',
    });
    expect(reviews).toBe(1);
    expect(result.completed).toBe(false);
  });

  it('a passing review still completes at persisted cycle 2', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const onComplete = vi.fn();
    const { options } = runOptions({
      projectDir,
      sessionId,
      state: resumedReviewState(tasks, head, 2),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete,
    });

    const result = await runTasksAndReview(options);

    expect(result.completed).toBe(true);
    expect(result.state.reviewStatus).toBe('passed');
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('an abort during review leaves the run on final-review for a retry', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const controller = new AbortController();
    const first = runOptions({
      projectDir,
      sessionId,
      state: reviewedState(tasks, head, tasks.length),
      review: (prompt) => {
        controller.abort();
        return passingReviewVerdict(prompt);
      },
      onComplete: vi.fn(),
      signal: controller.signal,
    });

    const aborted = await runTasksAndReview(first.options);
    expect(aborted.completed).toBe(false);
    expect(aborted.state.phase).toBe('final-review');

    const second = runOptions({
      projectDir,
      sessionId,
      state: aborted.state,
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
    });

    const resumed = await runTasksAndReview(second.options);
    expect(resumed.completed).toBe(true);
    expect(resumed.state.reviewStatus).toBe('passed');
  });
});

const MERGED_HUNK = '@@ -1 +1 @@\n-export const value = 1;\n+export const value = 2;\n';

/** A run Apply sent back to review because the merge changed the reviewed candidate. */
function integrationReviewState(tasks: Task[], head: string, cycle: number): WorkflowState {
  return {
    ...resumedReviewState(tasks, head, cycle),
    applyReview: { merged: [{ path: 'src/alpha.ts', checkoutHunks: MERGED_HUNK }], failures: [] },
  };
}

/** A ledger whose entries carry exactly the accepted changed files given. */
function ledgerFor(tasks: Task[], changed: Record<string, string[]>): EvidenceLedger {
  const ledger = createEvidenceLedger({ sessionId: 'sess-ledger', feature: 'feat', tasks });
  return {
    ...ledger,
    tasks: ledger.tasks.map((entry) => ({ ...entry, changedFiles: changed[entry.id] ?? [] })),
  };
}

describe('runTasksAndReview integration review', { timeout: 120_000 }, () => {
  it.each<[string, Config, string[], string[]]>([
    [
      'every failure pre-existing',
      makeNoValidationConfig({ validation: { endChecks: true } }),
      ['src/a.test.ts::a > old'],
      ['src/a.test.ts::a > old'],
    ],
    [
      'a new failure beside a pre-existing one',
      makeNoValidationConfig({ validation: { endChecks: true } }),
      ['src/a.test.ts::a > old', 'src/a.test.ts::a > new'],
      ['src/a.test.ts::a > old'],
    ],
    ['no gate at the run base', makeNoValidationConfig(), ['src/a.test.ts::a > old'], []],
  ])(
    'splits an Apply re-check red at the run base: %s',
    async (name, config, workspaceKeys, baseKeys) => {
      const { projectDir, sessionId, head } = setupProject();
      const T001 = makeTask({
        id: 'T001',
        suggestedFiles: ['src/alpha.ts'],
        status: 'done',
        checks: [{ id: 'K1', kind: 'cmd', value: 'node --version' }],
      });
      const state = {
        ...integrationReviewState([T001], head, 0),
        plan: gatePlan(['node --version']),
      };
      vi.spyOn(commandRunner, 'runCommand').mockImplementation(async (cmd, args, options) => {
        const command = [cmd, ...args].join(' ');
        if (cmd === 'node') {
          const keys = options?.cwd?.startsWith(runBaseTreesRoot()) ? baseKeys : workspaceKeys;
          const stderr = keys
            .map((key) => {
              const [file, title] = key.split('::');
              return ` FAIL  ${file} > ${title}`;
            })
            .join('\n');
          throw processError.exitCode({ command, code: 1, stderr });
        }
        return { stdout: 'ok', stderr: '', code: 0 };
      });
      const controller = new AbortController();
      const { options, reviewPrompts } = runOptions({
        projectDir,
        sessionId,
        state,
        config,
        review: (prompt) => {
          controller.abort();
          return passingReviewVerdict(prompt);
        },
        onComplete: vi.fn(),
        signal: controller.signal,
      });
      options.wctx.isolation = makeWorktreeIsolation({ projectDir, sessionId });

      try {
        await runTasksAndReview(options);
        const section = reviewPrompts[0]
          ?.split('## Checks re-run at Apply\n')[1]
          ?.split('\n## ')[0]
          ?.trim();
        const failures = loadState({ projectDir, sessionId })?.applyReview?.failures;
        const k1Entries = (readEvidenceLedger({ projectDir, sessionId })?.tasks ?? [])
          .find((entry) => entry.id === 'T001')
          ?.checks?.filter((check) => check.id === 'K1');
        if (name !== 'no gate at the run base') {
          expect(k1Entries?.[0]?.preExisting).toEqual(['src/a.test.ts::a > old']);
        }
        if (name === 'every failure pre-existing') {
          expect(section).toBe('All re-run checks passed.');
          expect(failures).toEqual([]);
          return;
        }
        if (name === 'a new failure beside a pre-existing one') {
          expect(
            section?.startsWith(
              [
                '- T001 check K1 did not pass (fail): 2 failures',
                'New failures:',
                '- src/a.test.ts::a > new',
                'Pre-existing failures (also red at the run base):',
                '- src/a.test.ts::a > old',
                '',
              ].join('\n'),
            ),
          ).toBe(true);
          expect(failures).toHaveLength(1);
          expect(
            failures?.[0]?.startsWith(
              'T001 check K1 did not pass (fail): 2 failures\nNew failures:',
            ),
          ).toBe(true);
          return;
        }
        expect(
          section?.startsWith(
            [
              '- T001 check K1 did not pass (fail): 1 failure',
              'Failures:',
              '- src/a.test.ts::a > old',
            ].join('\n'),
          ),
        ).toBe(true);
        expect(failures).toHaveLength(1);
        expect(failures?.[0]?.startsWith('T001 check K1 did not pass (fail): 1 failure')).toBe(
          true,
        );
      } finally {
        await options.wctx.isolation.dispose();
      }
    },
  );

  it('records a pass for an Apply re-check check whose every failure is red at the run base', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const T001 = makeTask({
      id: 'T001',
      suggestedFiles: ['src/alpha.ts'],
      status: 'done',
      checks: [
        { id: 'K1', kind: 'cmd', value: 'node --version' },
        { id: 'K2', kind: 'cmd', value: 'npm run deploy' },
      ],
    });
    const state = {
      ...integrationReviewState([T001], head, 0),
      plan: gatePlan(['node --version']),
    };
    vi.spyOn(commandRunner, 'runCommand').mockImplementation(async (cmd, args) => {
      if (cmd === 'node') {
        const command = [cmd, ...args].join(' ');
        throw processError.exitCode({ command, code: 1, stderr: ' FAIL  src/a.test.ts > a > old' });
      }
      return { stdout: 'ok', stderr: '', code: 0 };
    });
    const { options, reviewPrompts } = runOptions({
      projectDir,
      sessionId,
      state,
      config: makeNoValidationConfig({ validation: { endChecks: true } }),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
    });
    options.wctx.isolation = makeWorktreeIsolation({ projectDir, sessionId });
    try {
      const result = await runTasksAndReview(options);
      expect(result.state.pendingRecovery?.reason).toBe('required-checks-unrunnable');
      expect(reviewPrompts).toEqual([]);
      expect(loadState({ projectDir, sessionId })?.tasks[0]?.checkResults).toEqual([
        { id: 'K1', status: 'pass' },
        { id: 'K2', status: 'refused' },
      ]);
    } finally {
      await options.wctx.isolation.dispose();
    }
  });

  it.each(['task', 'plan'] as const)(
    'keeps an unassigned Rust failure in the Apply %s end-check input',
    async (origin) => {
      const { projectDir, sessionId, head } = setupProject();
      writeFileSync(
        join(projectDir, 'Cargo.toml'),
        '[package]\nname = "rust-check"\nversion = "0.1.0"\n',
      );
      const check: Check = { id: 'K-rust', kind: 'test', value: 'src/lib.rs' };
      const tasks = [
        makeTask({
          id: 'T001',
          suggestedFiles: ['src/lib.rs'],
          status: 'done',
          checks: origin === 'task' ? [check] : [],
        }),
      ];
      const output = 'test tests::adds ... FAILED';
      vi.spyOn(commandRunner, 'runCommand').mockRejectedValue(
        processError.exitCode({ command: 'cargo test', code: 1, stderr: '', output }),
      );
      const controller = new AbortController();
      const { options, reviewPrompts } = runOptions({
        projectDir,
        sessionId,
        state: {
          ...integrationReviewState(tasks, head, 0),
          plan: {
            summary: 'Re-check Rust after Apply.',
            decisions: [],
            criteria: [],
            validation: null,
            checks: origin === 'plan' ? [check] : [],
          },
        },
        review: (prompt) => {
          controller.abort();
          return {
            ...passingReviewVerdict(prompt),
            rejected: [{ findingId: 'P1', reason: 'No fix required.' }],
          };
        },
        onComplete: vi.fn(),
        signal: controller.signal,
      });

      try {
        const result = await runTasksAndReview(options);
        const pending = reviewPrompts[0]?.split('## Pending Inputs\n')[1]?.split('\n## ')[0];
        expect(reviewPrompts).toHaveLength(1);
        expect(pending).toContain('**P1** (check · defect)');
        expect(pending).toContain('src/lib.rs');
        expect(pending).toContain('1 failure\nFailures:\n- tests::adds');
        expect(pending).not.toContain('0 failures');
        expect(pending).not.toContain('Output tail:');
        expect(result.state.pendingTriage?.inputs[0]).toMatchObject({
          id: 'P1',
          file: 'src/lib.rs',
          failureKeys: ['tests::adds'],
          output: 'FAIL  tests::adds',
        });
      } finally {
        await options.wctx.isolation.dispose();
      }
    },
  );

  it('passes the review when the reviewer sets aside the only red Apply re-check', async () => {
    const { projectDir, sessionId, head } = setupProject();
    writeFileSync(
      join(projectDir, 'Cargo.toml'),
      '[package]\nname = "rust-check"\nversion = "0.1.0"\n',
    );
    const check: Check = { id: 'K-rust', kind: 'test', value: 'src/lib.rs' };
    const tasks = [
      makeTask({ id: 'T001', suggestedFiles: ['src/lib.rs'], status: 'done', checks: [check] }),
    ];
    vi.spyOn(commandRunner, 'runCommand').mockRejectedValue(
      processError.exitCode({
        command: 'cargo test',
        code: 1,
        stderr: '',
        output: 'test tests::adds ... FAILED',
      }),
    );
    const { options, reviewPrompts } = runOptions({
      projectDir,
      sessionId,
      state: integrationReviewState(tasks, head, 0),
      review: (prompt) => ({
        ...passingReviewVerdict(prompt),
        rejected: [{ findingId: 'P1', reason: 'The test is flaky under load.' }],
      }),
      onComplete: vi.fn(),
    });

    try {
      const result = await runTasksAndReview(options);

      expect(reviewPrompts).toHaveLength(1);
      expect(result.state.pendingRecovery).toBeUndefined();
      expect(result.state.reviewStatus).toBe('passed');
      expect(result.completed).toBe(true);
    } finally {
      await options.wctx.isolation.dispose();
    }
  });

  it('hands each red Apply re-check to the reviewer once', async () => {
    const { projectDir, sessionId, head } = setupProject();
    writeFileSync(
      join(projectDir, 'Cargo.toml'),
      '[package]\nname = "rust-check"\nversion = "0.1.0"\n',
    );
    const check: Check = { id: 'K-rust', kind: 'test', value: 'src/lib.rs' };
    const tasks = [
      makeTask({ id: 'T001', suggestedFiles: ['src/lib.rs'], status: 'done', checks: [check] }),
    ];
    vi.spyOn(commandRunner, 'runCommand').mockRejectedValue(
      processError.exitCode({
        command: 'cargo test',
        code: 1,
        stderr: '',
        output: 'test tests::adds ... FAILED',
      }),
    );
    const controller = new AbortController();
    const { options, reviewPrompts } = runOptions({
      projectDir,
      sessionId,
      state: integrationReviewState(tasks, head, 0),
      review: (prompt) => {
        controller.abort();
        return passingReviewVerdict(prompt);
      },
      onComplete: vi.fn(),
      signal: controller.signal,
    });

    try {
      const result = await runTasksAndReview(options);
      const pending = reviewPrompts[0]?.split('## Pending Inputs\n')[1]?.split('\n## ')[0] ?? '';

      expect(
        result.state.pendingTriage?.inputs.filter((input) => input.checkIds?.includes('K-rust')),
      ).toHaveLength(1);
      expect(pending.match(/\(check · defect\)/g)).toHaveLength(1);
    } finally {
      await options.wctx.isolation.dispose();
    }
  });

  it('halts every unrunnable Apply check before review, even with a failing check', async () => {
    const { projectDir, sessionId, head } = setupProject();
    writeFileSync(join(projectDir, 'Makefile'), 'lint:\n\t@exit 1\n');
    const tasks = [
      makeTask({
        id: 'T001',
        suggestedFiles: ['src/alpha.ts'],
        status: 'done',
        checks: [
          { id: 'K-task-refused', kind: 'cmd', value: 'npm run deploy' },
          { id: 'K-failure', kind: 'cmd', value: 'make lint' },
        ],
      }),
    ];
    const state = {
      ...integrationReviewState(tasks, head, 0),
      plan: {
        summary: 'Re-check Apply',
        decisions: [],
        criteria: [],
        validation: null,
        checks: [
          { id: 'K-plan-refused', kind: 'cmd' as const, value: 'npx some-package' },
          { id: 'K-render', kind: 'render' as const, value: 'overlay-picker' },
        ],
      },
    };
    const { options, triagePrompts, reviewPrompts, implementer, events } = runOptions({
      projectDir,
      sessionId,
      state,
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
    });
    try {
      const result = await runTasksAndReview(options);

      expect(result.state.pendingRecovery?.reason).toBe('required-checks-unrunnable');
      for (const id of ['K-task-refused', 'K-plan-refused', 'K-render']) {
        expect(result.state.pendingRecovery?.message).toMatch(new RegExp(`${id}: \\S`));
      }
      expect(triagePrompts).toEqual([]);
      expect(reviewPrompts).toEqual([]);
      expect(implementer.implement).not.toHaveBeenCalled();
      expect(result.state.tasks).toHaveLength(1);
      expect(result.state.fixCycles?.used).toBe(0);
      expect(
        events.find(
          (event) => event.type === 'error' && event.code === 'required_checks_unrunnable',
        ),
      ).toBeDefined();
      expect(result.completed).toBe(false);
    } finally {
      await options.wctx.isolation.dispose();
    }
  });

  it('a review the user steers after Apply reads the re-run checks the merge already had', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const ref = { projectDir, sessionId };
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const base = integrationReviewState(tasks, head, 0);
    const state: WorkflowState = {
      ...base,
      applyReview: {
        merged: base.applyReview?.merged ?? [],
        failures: ['T001 check K1 did not pass'],
        notRun: ['T001 check K2 refused: runs a package script or binary'],
      },
      review: {
        scope: 'final',
        cycle: 0,
        at: '2026-10-28T10:00:00.000Z',
        outcome: 'fail',
        verification: [],
        verdict: {
          tasks: [{ id: taskId('T001'), plan: 'partial', note: '' }],
          criteria: [],
          findings: [
            {
              id: 'F1',
              kind: 'defect',
              severity: 'blocking',
              taskId: 'T001',
              file: 'src/alpha.ts',
              line: null,
              text: 'src/alpha.ts lost the merged line',
              acceptance: null,
              checkIds: null,
              criterionId: null,
            },
          ],
        },
      },
      pendingTriage: {
        inputs: [
          { id: 'I1', kind: 'defect', source: 'user', text: 'Look at the merge again', file: null },
        ],
      },
    };
    saveState(ref, state);
    const { options, reviewPrompts } = runOptions({
      ...ref,
      state,
      review: (prompt) => ({
        ...passingReviewVerdict(prompt),
        rejected: [{ findingId: 'I1', reason: 'The merge kept the line' }],
      }),
      onComplete: vi.fn(),
    });

    try {
      await runTasksAndReview(options);

      expect(reviewPrompts).toHaveLength(1);
      expect(reviewPrompts[0]).toContain(
        '## Checks re-run at Apply\n- T001 check K1 did not pass\n- T001 check K2 refused: runs a package script or binary',
      );
      expect(reviewPrompts[0]).not.toContain('All re-run checks passed.');
    } finally {
      await options.wctx.isolation.dispose();
    }
  });

  it('non-overlapping edit merges and the whole run diff is re-reviewed', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const { reviewPrompts, options } = runOptions({
      projectDir,
      sessionId,
      state: integrationReviewState(tasks, head, 1),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
    });

    try {
      const result = await runTasksAndReview(options);

      expect(reviewPrompts).toHaveLength(1);
      expect(reviewPrompts[0]).toContain('## Merged at Apply');
      expect(reviewPrompts[0]).toContain('src/alpha.ts');
      expect(reviewPrompts[0]).toContain(MERGED_HUNK);
      expect(result.state.reviewStatus).toBe('passed');
      expect(result.state.applyReview).toBeUndefined();
      expect(result.state.reviewedCandidate).toBeDefined();
      expect(
        deriveRunStatus({ reviewNone: false, state: result.state, liveness: 'not-alive' }),
      ).toEqual({
        kind: 'ready-to-apply',
        override: false,
      });
    } finally {
      await options.wctx.isolation.dispose();
    }
  });

  it('a file Apply handed over with conflict markers binds to the resolution the next review judges', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const checkout = `file:${'c'.repeat(64)}:644`;
    const { reviewPrompts, options } = runOptions({
      projectDir,
      sessionId,
      state: {
        ...integrationReviewState(tasks, head, 0),
        applyIntegrated: [{ path: 'src/alpha.ts', checkout, workspace: null }],
        pendingTriage: {
          inputs: [
            {
              id: 'A1',
              kind: 'defect',
              source: 'apply',
              text: 'Apply merge conflict in src/alpha.ts: resolve the conflict markers',
              file: 'src/alpha.ts',
            },
          ],
        },
      },
      review: (prompt) => passingReviewVerdict(prompt),
      triage: () => ({
        fixTasks: [
          {
            ...makeTaskSpec({
              id: 'T002',
              suggestedFiles: ['src/alpha.ts'],
              criteria: [],
              checks: [],
            }),
            findingIds: ['A1'],
          },
        ],
        rejected: [],
        ask: null,
      }),
      onComplete: vi.fn(),
    });

    try {
      const result = await runTasksAndReview(options);

      expect(reviewPrompts).toHaveLength(2);
      expect(result.state.reviewStatus).toBe('passed');
      const resolved = result.state.reviewedCandidate?.['src/alpha.ts'];
      expect(resolved).toBeDefined();
      expect(result.state.applyIntegrated).toEqual([
        { path: 'src/alpha.ts', checkout, workspace: resolved },
      ]);
    } finally {
      await options.wctx.isolation.dispose();
    }
  });

  it('a changed candidate hands fresh Apply failures to the reviewer', async () => {
    const { projectDir, sessionId, head } = setupProject();
    writeFileSync(
      join(projectDir, 'Makefile'),
      'test:\n\t@echo " FAIL  src/alpha.test.ts > adds"; echo "AssertionError: expected 1 to be 2"; echo " FAIL  src/beta.test.ts > subtracts"; echo "AssertionError: expected 3 to be 4"; exit 1\nlint:\n\t@exit 1\n',
    );
    const tasks = [
      makeTask({
        id: 'T001',
        suggestedFiles: ['src/alpha.ts'],
        status: 'done',
        checks: [{ id: 'C1', kind: 'cmd', value: 'make test' }],
        checkResults: [{ id: 'C1', status: 'pass' }],
      }),
    ];
    writeEvidenceLedger(
      { projectDir, sessionId },
      ledgerFor(tasks, { T001: ['src/alpha.ts', 'src/alpha.test.ts'] }),
    );
    const controller = new AbortController();
    const implementer = makeImplementer({
      implement: vi.fn().mockImplementation(async (call: ImplementerOptions) => {
        const file = call.task.suggestedFiles[0];
        mkdirSync(join(call.projectDir, dirname(file)), { recursive: true });
        writeFileSync(join(call.projectDir, file), 'export const value = 1;\n');
        controller.abort();
        return { success: true, output: 'code' };
      }),
    });
    const { reviewPrompts, triagePrompts, options } = runOptions({
      projectDir,
      sessionId,
      state: {
        ...integrationReviewState(tasks, head, 2),
        plan: {
          summary: 'Re-check the merged candidate.',
          decisions: [],
          criteria: [],
          checks: [{ id: 'P1', kind: 'cmd', value: 'make lint' }],
          validation: null,
        },
      },
      review: (prompt) => passingReviewVerdict(prompt),
      triage: () => ({
        fixTasks: [
          {
            ...makeTaskSpec({
              id: 'T002',
              suggestedFiles: ['src/alpha.ts'],
              criteria: [],
              checks: [],
            }),
            findingIds: ['P1', 'P2', 'P3'],
          },
        ],
        rejected: [],
        ask: null,
      }),
      onComplete: vi.fn(),
      implementer,
      signal: controller.signal,
    });

    try {
      const result = await runTasksAndReview(options);

      const workspacePath = result.state.workspace?.path;
      expect(workspacePath).toBeDefined();
      // The re-check ran fresh: the recorded pass is overwritten by the merge's failure.
      expect(result.state.tasks[0]?.checkResults).toEqual([
        { id: 'C1', status: 'fail' },
        { id: 'P1', status: 'fail' },
      ]);
      expect(reviewPrompts).toHaveLength(1);
      expect(triagePrompts).toHaveLength(1);
      expect(triagePrompts[0]).toContain('C1');
      expect(triagePrompts[0]).toContain('src/alpha.ts');
      expect(triagePrompts[0]).toContain('Last changed by T001.');
      expect(triagePrompts[0]).toContain('No task changed it.');
      const pending = triagePrompts[0]?.split('## Pending Inputs\n')[1] ?? '';
      const alpha = pending.split('**P2**')[1]?.split('**P3**')[0];
      const beta = pending.split('**P3**')[1]?.split('\n## ')[0];
      expect(alpha).toContain('- src/alpha.test.ts::adds\n  AssertionError: expected 1 to be 2');
      expect(alpha).not.toContain('src/beta.test.ts');
      expect(alpha).not.toContain('expected 3 to be 4');
      expect(beta).toContain('- src/beta.test.ts::subtracts\n  AssertionError: expected 3 to be 4');
      expect(beta).not.toContain('src/alpha.test.ts');
      expect(beta).not.toContain('expected 1 to be 2');
      expect(result.completed).toBe(false);
    } finally {
      await options.wctx.isolation.dispose();
    }
  });
});

describe('runTasksAndReview required-checks halt retry', { timeout: 120_000 }, () => {
  it('a render command saved after the halt reaches the retried pre-review, whose render check runs before the review', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const state = {
      ...reviewedState(tasks, head, tasks.length),
      plan: {
        summary: 'Render the picker',
        decisions: [],
        criteria: [],
        validation: null,
        checks: [{ id: 'K-render', kind: 'render' as const, value: 'overlay-picker' }],
      },
    };
    const stale = makeNoValidationConfig({ workflow: {} });
    const halted = runOptions({
      projectDir,
      sessionId,
      state,
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
      config: stale,
    });
    let haltedState: WorkflowState;
    try {
      const first = await runTasksAndReview(halted.options);
      expect(first.state.pendingRecovery?.reason).toBe('required-checks-unrunnable');
      expect(halted.reviewPrompts).toEqual([]);
      haltedState = first.state;
    } finally {
      await halted.options.wctx.isolation.dispose();
    }

    writeConfig(
      projectDir,
      makeNoValidationConfig({ workflow: {}, validation: { render: 'true {id} {out}' } }),
    );
    const retried = await applyRecoveryAction({
      projectDir,
      sessionId,
      state: haltedState,
      action: 'retry-same-worker',
      bus: halted.options.wctx.bus,
      config: stale,
    });
    expect(retried.ok).toBe(true);
    if (!retried.ok) return;
    expect(retried.currentConfig?.validation.render).toBe('true {id} {out}');

    const resumed = runOptions({
      projectDir,
      sessionId,
      state: retried.state,
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
      config: retried.currentConfig ?? stale,
    });
    try {
      const second = await runTasksAndReview(resumed.options);
      expect(second.state.pendingRecovery).toBeUndefined();
      expect(resumed.reviewPrompts).toHaveLength(1);
      expect(second.completed).toBe(true);
      const renders = (readEvidenceLedger({ projectDir, sessionId })?.tasks ?? []).flatMap(
        (entry) => (entry.checks ?? []).filter((check) => check.id === 'K-render'),
      );
      // The halt's run left no exit code; the retried pre-review ran the command.
      expect(renders.map((check) => check.exitCode)).toEqual([undefined, 0]);
    } finally {
      await resumed.options.wctx.isolation.dispose();
    }
  });
});

describe('runTasksAndReview with REVIEW None', { timeout: 120_000 }, () => {
  function noneConfig(validation: { render?: string } = {}): Config {
    return makeNoValidationConfig({ reviewer: 'none', workflow: {}, validation });
  }

  function recheckState(head: string, checks: Check[], planChecks: Check[] = []): WorkflowState {
    const tasks = [
      makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done', checks }),
    ];
    return {
      ...integrationReviewState(tasks, head, 0),
      plan: { summary: 'Plan', decisions: [], criteria: [], validation: null, checks: planChecks },
    };
  }

  function failNodeCommands(): void {
    vi.spyOn(commandRunner, 'runCommand').mockImplementation(async (cmd, args) => {
      if (cmd !== 'node') return { stdout: 'ok', stderr: '', code: 0 };
      throw processError.exitCode({
        command: [cmd, ...args].join(' '),
        code: 1,
        stderr: ' FAIL  src/a.test.ts > a > new',
      });
    });
  }

  const NODE_CHECK: Check = { id: 'K1', kind: 'cmd', value: 'node --version' };

  it('None ends after the briefs', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'] })];
    const { events, implementer, reviewPrompts, options } = runOptions({
      projectDir,
      sessionId,
      state: reviewedState(tasks, head, 0),
      config: noneConfig(),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
    });

    const result = await runTasksAndReview(options);

    expect(result.completed).toBe(true);
    expect(implementer.implement).toHaveBeenCalledTimes(1);
    expect(reviewPrompts).toEqual([]);
    expect(result.state.reviewStatus).toBe('none');
    expect(result.state.phase).toBe('complete');
    expect(events.find((event) => event.type === 'workflow_complete')).toMatchObject({
      review: 'none',
    });
    expect(readEvidenceLedger({ projectDir, sessionId })?.finalReview?.status).toBe('skipped');
    expect(events.some((event) => event.type === 'all_tasks_done')).toBe(false);
  });

  it('None retries a red brief', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [
      makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], checks: BRIEF_CHECKS }),
    ];
    const write = (call: ImplementerOptions): void => {
      const file = call.task.suggestedFiles[0];
      mkdirSync(join(call.projectDir, dirname(file)), { recursive: true });
      writeFileSync(join(call.projectDir, file), `export const value = ${Date.now()};\n`);
    };
    const implementer = makeImplementer({
      implement: vi.fn().mockImplementation(async (call: ImplementerOptions) => {
        write(call);
        return { success: true, output: 'code' };
      }),
      retry: vi.fn().mockImplementation(async (call: RetryOptions) => {
        write(call);
        return { success: true, output: 'fixed' };
      }),
    });
    failCheckOnce('TS2322 in src/alpha.ts');
    const { reviewPrompts, options } = runOptions({
      projectDir,
      sessionId,
      state: reviewedState(tasks, head, 0),
      config: noneConfig(),
      review: (prompt) => passingReviewVerdict(prompt),
      consult: () => guidanceConsult(),
      onComplete: vi.fn(),
      implementer,
    });

    const result = await runTasksAndReview(options);

    expect(implementer.implement).toHaveBeenCalledTimes(1);
    expect(implementer.retry).toHaveBeenCalledTimes(1);
    expect(reviewPrompts).toEqual([]);
    expect(result.state.reviewStatus).toBe('none');
  });

  it('None recheck runs only the non-render brief checks', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const commands: string[] = [];
    vi.spyOn(commandRunner, 'runCommand').mockImplementation(async (cmd, args) => {
      commands.push([cmd, ...args].join(' '));
      return { stdout: 'ok', stderr: '', code: 0 };
    });
    const { options } = runOptions({
      projectDir,
      sessionId,
      state: recheckState(
        head,
        [NODE_CHECK, { id: 'K2', kind: 'render', value: 'overlay-picker' }],
        [{ id: 'K-plan', kind: 'cmd', value: 'node --version' }],
      ),
      config: noneConfig({ render: 'node render.mjs {id} {out}' }),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
    });
    options.wctx.isolation = makeWorktreeIsolation({ projectDir, sessionId });

    try {
      const result = await runTasksAndReview(options);

      expect(commands.filter((command) => command.startsWith('node '))).toEqual(['node --version']);
      expect(result.state.reviewStatus).toBe('none');
    } finally {
      await options.wctx.isolation.dispose();
    }
  });

  it('None recheck shows a red check on its row and ends ready to apply', async () => {
    const { projectDir, sessionId, head } = setupProject();
    failNodeCommands();
    const { events, reviewPrompts, options } = runOptions({
      projectDir,
      sessionId,
      state: recheckState(head, [NODE_CHECK]),
      config: noneConfig(),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
    });
    options.wctx.isolation = makeWorktreeIsolation({ projectDir, sessionId });

    try {
      const result = await runTasksAndReview(options);

      expect(events.filter((event) => event.type === 'full_suite')).toEqual([
        expect.objectContaining({
          status: 'done',
          passed: false,
          moment: 'plan',
          taskId: 'T001',
        }),
      ]);
      expect(result.state.reviewStatus).toBe('none');
      expect(result.state.applyReview).toBeUndefined();
      expect(events.find((event) => event.type === 'workflow_complete')).toMatchObject({
        review: 'none',
      });
      expect(reviewPrompts).toEqual([]);
      expect(result.state.fixCycles?.used).toBe(0);
      expect(events.some((event) => event.type === 'review_fix_started')).toBe(false);
      expect(
        deriveRunStatus({ reviewNone: false, state: result.state, liveness: 'not-alive' }),
      ).toMatchObject({
        kind: 'ready-to-apply',
        override: false,
      });
    } finally {
      await options.wctx.isolation.dispose();
    }
  });

  it('None recheck does not halt on a check that cannot run', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const { events, options } = runOptions({
      projectDir,
      sessionId,
      state: recheckState(head, [{ id: 'K1', kind: 'cmd', value: 'npm run deploy' }]),
      config: noneConfig(),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
    });
    options.wctx.isolation = makeWorktreeIsolation({ projectDir, sessionId });

    try {
      const result = await runTasksAndReview(options);

      expect(result.state.pendingRecovery).toBeUndefined();
      expect(events.filter((event) => event.type === 'full_suite')).toEqual([
        expect.objectContaining({ status: 'refused', taskId: 'T001' }),
      ]);
      expect(result.state.reviewStatus).toBe('none');
    } finally {
      await options.wctx.isolation.dispose();
    }
  });

  it('None stops when the signal aborts during the recheck', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const controller = new AbortController();
    vi.spyOn(commandRunner, 'runCommand').mockImplementation(async () => {
      controller.abort();
      return { stdout: 'ok', stderr: '', code: 0 };
    });
    const { events, options } = runOptions({
      projectDir,
      sessionId,
      state: recheckState(head, [NODE_CHECK]),
      config: noneConfig(),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: vi.fn(),
      signal: controller.signal,
    });
    options.wctx.isolation = makeWorktreeIsolation({ projectDir, sessionId });

    try {
      const result = await runTasksAndReview(options);

      expect(controller.signal.aborted).toBe(true);
      expect(result.completed).toBe(false);
      expect(result.state.phase).not.toBe('complete');
      expect(events.some((event) => event.type === 'workflow_complete')).toBe(false);
    } finally {
      await options.wctx.isolation.dispose();
    }
  });

  it("A seat's recheck publishes no new row", async () => {
    const { projectDir, sessionId, head } = setupProject();
    failNodeCommands();
    const controller = new AbortController();
    const { events, reviewPrompts, options } = runOptions({
      projectDir,
      sessionId,
      state: recheckState(head, [NODE_CHECK]),
      config: makeNoValidationConfig({
        reviewer: { kind: 'cli', tool: 'codex' },
        workflow: {},
      }),
      review: (prompt) => {
        controller.abort();
        return passingReviewVerdict(prompt);
      },
      onComplete: vi.fn(),
      signal: controller.signal,
    });
    options.wctx.isolation = makeWorktreeIsolation({ projectDir, sessionId });

    try {
      await runTasksAndReview(options);

      expect(reviewPrompts).toHaveLength(1);
      // The one row is the pre-review's: the recheck adds none.
      expect(
        events.filter(
          (event) => event.type === 'full_suite' && event.id === 'K1' && event.status === 'done',
        ),
      ).toHaveLength(1);
    } finally {
      await options.wctx.isolation.dispose();
    }
  });
});

describe('task execution review steering', () => {
  it.each([
    { phase: 'implementing', separateReviewer: false },
    { phase: 'implementing', separateReviewer: true },
    { phase: 'final-review', separateReviewer: false },
    { phase: 'final-review', separateReviewer: true },
  ] as const)(
    'forwards the run port to the $phase verdict with separateReviewer=$separateReviewer',
    async ({ phase, separateReviewer }) => {
      const ref = setupProject();
      const state = makeImplState([makeTask({ status: 'done' })], {
        phase,
        changedFilesBaseline: { head: null, fingerprints: {}, runStartChangedFiles: [] },
      });
      saveState(ref, state);
      writeEvidenceLedger(
        ref,
        createEvidenceLedger({
          sessionId: ref.sessionId,
          feature: state.feature,
          tasks: state.tasks,
        }),
      );
      const steering = createSteeringPort();
      const contexts: TypedCallContext[] = [];
      const typedCall = typedCallPlanAndReview(() => planFromTasks([]), passingReviewVerdict);
      const reviewer = makePlanner({
        typedCall: (ctx) => {
          contexts.push(ctx);
          return typedCall(ctx);
        },
      });
      const wctx = makeWctx({
        ...ref,
        steering,
        planner: separateReviewer ? makePlanner() : reviewer,
        reviewer,
        config: makeNoValidationConfig({
          ...(separateReviewer && { reviewer: { kind: 'cli', tool: 'claude-code' } }),
        }),
      });

      const result = await runTasksAndReview({
        wctx,
        state,
        planning: { disposition: 'ready-for-tasks', state, tasks: state.tasks },
        summaryBase: {
          ...ref,
          feature: state.feature,
          startTime: Date.now(),
          plannerTool: 'claude-code',
          implementerTool: 'ollama',
        },
        setTrackedState: vi.fn(),
        setCurrentTask: vi.fn(),
      });

      expect(result.completed).toBe(true);
      expect(contexts).toHaveLength(1);
      expect(contexts[0]?.callbacks.steering).toBe(steering);
      expect(wctx.implementer.implement).not.toHaveBeenCalled();
    },
  );
});

describe('runTasksAndReview resume after a stopped stuck-review planner round', {
  timeout: 120_000,
}, () => {
  it('runs the rewritten fix brief of the planner round a stop cut, then reviews again', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const controller = new AbortController();
    const first = runOptions({
      projectDir,
      sessionId,
      state: stuckReviewState(tasks, head, ['finding:F1']),
      review: (prompt) =>
        failedReviewVerdict(prompt, 'src/alpha.ts still crashes', { taskId: 'T001' }),
      consult: () => {
        controller.abort();
        throw new Error('The call was stopped.');
      },
      signal: controller.signal,
      onComplete: vi.fn(),
    });
    const stopped = await runTasksAndReview(first.options);
    expect(stopped.completed).toBe(false);
    const saved = loadState({ projectDir, sessionId });
    if (saved === null) throw new Error('expected a saved state');
    expect(saved.pendingTriage?.plannerConsult).toBe(true);
    expect(saved.pendingRecovery).toBeUndefined();
    expect(first.reviewPrompts).toHaveLength(1);

    const consultPrompts: string[] = [];
    const onComplete = vi.fn();
    const resumed = runOptions({
      projectDir,
      sessionId,
      state: saved,
      review: (prompt) => passingReviewVerdict(prompt),
      consult: (prompt) => {
        consultPrompts.push(prompt);
        return {
          answer: {
            diagnosis: 'The fix brief edits the wrong file',
            action: 'rewrite-task',
            task: makeTaskSpec({
              id: 'T001',
              title: 'Preserve the error in src/beta.ts',
              suggestedFiles: ['src/beta.ts'],
              checks: [],
              criteria: [],
            }),
          },
        };
      },
      onComplete,
    });
    const result = await runTasksAndReview(resumed.options);

    expect(consultPrompts).toHaveLength(1);
    expect(consultPrompts[0]).toContain('F1: src/alpha.ts still crashes');
    const built = vi
      .mocked(resumed.implementer.implement)
      .mock.calls.map((call) => call[0].task.title);
    expect(built).toEqual(['Preserve the error in src/beta.ts']);
    const rewritten = result.state.tasks.find(
      (task) => task.title === 'Preserve the error in src/beta.ts',
    );
    expect(rewritten).toMatchObject({ status: 'done', fix: { cycle: 3 } });
    expect(resumed.reviewPrompts).toHaveLength(1);
    expect(result.completed).toBe(true);
    expect(result.state.reviewStatus).toBe('passed');
    expect(onComplete).toHaveBeenCalledTimes(1);
  });
});

describe('buildAndReview step order', { timeout: 120_000 }, () => {
  const briefs = (state: WorkflowState) =>
    state.tasks.map((task) => `${task.id}:${task.status}`).join(',');

  // Each step writes its line when it runs, so one ordered log holds the build, the candidate, the
  // review and the fix briefs of the run, with the briefs of the state that the review judges.
  async function logSteps(log: string[], options: ReturnType<typeof runOptions>['options']) {
    const loop = await import('../task/loop.js');
    const park = await import('./boundary-park.js');
    const snapshots = await import('./snapshots.js');
    const states = await import('../apply/states.js');
    const scheduled = await import('../review/loop/scheduled.js');
    const recheck = await import('./integration-recheck.js');
    const handOff = await import('../apply/hand-off.js');
    const phase = await import('../review/phase.js');
    const follow = await import('../review/loop/follow.js');
    const record = await import('../review/record.js');
    const transitionOps = await import('../state-ops/transition.js');
    const { runTaskLoop } = loop;
    const { takeSeatChangeAtBoundary } = park;
    const { recordRunSnapshotForRun } = snapshots;
    const { captureReviewedCandidate } = states;
    const { followPendingReview } = scheduled;
    const { recheckMergedCandidate } = recheck;
    const { bindApplyHandOffs } = handOff;
    const { runFinalReviewPhase } = phase;
    const { followReviewAnswer } = follow;
    const { recordFinalReviewStatus } = record;
    const { transitionAndSave } = transitionOps;
    vi.spyOn(loop, 'runTaskLoop').mockImplementation(async (opts) => {
      log.push(`build ${briefs(opts.initialState)}`);
      return runTaskLoop(opts);
    });
    vi.spyOn(park, 'takeSeatChangeAtBoundary').mockImplementation(async (args) => {
      log.push('seat boundary');
      return takeSeatChangeAtBoundary(args);
    });
    vi.spyOn(snapshots, 'recordRunSnapshotForRun').mockImplementation(async (ctx) => {
      log.push('snapshot');
      await recordRunSnapshotForRun(ctx);
    });
    vi.spyOn(states, 'captureReviewedCandidate').mockImplementation(async (input) => {
      log.push('candidate');
      return captureReviewedCandidate(input);
    });
    vi.spyOn(scheduled, 'followPendingReview').mockImplementation(async (args) => {
      log.push('pending answer');
      return followPendingReview(args);
    });
    vi.spyOn(recheck, 'recheckMergedCandidate').mockImplementation(async (opts) => {
      log.push('recheck');
      return recheckMergedCandidate(opts);
    });
    vi.spyOn(handOff, 'bindApplyHandOffs').mockImplementation((ref, state, candidate) => {
      log.push('bind hand-offs');
      return bindApplyHandOffs(ref, state, candidate);
    });
    vi.spyOn(phase, 'runFinalReviewPhase').mockImplementation(async (opts) => {
      log.push(`review ${briefs(opts.state)}`);
      return runFinalReviewPhase(opts);
    });
    vi.spyOn(follow, 'followReviewAnswer').mockImplementation(async (args) => {
      const followed = await followReviewAnswer(args);
      log.push(`follow answer: ${followed.next}`);
      return followed;
    });
    vi.spyOn(record, 'recordFinalReviewStatus').mockImplementation((ref, status) => {
      log.push(`final review ${status}`);
      recordFinalReviewStatus(ref, status);
    });
    vi.spyOn(transitionOps, 'transitionAndSave').mockImplementation((ref, state, action, opts) => {
      if (action.type === 'REVIEW_DONE') log.push(`review done: ${action.reviewStatus}`);
      return transitionAndSave(ref, state, action, opts);
    });
    options.wctx.bus.subscribe((event) => {
      if (event.type === 'workflow_complete') log.push(`event:workflow_complete ${event.review}`);
    });
  }

  it('runs the briefs, the candidate, the review, the fix briefs and the next review in order', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const log: string[] = [];
    let reviews = 0;
    const { options } = runOptions({
      projectDir,
      sessionId,
      state: plannedState(tasks, head),
      review: (prompt) => {
        reviews += 1;
        return reviews === 1
          ? failedReviewVerdict(prompt, 'src/shared/widget.ts drops the error', {
              taskId: 'T001',
              file: 'src/shared/widget.ts',
            })
          : passingReviewVerdict(prompt);
      },
      triage: () => ({
        fixTasks: [
          {
            ...makeTaskSpec({
              id: 'T002',
              suggestedFiles: ['src/shared/widget.ts'],
              checks: [{ id: 'K2', kind: 'cmd', value: 'node --version' }],
            }),
            findingIds: ['F1'],
          },
        ],
        rejected: [],
        ask: null,
      }),
      onComplete: () => log.push('complete'),
    });
    await logSteps(log, options);

    const result = await runTasksAndReview(options);

    expect(log).toEqual([
      'build T001:done',
      'snapshot',
      'seat boundary',
      'candidate',
      'pending answer',
      'recheck',
      'bind hand-offs',
      'review T001:done',
      'follow answer: fix',
      'seat boundary',
      'build T001:done,T002:pending',
      'seat boundary',
      'candidate',
      'pending answer',
      'recheck',
      'bind hand-offs',
      'review T001:done,T002:done',
      'review done: passed',
      'event:workflow_complete passed',
      'complete',
    ]);
    expect(result).toMatchObject({ completed: true, state: { reviewStatus: 'passed' } });
  });

  it('a run with REVIEW None runs the briefs, then captures, rechecks and binds the candidate before it closes', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'] })];
    const log: string[] = [];
    const { options } = runOptions({
      projectDir,
      sessionId,
      state: reviewedState(tasks, head, 0),
      config: makeNoValidationConfig({ reviewer: 'none', workflow: {} }),
      review: (prompt) => passingReviewVerdict(prompt),
      onComplete: () => log.push('complete'),
    });
    await logSteps(log, options);

    const result = await runTasksAndReview(options);

    expect(log).toEqual([
      'build T001:pending',
      'snapshot',
      'candidate',
      'recheck',
      'bind hand-offs',
      'final review skipped',
      'review done: none',
      'event:workflow_complete none',
      'complete',
    ]);
    expect(result).toMatchObject({ completed: true, state: { reviewStatus: 'none' } });
  });

  it('a resumed planner round runs its fix brief before the next review of a new candidate', async () => {
    const { projectDir, sessionId, head } = setupProject();
    const tasks = [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })];
    const controller = new AbortController();
    const first = runOptions({
      projectDir,
      sessionId,
      state: stuckReviewState(tasks, head, ['finding:F1']),
      review: (prompt) =>
        failedReviewVerdict(prompt, 'src/alpha.ts still crashes', { taskId: 'T001' }),
      consult: () => {
        controller.abort();
        throw new Error('The call was stopped.');
      },
      signal: controller.signal,
      onComplete: vi.fn(),
    });
    await runTasksAndReview(first.options);
    const saved = loadState({ projectDir, sessionId });
    if (saved?.pendingTriage?.plannerConsult !== true) throw new Error('expected a planner round');
    const log: string[] = [];
    const { options } = runOptions({
      projectDir,
      sessionId,
      state: saved,
      review: (prompt) => passingReviewVerdict(prompt),
      consult: () => ({
        answer: {
          diagnosis: 'The fix brief edits the wrong file',
          action: 'rewrite-task',
          task: makeTaskSpec({
            id: 'T001',
            title: 'Preserve the error in src/beta.ts',
            suggestedFiles: ['src/beta.ts'],
            checks: [],
            criteria: [],
          }),
        },
      }),
      onComplete: () => log.push('complete'),
    });
    await logSteps(log, options);

    const result = await runTasksAndReview(options);

    expect(log).toEqual([
      'build T001:done',
      'snapshot',
      'seat boundary',
      'candidate',
      'pending answer',
      'follow answer: fix',
      'seat boundary',
      'build T001:done,T002:pending',
      'seat boundary',
      'candidate',
      'pending answer',
      'recheck',
      'bind hand-offs',
      'review T001:done,T002:done',
      'review done: passed',
      'event:workflow_complete passed',
      'complete',
    ]);
    expect(result).toMatchObject({ completed: true, state: { reviewStatus: 'passed' } });
  });
});
