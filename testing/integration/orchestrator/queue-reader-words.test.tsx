import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_LOG_FILE, STATE_FILE, sessionDir } from '../../../src/core/paths.js';
import type { Config } from '../../../src/core/schemas/config.js';
import type { Task } from '../../../src/core/schemas/task.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { plainUserMessage } from '../../../src/core/types/user-input.js';
import { createEventBus } from '../../../src/engine/events/bus.js';
import type { EngineEvent, EventBus } from '../../../src/engine/events/types.js';
import { runnerCallOutcome } from '../../../src/engine/implementers/pipeline/call-result.js';
import type { ImplementerOptions } from '../../../src/engine/implementers/types.js';
import { applyRecoveryAction } from '../../../src/engine/orchestrator/recovery/actions/apply.js';
import { rejectCheckoutRun } from '../../../src/engine/orchestrator/run/close.js';
import { runWorkflow } from '../../../src/engine/orchestrator/run/workflow.js';
import type { QueueHandler } from '../../../src/engine/orchestrator/types.js';
import type { Planner } from '../../../src/engine/planners/types.js';
import { WorkflowFooter } from '../../../src/features/workflow/components/chrome.js';
import { queueRowBlock } from '../../../src/features/workflow/conversation-rows/event-rows/queue.js';
import { routerStore } from '../../../src/stores/navigation/router.js';
import { configStore } from '../../../src/stores/project/config.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { addEvent } from '../../../src/stores/workflow/actions/event.js';
import { hydrateFromState } from '../../../src/stores/workflow/actions/hydrate.js';
import { loadEvents } from '../../../src/stores/workflow/actions/load.js';
import { markInterruptResumed } from '../../../src/stores/workflow/actions/resume.js';
import { runViewStore } from '../../../src/stores/workflow/run-view.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { rowText } from '#testing/helpers/event-rows.js';
import { makeNoValidationConfig } from '#testing/helpers/factories/config.js';
import { makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import { makeRunnerCallResult } from '#testing/helpers/factories/runner-call.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { forceUnicodeGlyphs } from '#testing/helpers/glyphs.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import {
  makeCallbacks,
  makeImplementer,
  makePlanner,
  TEST_SINKS,
} from '#testing/helpers/orchestrator-factories.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import {
  passingReviewVerdict,
  planFromTasks,
  typedCallPlanAndReview,
} from '#testing/helpers/typed-planner.js';

/**
 * The step the run waits on: each named point counts its visits, and the scenario's `hold` (the
 * point and its visit) waits there until the test has read both surfaces.
 */
const control = vi.hoisted(() => {
  const visits = new Map<string, number>();
  const self = {
    hold: '',
    reached: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
    reset(hold: string) {
      visits.clear();
      self.hold = hold;
      self.reached = Promise.withResolvers<void>();
      self.release = Promise.withResolvers<void>();
    },
    async at(point: string) {
      const visit = (visits.get(point) ?? 0) + 1;
      visits.set(point, visit);
      if (`${point}:${visit}` !== self.hold) return;
      self.reached.resolve();
      await self.release.promise;
    },
  };
  return self;
});

vi.mock('../../../src/engine/hooks/run-pre.js', () => ({
  runPreHooks: async (_hooks: unknown, event: string, payload: { taskId?: string }) => {
    if (event === 'pre_task') await control.at(`pre_task:${payload.taskId}`);
    return { allow: true, warnings: [] };
  },
}));

vi.mock('../../../src/engine/orchestrator/task/gates/dependency.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../../src/engine/orchestrator/task/gates/dependency.js')
    >();
  return {
    ...actual,
    checkDependencyGate: async (opts: Parameters<typeof actual.checkDependencyGate>[0]) => {
      await control.at(`dependency:${opts.task.id}`);
      return actual.checkDependencyGate(opts);
    },
  };
});

vi.mock('../../../src/engine/orchestrator/isolation/entry-snapshot.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../../src/engine/orchestrator/isolation/entry-snapshot.js')
    >();
  return {
    ...actual,
    captureWorkspaceSnapshot: async (
      ...args: Parameters<typeof actual.captureWorkspaceSnapshot>
    ) => {
      // Only the task-start capture reports the embedded repositories it ignores.
      if (args[2] !== undefined) await control.at('task-start-snapshot');
      return actual.captureWorkspaceSnapshot(...args);
    },
  };
});

