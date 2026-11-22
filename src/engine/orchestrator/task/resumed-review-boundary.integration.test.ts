import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { makeNoValidationConfig } from '#testing/helpers/factories/config.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { setupGitSessionProject } from '#testing/helpers/git-session.js';
import {
  makeCallbacks,
  makeImplementer,
  makePlanner,
  TEST_SINKS,
} from '#testing/helpers/orchestrator-factories.js';
import { makeRunnerCallResult } from '#testing/helpers/factories/runner-call.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { failedReviewVerdict, passingReviewVerdict } from '#testing/helpers/typed-planner.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { loadState } from '../../../core/state/persistence.js';
import { plainUserMessage } from '../../../core/types/user-input.js';
import type { EngineEvent } from '../../events/types.js';
import {
  captureChangedFilesBaseline,
  serializeChangedFilesBaseline,
} from '../changed-files-baseline.js';
import { runWorkflow } from '../run/workflow.js';
import {
  requestBoundaryPause,
  requestSeatChangeAtBoundary,
} from '../../../features/workflow/run-requests/boundary.js';
import { clearAllHandlers } from '../../../features/workflow/run-requests/registry.js';
import { runTuiWorkflow } from '../../../features/workflow/run-loop/start.js';
import type { TuiWorkflowInput } from '../../../features/workflow/run-loop/types.js';
import { createProcessScope } from '../../../lib/process/registry.js';
import { configStore } from '../../../stores/project/config.js';
import { stopStore } from '../../../stores/workflow/stop.js';

const previousModel = 'qwen2.5-coder:7b';
const savedModel = 'qwen2.5-coder:14b';
const file = 'src/alpha.ts';
const dirs: string[] = [];

afterEach(() => {
  clearAllHandlers();
  resetAllStores();
  for (const dir of dirs.splice(0)) cleanupTempDir(dir);
});