vi.mock('../../../src/engine/orchestrator/review/checks/gate.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/engine/orchestrator/review/checks/gate.js')>();
  return {
    ...actual,
    runPreReview: async (args: Parameters<typeof actual.runPreReview>[0]) => {
      await control.at('pre-review');
      return actual.runPreReview(args);
    },
  };
});

const VIEWPORT = { cols: 120, rows: 40 };
const WORDS = 'keep it short';
const GREET_TEST = 'src/greet.test.mjs';
const CHECK = { id: 'T001-K1', kind: 'test', value: GREET_TEST } as const;
const GREET_TEST_SOURCE =
  "import { strict as assert } from 'node:assert';\nimport { greet } from './greet.mjs';\nassert.equal(greet, 'hello');\n";
/** A spent provider balance, as OpenCode reports it: the BUILD seat is down. */
const BALANCE =
  'provider.quota: Insufficient Balance (request_id: 021cfcdf-894e-4f9c-8e1b-85ac99f6a0fe)';
const BALANCE_OUTCOME = runnerCallOutcome(
  makeRunnerCallResult({
    status: 'failed',
    text: '',
    error: { code: 'opencode-error', message: BALANCE },
    backendKind: 'cli',
  }),
).state;

type Setup =
  | 'plain'
  | 'task-review'
  | 'rewrite'
  | 'split'
  | 'try-again'
  | 'skip'
  | 'seat-down'
  | 'resume'
  | 'killed'
  | 'continue'
  | 'too-large'
  | 'reject'
  | 'restored-park';

/** The setups whose T001 fails its check on its first call, so a consult answers it. */
const CONSULTED: readonly Setup[] = ['rewrite', 'split', 'try-again', 'skip'];

/** The halt the first run of a setup ends on, and the answer the user gives it. */
const HALTS: Partial<
  Record<Setup, { reason: string; action: Parameters<typeof applyRecoveryAction>[0]['action'] }>
> = {
  'try-again': { reason: 'planner-call-failed', action: 'retry-same-worker' },
  skip: { reason: 'planner-call-failed', action: 'skip-current-task' },
  'seat-down': { reason: 'runner-usage-limit', action: 'retry-same-worker' },
  'too-large': { reason: 'review-input-too-large', action: 'accept-as-is' },
};

type Row = Readonly<{
  state: string;
  setup: Setup;
  hold: string;
  reader: string;
  timing: string;
}>;

const STARTS = 'read when its call starts';
const ENDS = 'read when its call ends';
const VERDICT = 'read at its verdict call';

const ROWS: readonly Row[] = [
  {
    state: 'before the first call of a brief',
    setup: 'plain',
    hold: 'dependency:T001:1',
    reader: 'BUILD on T001',
    timing: STARTS,
  },
  {
    state: 'a pre_task hook holds a fresh brief',
    setup: 'plain',
    hold: 'pre_task:T002:1',
    reader: 'BUILD on T002',
    timing: STARTS,
  },
  {
    state: 'a pre_task hook holds a rewritten brief',
    setup: 'rewrite',
    hold: 'pre_task:T001:2',
    reader: 'BUILD on T001',
    timing: STARTS,
  },
  {
    state: 'the retry ladder consults PLAN between two calls of the dispatched brief',
    setup: 'rewrite',
    hold: 'consult:1',
    reader: 'BUILD on T001',
    timing: ENDS,
  },
  {
    state: 'the task-start snapshot of the next brief',
    setup: 'plain',
    hold: 'task-start-snapshot:2',
    reader: 'BUILD on T002',
    timing: STARTS,
  },
  {
    state: 'Try again runs a dispatched brief again and a pre_task hook holds it',
    setup: 'try-again',
    hold: 'pre_task:T001:1',
    reader: 'BUILD on T001',
    timing: STARTS,
  },
  {
    state: 'a resume runs a dispatched brief again and a pre_task hook holds it',
    setup: 'resume',
    hold: 'pre_task:T001:1',
    reader: 'BUILD on T001',
    timing: STARTS,
  },
  {
    state: 'a resume checks the dependencies of the dispatched brief it runs again',
    setup: 'resume',
    hold: 'dependency:T001:1',
    reader: 'BUILD on T001',
    timing: STARTS,
  },
  {
    state: 'a resume puts back the park that a later pass cleared and checks its dependencies',
    setup: 'restored-park',
    hold: 'dependency:T001:1',
    reader: 'BUILD on T001',
    timing: STARTS,
  },
  {
    state: 'Try again reset the brief and the run checks its dependencies',
    setup: 'try-again',
    hold: 'dependency:T001:1',
    reader: 'BUILD on T001',
    timing: STARTS,
  },
  {
    state: 'a resume after the process went away during a BUILD call resets the brief',
    setup: 'killed',
    hold: 'dependency:T001:1',
    reader: 'BUILD on T001',
    timing: STARTS,
  },
  {
    state: 'Try again after a Seat down halt checks the dependencies of the parked brief',
    setup: 'seat-down',
    hold: 'dependency:T001:1',
    reader: 'BUILD on T001',
    timing: STARTS,
  },
  {
    state: 'a pre_task hook holds the first brief of a split',
    setup: 'split',
    hold: 'pre_task:T003:1',
    reader: 'BUILD on T003',
    timing: STARTS,
  },
  {
    state: 'a reject reopened the passed brief and the continued run checks its dependencies',
    setup: 'reject',
    hold: 'dependency:T001:1',
    reader: 'BUILD on T001',
    timing: STARTS,
  },
  {
    state: 'the brief passed, and the next brief waits on its dependencies',
    setup: 'plain',
    hold: 'dependency:T002:1',
    reader: 'BUILD on T002',
    timing: STARTS,
  },
  {
    state: 'Skip moved the run on, and the next brief waits on its dependencies',
    setup: 'skip',
    hold: 'dependency:T002:1',
    reader: 'BUILD on T002',
    timing: STARTS,
  },
  {
    state: 'a task review is due and its checks run before its call',
    setup: 'task-review',
    hold: 'pre-review:1',
    reader: 'REVIEW',
    timing: VERDICT,
  },
  {
    state: 'a pre_task hook holds the next brief after a passing task review',
    setup: 'task-review',
    hold: 'pre_task:T002:1',
    reader: 'BUILD on T002',
    timing: STARTS,
  },
  {
    state:
      'the next brief waits on its dependencies after a too-large task review is accepted as is',
    setup: 'too-large',
    hold: 'dependency:T002:1',
    reader: 'BUILD on T002',
    timing: STARTS,
  },
  {
    state: 'a BUILD call is open',
    setup: 'plain',
    hold: 'implement:T001:1',
    reader: 'BUILD on T001',
    timing: ENDS,
  },
  {
    state: 'the BUILD call that Try again runs again is open',
    setup: 'try-again',
    hold: 'implement:T001:1',
    reader: 'BUILD on T001',
    timing: ENDS,
  },
  {
    state: 'the BUILD call that a resume runs again is open',
    setup: 'resume',
    hold: 'implement:T001:1',
    reader: 'BUILD on T001',
    timing: ENDS,
  },
  {
    state: 'the BUILD call that continues in place after a stop is open',
    setup: 'continue',
    hold: 'implement:T001:2',
    reader: 'BUILD on T001',
    timing: ENDS,
  },
  {
    state: 'a REVIEW verdict call is open',
    setup: 'task-review',
    hold: 'verdict:1',
    reader: 'REVIEW',
    timing: VERDICT,
  },
];

const dirs: string[] = [];

beforeEach(() => {
  forceUnicodeGlyphs();
  resetAllStores();
  terminalSizeStore.__testReset({ cols: VIEWPORT.cols, rows: VIEWPORT.rows, isSmall: false });
});

afterEach(() => {
  vi.restoreAllMocks();
  resetAllStores();
  while (dirs.length > 0) cleanupTempDir(dirs.pop() as string);
});