async function startReview({
  entry = 'resumed',
  isolation = 'none',
  review = 'fail',
  saveBeforeReview = false,
  preparationFails = false,
  headless = false,
}: {
  entry?: 'fresh' | 'resumed';
  isolation?: 'none' | 'worktree';
  review?: 'pass' | 'fail';
  saveBeforeReview?: boolean;
  preparationFails?: boolean;
  headless?: boolean;
} = {}) {
  const ref = setupGitSessionProject({
    prefix: 'resumed-review-boundary',
    sessionId: 'task-review',
    files: entry === 'resumed' ? { [file]: 'export const value = 0;\n' } : {},
  });
  dirs.push(ref.projectDir);
  const task = makeTask({
    suggestedFiles: [file],
    criteria: ['C1'],
    status: entry === 'resumed' ? 'done' : 'pending',
  });
  const baseline = await captureChangedFilesBaseline(ref.projectDir);
  const initialState = makeImplState([task], {
    plan: {
      summary: 'Set the value',
      decisions: [],
      criteria: [{ id: 'C1', text: 'Exports the value', checkIds: [] }],
      checks: [],
      validation: null,
    },
    ...(entry === 'resumed' && {
      changedFilesBaseline: serializeChangedFilesBaseline(baseline),
      currentTaskIndex: 1,
      pendingScheduledReview: { afterTaskId: task.id },
    }),
  });
  saveState(ref, initialState);
  const config = makeNoValidationConfig({
    workflow: { review: 'task', isolation },
    implementer: { model: previousModel },
  });
  writeConfig(ref.projectDir, config);
  configStore.load(ref.projectDir);
  const saveSeat = () => {
    writeConfig(ref.projectDir, {
      ...config,
      implementer: { ...config.implementer, model: savedModel },
    });
    configStore.reloadIfChanged();
  };

  const reviewStarted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const controller = new AbortController();
  const events: EngineEvent[] = [];
  let firstReview = true;
  const reviewer = makePlanner({
    typedCall: ({ seat }) => ({
      seat,
      typedOutput: 'strict-native',
      canResume: false,
      invoke: async ({ prompt }) => {
        const first = firstReview;
        firstReview = false;
        if (first) {
          reviewStarted.resolve();
          await release.promise;
        }
        return makeRunnerCallResult({
          status: 'completed',
          text: JSON.stringify(
            first && review === 'fail'
              ? failedReviewVerdict(prompt, 'The value must be one', { taskId: task.id, file })
              : passingReviewVerdict(prompt),
          ),
        });
      },
    }),
  });
  const build = (model: string) =>
    makeImplementer({
      implement: vi.fn(async ({ projectDir, task: brief }) => {
        const target = join(projectDir, file);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, `export const value = ${brief.id === task.id ? 0 : 1};\n`);
        calls.push({ taskId: brief.id, model });
        return { success: true, output: 'Value written', usage: null };
      }),
    });
  const calls: Array<{ taskId: string; model: string }> = [];
  const previousBuild = build(previousModel);
  const savedBuild = build(savedModel);

  const prepared = makePreparedExecution({
    ...ref,
    feature: initialState.feature,
    config,
    resumeState: initialState,
  });
  let savedBefore = false;
  const engine: typeof runWorkflow = (opts) =>
    runWorkflow({
      ...opts,
      _planner: reviewer,
      _reviewer: reviewer,
      _implementer:
        opts.prepared.config.implementer.model === savedModel ? savedBuild : previousBuild,
      _eventSink: (event) => {
        events.push(event);
        if (saveBeforeReview && !savedBefore && event.type === 'workflow_resumed') {
          savedBefore = true;
          saveSeat();
          requestSeatChangeAtBoundary();
        }
      },
    });

  const prompts = vi.fn(async () => {
    throw new Error('Unexpected prompt in task review fixture');
  });
  const prepare = vi.fn<TuiWorkflowInput['prepareExecution']>(async (input) =>
    preparationFails
      ? { kind: 'failed', error: new Error('Saved BUILD is unavailable') }
      : {
          kind: 'prepared',
          execution: makePreparedExecution({
            ...ref,
            feature: initialState.feature,
            config: input.effectiveConfig,
            resumeState: input.resumeState,
          }),
        },
  );
  let reentry: Promise<void> | undefined;
  const tui = (entryController: AbortController, resumeCause?: 'seat-change') => {
    const closeUnexpectedPark = stopStore.subscribe(() => {
      if (!stopStore.get().parked?.resolve) return;
      entryController.abort();
      stopStore.resume(plainUserMessage(''));
    });
    return runTuiWorkflow({
      prepared,
      resumeCause,
      steer: undefined,
      selectedSkills: undefined,
      inputMode: {
        mode: 'normal',
        hint: '',
        questionEpoch: 0,
        setReviewMode: vi.fn(),
        setQuestionMode: prompts,
        resolve: vi.fn(),
        resetMode: vi.fn(),
      },
      continuation: {
        runId: 0,
        inlineResume: undefined,
        setInlineResume: vi.fn(),
        handleResume: vi.fn(),
      },
      runWorkflow: engine,
      prepareExecution: prepare,
      continueAtRest: (_record, _steer, cause) => {
        reentry = tui(new AbortController(), cause);
        return undefined;
      },
      abortedRef: { current: false },
      retentionNoticeHandled: { current: false },
      controller: entryController,
      scope: createProcessScope(),
      settleRun: async () => makeRunRecord({ ref }),
    }).finally(closeUnexpectedPark);
  };

  const run = async () => {
    if (headless) {
      const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      try {
        await engine({
          prepared,
          headless: true,
          sinks: TEST_SINKS,
          callbacks: makeCallbacks().callbacks,
        });
      } finally {
        stdout.mockRestore();
      }
      return;
    }
    await tui(controller);
    await reentry;
  };
  const settled = run();
  return {
    controller,
    ref,
    events,
    calls,
    settled,
    saveSeat,
    prepare,
    prompts,
    release: release.resolve,
    reviewStarted: Promise.race([
      reviewStarted.promise,
      settled.then(() => {
        throw new Error('The run ended before the task review started');
      }),
    ]),
    state: () => loadState(ref),
    parks: () =>
      events.filter((event) => event.type === 'turn_interrupted' && event.at === 'boundary'),
  };
}

type Run = Awaited<ReturnType<typeof startReview>>;

function fixId(run: Run) {
  const state = run.state();
  expect(state?.pendingScheduledReview).toBeUndefined();
  expect(state?.triage).toHaveLength(1);
  expect(state?.tasks).toHaveLength(2);
  const fix = state?.tasks[1];
  if (fix === undefined) throw new Error('The run saved no fix brief');
  expect(run.events.filter((event) => event.type === 'review_fix_started')).toEqual([
    expect.objectContaining({ taskIds: [fix.id] }),
  ]);
  return fix.id;
}

async function saveDuringReview(run: Run, action: () => void = run.saveSeat) {
  try {
    await run.reviewStarted;
    action();
  } finally {
    run.release();
    await run.settled;
  }
}

async function expectFixOnSavedSeat(run: Run) {
  await saveDuringReview(run);
  const id = fixId(run);
  expect(run.calls.filter((call) => call.taskId === id)).toEqual([
    { taskId: id, model: savedModel },
  ]);
  expect(run.parks()).toEqual([
    expect.objectContaining({
      cause: 'seat-change',
      step: { kind: 'brief', taskId: id, attempt: 0 },
    }),
  ]);
  const ordered = run.events.flatMap((event) => {
    if (event.type === 'review_started' || event.type === 'review_completed') return [event.type];
    if (event.type === 'review_fix_started' || event.type === 'turn_interrupted')
      return [event.type];
    if (event.type === 'seat_switched' && event.seat === 'build') return [event.type];
    if (event.type === 'task_started' && event.taskId === id) return [event.type];
    return [];
  });
  expect(ordered.slice(0, 6)).toEqual([
    'review_started',
    'review_completed',
    'review_fix_started',
    'turn_interrupted',
    'seat_switched',
    'task_started',
  ]);
  expect(run.state()?.taskBreakdowns).toContainEqual(
    expect.objectContaining({ taskId: id, model: savedModel }),
  );
  expect(run.prompts).not.toHaveBeenCalled();
}

it('takes a seat saved during a resumed failed task review before its first fix brief', async () => {
  const run = await startReview({ isolation: 'worktree' });
  await expectFixOnSavedSeat(run);
  expect(run.state()?.workspace?.kind).toBe('worktree');
});

it('takes a seat saved during a fresh failed task review before its first fix brief in the checkout', async () => {
  const run = await startReview({ entry: 'fresh' });
  await expectFixOnSavedSeat(run);
  expect(run.state()?.workspace?.kind).toBe('checkout');
});

it.each([
  { entry: 'fresh', headless: false },
  { entry: 'resumed', headless: true },
] as const)(
  'runs the $entry fix on the previous seat when no seat is saved (headless=$headless)',
  async (options) => {
    const run = await startReview(options);
    await saveDuringReview(run, () => {});
    const id = fixId(run);
    expect(run.parks()).toEqual([]);
    expect(run.calls.filter((call) => call.taskId === id)).toEqual([
      { taskId: id, model: previousModel },
    ]);
  },
);

it('takes a seat saved before the due review with one park', async () => {
  const run = await startReview({ saveBeforeReview: true });
  await saveDuringReview(run, () => {});
  const id = fixId(run);
  expect(run.calls).toEqual([{ taskId: id, model: savedModel }]);
  expect(run.parks()).toEqual([expect.objectContaining({ cause: 'seat-change' })]);
  expect(
    run.events.findIndex((event) => event.type === 'turn_interrupted' && event.at === 'boundary'),
  ).toBeLessThan(run.events.findIndex((event) => event.type === 'review_started'));
});

it.each(['fresh', 'resumed'] as const)(
  'keeps the %s run parked when the operator pauses and saves a seat during review',
  async (entry) => {
    const run = await startReview({ entry });
    await saveDuringReview(run, () => {
      requestBoundaryPause();
      run.saveSeat();
    });
    const id = fixId(run);
    expect(run.parks()).toEqual([
      expect.objectContaining({ step: { kind: 'brief', taskId: id, attempt: 0 } }),
    ]);
    expect(run.parks()[0]).not.toHaveProperty('cause');
    expect(run.state()?.interruptedStep?.step).toEqual({ kind: 'brief', taskId: id, attempt: 0 });
    expect(run.calls.filter((call) => call.taskId === id)).toEqual([]);
    expect(run.prepare).not.toHaveBeenCalled();
  },
);

it('leaves a stopped review due without parking for a saved seat', async () => {
  const run = await startReview();
  await saveDuringReview(run, () => {
    run.saveSeat();
    run.controller.abort();
  });
  expect(run.state()?.pendingScheduledReview).toEqual({ afterTaskId: 'T001' });
  expect(run.state()?.tasks).toHaveLength(1);
  expect(run.parks()).toEqual([]);
  expect(run.calls).toEqual([]);
});

it('takes the saved seat before final review when there is no next brief', async () => {
  const run = await startReview({ review: 'pass' });
  await saveDuringReview(run);
  expect(run.calls).toEqual([]);
  expect(run.parks()).toEqual([
    expect.objectContaining({ cause: 'seat-change', step: { kind: 'review', cycle: 0 } }),
  ]);
  const boundary = run.events.findIndex(
    (event) => event.type === 'turn_interrupted' && event.at === 'boundary',
  );
  expect(boundary).toBeLessThan(
    run.events.findIndex((event) => event.type === 'review_started' && event.scope === 'final'),
  );
  expect(run.state()?.reviewStatus).toBe('passed');
});

it('keeps the first fix pending if re-preparing the saved seat fails', async () => {
  const run = await startReview({ preparationFails: true });
  await saveDuringReview(run);
  expect(run.calls).toEqual([]);
  const id = fixId(run);
  expect(run.prepare).toHaveBeenCalledTimes(1);
  expect(run.parks()).toHaveLength(1);
  expect(run.state()?.tasks[1]).toMatchObject({ id, status: 'pending' });
});