function briefs(setup: Setup): Task[] {
  return [
    makeTask({
      id: 'T001',
      title: 'Add the greeting',
      suggestedFiles: ['src/greet.mjs', GREET_TEST],
      ...(CONSULTED.includes(setup) && { criteria: [], checks: [CHECK] }),
    }),
    makeTask({
      id: 'T002',
      title: 'Add the farewell',
      suggestedFiles: ['src/farewell.mjs'],
      // A skipped dependency would block the next brief.
      dependsOn: setup === 'skip' ? [] : ['T001'],
    }),
  ];
}

function configFor(setup: Setup): Config {
  return makeNoValidationConfig({
    validation: { testCommand: 'node --test' },
    workflow: {
      approve: 'none',
      isolation: 'none',
      ...((setup === 'task-review' || setup === 'too-large') && { review: 'task' as const }),
    },
    hooks: {
      pre_task: [{ command: 'node', args: ['--version'], timeout_ms: 10_000, on_failure: 'block' }],
    },
  });
}

/**
 * The plan, the reviews and the consults; a verdict call and a consult wait at their points first. With
 * `try-again` and `skip`, the first consult fails; with `split`, it splits the brief, else it
 * rewrites it; with `too-large`, the REVIEW tool refuses each verdict prompt as too large.
 */
function plannerFor(setup: Setup, tasks: readonly Task[]): Planner {
  let consults = 0;
  const answers = typedCallPlanAndReview(
    () => planFromTasks(tasks),
    (prompt) => passingReviewVerdict(prompt),
    () => {
      consults += 1;
      if ((setup === 'try-again' || setup === 'skip') && consults === 1) {
        throw new Error('Planner call failed');
      }
      if (setup === 'split' && consults === 1) {
        return {
          answer: {
            diagnosis: 'The brief does two things.',
            action: 'split-task',
            tasks: [
              makeTaskSpec({
                id: 'T003',
                title: 'Add the greeting module',
                criteria: ['C1'],
                checks: [CHECK],
                suggestedFiles: ['src/greet.mjs', GREET_TEST],
              }),
              makeTaskSpec({
                id: 'T004',
                title: 'Add the welcome module',
                criteria: ['C1'],
                checks: [],
                suggestedFiles: ['src/welcome.mjs'],
              }),
            ],
          },
        };
      }
      return {
        answer: {
          diagnosis: 'The brief asks for too little.',
          action: 'rewrite-task',
          task: makeTaskSpec({
            id: 'T001',
            title: 'Add the greeting, rewritten',
            criteria: ['C1'],
            checks: [CHECK],
            suggestedFiles: ['src/greet.mjs', GREET_TEST],
          }),
        },
      };
    },
  );
  return makePlanner({
    typedCall: vi.fn((ctx: Parameters<Planner['typedCall']>[0]) => {
      const call = answers(ctx);
      return {
        ...call,
        invoke: async (input: Parameters<typeof call.invoke>[0]) => {
          if (input.prompt.includes('# Consult')) await control.at('consult');
          if (!input.prompt.includes('Implementation Review')) return call.invoke(input);
          await control.at('verdict');
          return setup === 'too-large'
            ? makeRunnerCallResult({
                status: 'failed',
                text: '',
                error: { code: 'input-too-large', message: 'Input exceeds the maximum length.' },
              })
            : call.invoke(input);
        },
      };
    }),
  });
}

/**
 * Writes the brief's files: in a consulted setup, T001's first greeting fails its test, and with
 * `seat-down` the first call fails on a spent balance instead. `firstCall` runs at the end of the
 * first call that writes.
 */
function implementerFor(setup: Setup, firstCall: () => void) {
  const calls = new Map<string, number>();
  let written = false;
  return makeImplementer({
    implement: vi.fn(async (opts: ImplementerOptions) => {
      await control.at(`implement:${opts.task.id}`);
      const call = (calls.get(opts.task.id) ?? 0) + 1;
      calls.set(opts.task.id, call);
      if (setup === 'seat-down' && call === 1) {
        return {
          success: false,
          output: '',
          error: BALANCE,
          ...(BALANCE_OUTCOME !== 'success' && { outcome: BALANCE_OUTCOME }),
        };
      }
      mkdirSync(join(opts.projectDir, 'src'), { recursive: true });
      const fails = CONSULTED.includes(setup) && opts.task.id === 'T001' && call === 1;
      for (const file of opts.task.suggestedFiles) {
        writeFileSync(
          join(opts.projectDir, file),
          file === GREET_TEST
            ? GREET_TEST_SOURCE
            : `export const greet = ${JSON.stringify(fails ? 'not hello' : 'hello')};\n`,
        );
      }
      if (!written) {
        written = true;
        firstCall();
      }
      return { success: true, output: 'written', usage: { inputTokens: 10, outputTokens: 5 } };
    }),
  });
}

/** The composer as the run screen paints it now. */
async function composerLine(): Promise<string> {
  const ui = renderFeature(
    <WorkflowFooter
      handleInput={() => {}}
      onRuntimeCommand={() => {}}
      commands={[]}
      mode="normal"
      inputHint=""
      questionEpoch={0}
      disabled={false}
    />,
    VIEWPORT,
  );
  await flushEffects();
  const frame = stripAnsiStyles(ui.lastFrame() ?? '');
  ui.unmount();
  return frame.split('\n').find((line) => line.includes('Message ')) ?? frame;
}

/** The queued row of a message sent now, as the conversation paints it. */
async function queuedRow(submit: QueueHandler, events: readonly EngineEvent[]): Promise<string> {
  const result = await submit(plainUserMessage(WORDS), runViewStore.get().phase);
  expect(result.status).toBe('accepted');
  const queued = events.findLast((event) => event.type === 'message_queued');
  if (queued?.type !== 'message_queued') throw new Error('The queue published no message_queued');
  const block = queueRowBlock('queued', queued, VIEWPORT.cols);
  const first = block?.createRows(0, block.rowCount)[0];
  return first === undefined ? '' : rowText(first);
}

/** Waits until the run reaches the point `control` holds; a run that ends first fails the row. */
async function reach(hold: string, running: Promise<unknown>, events: readonly EngineEvent[]) {
  await Promise.race([
    control.reached.promise,
    running.then(() => {
      const seen = events.map((event) => event.type).join(' ');
      throw new Error(`The run ended before ${hold}: ${seen}`);
    }),
  ]);
}

function liveBus(events: EngineEvent[]): EventBus {
  const bus = createEventBus();
  bus.subscribe((event) => events.push(event));
  bus.subscribe(addEvent);
  return bus;
}

describe('who reads a message typed now', { timeout: 120_000 }, () => {
  it.each(ROWS)(
    'names $reader, $timing, in the row and the composer when $state',
    async ({ setup, hold, reader, timing }) => {
      const projectDir = createTempDir('queue-reader-words');
      dirs.push(projectDir);
      createTestGitRepo(projectDir);
      const ref = { projectDir, sessionId: 'sess-queue-reader' };
      const feature = 'a greeting and a farewell';
      const config = configFor(setup);
      const tasks = briefs(setup);
      const planner = plannerFor(setup, tasks);
      const dir = sessionDir(projectDir, ref.sessionId);
      const stop = new AbortController();
      // The files on disk during the first call, where the process goes away in `killed`.
      let inFlight: { state: string; log: string; events: number } | undefined;
      let abortCall: (() => void) | undefined;
      const implementer = implementerFor(setup, () => {
        if (setup === 'resume' || setup === 'restored-park') stop.abort();
        if (setup === 'continue') abortCall?.();
        if (setup === 'killed') {
          inFlight = {
            state: readFileSync(join(dir, STATE_FILE), 'utf8'),
            log: readFileSync(join(dir, SESSION_LOG_FILE), 'utf8'),
            events: events.length,
          };
          stop.abort();
        }
      });
      configStore.__testReset({ config, projectDir });
      routerStore.init({
        screen: 'workflow',
        run: makeRunRecord(),
        execution: {
          kind: 'local',
          prepared: makePreparedExecution({ ...ref, feature, config, gates: () => [] }),
        },
      });
      let submit: QueueHandler | undefined;
      const sinks = {
        ...TEST_SINKS,
        setAbortHandler: (handler: (() => void) | null) => {
          abortCall = handler ?? undefined;
        },
        setQueueHandler: (handler: QueueHandler | null) => {
          submit = handler ?? undefined;
        },
      };
      const events: EngineEvent[] = [];
      // A stop of a BUILD call that continues in place: the user continues with no words, and the
      // screen marks the interrupt resumed as it does when the answer is sent.
      const callbacks = makeCallbacks({
        onContinuationNeeded: async () => {
          markInterruptResumed();
          return plainUserMessage('');
        },
      }).callbacks;
      const run = (bus: EventBus, signal?: AbortSignal) => {
        const saved = loadState(ref) ?? undefined;
        return runWorkflow({
          prepared: makePreparedExecution({ ...ref, feature, config, resumeState: saved }),
          savedState: saved,
          callbacks,
          sinks,
          eventBus: bus,
          signal,
          _planner: planner,
          _implementer: implementer,
        });
      };

      const halt = HALTS[setup];
      if (halt !== undefined) {
        control.reset('');
        await run(liveBus(events));
        const halted = loadState(ref);
        if (halted === null) throw new Error('The halted run saved no state');
        expect(halted.pendingRecovery?.reason).toBe(halt.reason);
        const answered = await applyRecoveryAction({
          ...ref,
          state: halted,
          action: halt.action,
          bus: liveBus(events),
          config,
        });
        expect(answered.ok).toBe(true);
      }
      if (setup === 'reject') {
        // The user stops the run after T001 passed, while T002 waits on its dependencies, and
        // changes T001's greeting: the reject puts back the rest of what T001 wrote and opens it
        // again.
        control.reset('dependency:T002:1');
        const stopping = run(liveBus(events), stop.signal);
        await reach('dependency:T002:1', stopping, events);
        stop.abort();
        control.release.resolve();
        await stopping;
        const stopped = loadState(ref);
        if (stopped === null) throw new Error('The stopped run saved no state');
        writeFileSync(join(projectDir, 'src/greet.mjs'), 'later user edit\n');
        const { closure } = await rejectCheckoutRun({ ...ref, bus: liveBus(events) }, stopped);
        expect(closure).toBeNull();
        const reopened = loadState(ref);
        if (reopened === null) throw new Error('The reject saved no state');
        expect(reopened.tasks.map((task) => task.status)).toEqual(['pending', 'pending']);
        // The screen continues the run with the saved state laid over its stores.
        hydrateFromState(reopened, false);
      }
      if (setup === 'resume' || setup === 'killed' || setup === 'restored-park') {
        control.reset('');
        await run(liveBus(events), stop.signal);
        expect(loadState(ref)?.tasks[0]?.status).toBe('in_progress');
      }
      if (setup === 'restored-park') {
        // A later pass cleared the park, then a halt and a stop came before T001's next call: the
        // saved state has no park, and the log still holds the cut.
        const parked = loadState(ref);
        expect(parked?.interruptedStep?.cut).toBe('mid-step');
        const { interruptedStep: _cleared, ...unparked } = JSON.parse(
          readFileSync(join(dir, STATE_FILE), 'utf8'),
        );
        writeFileSync(join(dir, STATE_FILE), JSON.stringify(unparked));
        const saved = loadState(ref);
        if (saved === null) throw new Error('No saved state');
        hydrateFromState(saved, false);
      }
      if (inFlight !== undefined) {
        // The process went away during the call: the files stay as the call left them, and the
        // screen reopens the run from its log and its saved state.
        writeFileSync(join(dir, STATE_FILE), inFlight.state);
        writeFileSync(join(dir, SESSION_LOG_FILE), inFlight.log);
        const saved = loadState(ref);
        if (saved === null) throw new Error('No saved state');
        expect(saved.interruptedStep).toBeUndefined();
        loadEvents(events.slice(0, inFlight.events));
        hydrateFromState(saved, false);
      }

      control.reset(hold);
      const running = run(liveBus(events));
      await reach(hold, running, events);
      if (submit === undefined) throw new Error('The run installed no queue handler');

      const composer = await composerLine();
      const row = await queuedRow(submit, events);
      control.release.resolve();
      await running;

      if (setup === 'restored-park') {
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'info',
            message: 'T001 continues where the stop left it.',
          }),
        );
      }
      expect({ composer, row }).toEqual({
        composer: expect.stringContaining(`Message ${reader} · ${timing}…`),
        row: `Queued for ${reader} · ${timing}`,
      });
    },
  );
});
