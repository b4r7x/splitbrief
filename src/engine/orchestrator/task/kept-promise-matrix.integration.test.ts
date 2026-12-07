import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeNoValidationConfig } from '#testing/helpers/factories/config.js';
import { makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { makeRunnerCallResult } from '#testing/helpers/factories/runner-call.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { setupGitSessionProject } from '#testing/helpers/git-session.js';
import { makeCallbacks, makePlanner, TEST_SINKS } from '#testing/helpers/orchestrator-factories.js';
import { readStopMenuInput, resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { runTrackedWorkflow, settleTrackedWorkflows } from '#testing/helpers/tracked-workflow.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { planFromTasks, typedCallPlanAndConsult } from '#testing/helpers/typed-planner.js';
import { markHooksConfigTrusted } from '../../../core/hooks/trust.js';
import type { ConsultAnswer } from '../../../core/schemas/consult.js';
import type { HooksConfig } from '../../../core/schemas/hooks.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { readRunRecord } from '../../../core/sessions/run/record-io.js';
import { sessionDir } from '../../../core/paths.js';
import { loadState } from '../../../core/state/persistence.js';
import type { SessionRef } from '../../../core/types/session-ref.js';
import { stopMenuFooter, stopMenuRows } from '../../../features/workflow/stop/options.js';
import { addTuiEvent } from '../../../features/workflow/tui-sink.js';
import { processError } from '../../../lib/process/errors.js';
import * as hookProcess from '../../../lib/process/spawn/progress.js';
import * as commandRunner from '../../../lib/process/spawn/run-command.js';
import { atRestExecution, routerStore } from '../../../stores/navigation/router.js';
import { hydrateFromState } from '../../../stores/workflow/actions/hydrate.js';
import { stopStore } from '../../../stores/workflow/stop.js';
import { abortError } from '../../../utils/abort.js';
import { createChangeDetector } from '../../change-detection.js';
import { createEventBus } from '../../events/bus.js';
import {
  WORKFLOW_CANCEL_REASON_USER,
  WORKFLOW_USER_CANCELLED_ABORT_REASON,
} from '../../events/workflow-cancel.js';
import { createImplementerBase } from '../../implementers/pipeline/run.js';
import type { Implementer } from '../../implementers/types.js';
import { createImplementerPublisher } from '../publish/runner.js';
import { applyRecoveryAction } from '../recovery/actions/apply.js';
import { endRunAtRest } from '../run/end.js';

type Mode = 'checkout' | 'worktree';
/**
 * Where the user acts: at the brief's `task_started` before the attempt is acquired, after the
 * acquire and before the first BUILD call starts (both window a), inside the first BUILD call
 * (window b), inside the brief checks after a BUILD call, inside the pre-escalation hook, inside a
 * consult call, before the retry acquire, or at rest after a Stop now.
 */
type Point = 'start' | 'acquired' | 'call' | 'checks' | 'hook' | 'consult' | 'rest';
type Action = 'stop-now' | 'end-run';
type Files = Readonly<Record<string, string>>;

interface Row {
  readonly id: string;
  readonly kind: string;
  readonly mode: Mode;
  readonly point: Point;
  /** What each BUILD call (1-based, over every pass of the run) writes before it ends or is cut. */
  readonly writes: Readonly<Record<number, Files>>;
  /** How many brief checks fail before the checks pass. */
  readonly failingChecks?: number;
  /** The consult answers in order; `fail` is a consult call that fails and halts the brief. */
  readonly consults?: ReadonlyArray<ConsultAnswer | 'fail'>;
  /** A Stop now that cuts this call in the first pass; a resume pass follows. */
  readonly cutAt?: number;
  /** The first pass halts the brief; Try again and a second pass follow. */
  readonly tryAgain?: boolean;
  /** The first pass stops at the protected write confirmation and leaves a checkout approval record. */
  readonly heldRecord?: boolean;
  /** The `task_started` (1-based, over every pass) that opens the window. */
  readonly targetStart: number;
  /** The BUILD call (1-based, over every pass) of window b, or the call whose checks the user cuts. */
  readonly targetCall: number;
  /** The consult call (1-based) the user acts in. */
  readonly targetConsult?: number;
  /**
   * The call that may write nothing, so the checks run after it: the first call, as a review fix
   * brief's may, or the retry, as a retry that delivers the user's answer may.
   */
  readonly allowsNoChange?: 'first call' | 'retry';
}

interface Shown {
  readonly stopNow: string | undefined;
  readonly endRun: string | undefined;
  readonly title: string | null;
  /** The running brief's files that stay, as the run view counted them; null while it knows none. */
  readonly briefKept: number | null;
}

const SEED: Files = {
  'README.md': '# test\n',
  'package.json': '{}\n',
  'src/a.ts': 'one\n',
};
const CHECK = { id: 'K1', kind: 'cmd', value: 'tsc --noEmit' } as const;
const BRIEF = makeTask({
  id: 'T001',
  title: 'Original brief',
  action: 'modify',
  suggestedFiles: ['src/a.ts', 'src/b.ts'],
  scope: { inBounds: ['src/a.ts', 'src/b.ts'] },
  criteria: [],
  checks: [CHECK],
});

const rewrite = (id: string, title: string): ConsultAnswer => ({
  answer: {
    diagnosis: 'The brief asks for too little.',
    action: 'rewrite-task',
    task: makeTaskSpec({
      id,
      title,
      criteria: ['C1'],
      checks: [CHECK],
      suggestedFiles: ['src/a.ts', 'src/b.ts'],
    }),
  },
});
const SPLIT: ConsultAnswer = {
  answer: {
    diagnosis: 'T001 carries two jobs.',
    action: 'split-task',
    tasks: [
      makeTaskSpec({
        id: 'T100',
        title: 'First child',
        criteria: ['C1'],
        checks: [CHECK],
        suggestedFiles: ['src/a.ts', 'src/b.ts'],
      }),
      makeTaskSpec({
        id: 'T101',
        title: 'Second child',
        criteria: [],
        checks: [],
        suggestedFiles: ['src/c.ts'],
        dependsOn: ['T100'],
      }),
    ],
  },
};
const GUIDANCE: ConsultAnswer = {
  answer: {
    diagnosis: 'The attempt failed',
    action: 'guidance',
    instructions: 'Try a different approach.',
    context: null,
  },
};

const FIRST_CALL: Files = { 'src/a.ts': 'call 1\n' };
const TARGET_CALL: Files = { 'src/b.ts': 'target call\n' };

/** One start kind: how the run reaches the brief start, in the modes where it applies. */
interface StartKind extends Omit<Row, 'id' | 'mode' | 'point' | 'writes'> {
  readonly modes: readonly Mode[];
  /** The calls before the brief's first call, by call number. */
  readonly earlier: Readonly<Record<number, Files>>;
}

const KINDS: readonly StartKind[] = [
  {
    kind: 'fresh brief',
    modes: ['checkout', 'worktree'],
    earlier: {},
    targetStart: 1,
    targetCall: 1,
  },
  {
    kind: 'checkout resume, no approval record',
    modes: ['checkout'],
    earlier: { 1: FIRST_CALL },
    cutAt: 1,
    targetStart: 2,
    targetCall: 2,
  },
  {
    kind: 'checkout resume, approval record',
    modes: ['checkout'],
    earlier: { 1: { ...FIRST_CALL, 'package.json': '{"name":"cut"}\n' } },
    cutAt: 1,
    heldRecord: true,
    targetStart: 2,
    targetCall: 2,
  },
  {
    kind: 'worktree resume, kept attempt',
    modes: ['worktree'],
    earlier: { 1: FIRST_CALL },
    cutAt: 1,
    targetStart: 2,
    targetCall: 2,
  },
  {
    kind: 'rewrite by a consult',
    modes: ['checkout', 'worktree'],
    earlier: { 1: FIRST_CALL },
    failingChecks: 1,
    consults: [rewrite('T001', 'Rewritten brief')],
    targetStart: 2,
    targetCall: 2,
  },
  {
    kind: 'split child, open sibling',
    modes: ['checkout', 'worktree'],
    earlier: { 1: FIRST_CALL },
    failingChecks: 1,
    consults: [SPLIT],
    targetStart: 2,
    targetCall: 2,
  },
  {
    kind: 'rewritten child, open sibling',
    modes: ['checkout', 'worktree'],
    earlier: { 1: FIRST_CALL, 2: { 'src/a.ts': 'child call\n' } },
    failingChecks: 2,
    consults: [SPLIT, rewrite('T002', 'Rewritten child')],
    targetStart: 3,
    targetCall: 3,
  },
  {
    kind: 'Try again',
    modes: ['checkout', 'worktree'],
    earlier: { 1: FIRST_CALL },
    failingChecks: 1,
    // Try again asks the consult that failed again; it answers with a retry call.
    consults: ['fail', GUIDANCE],
    tryAgain: true,
    targetStart: 2,
    targetCall: 2,
  },
];

const matrixRows: Row[] = KINDS.flatMap(({ modes, earlier, ...kind }) =>
  modes.flatMap((mode) =>
    (['start', 'acquired', 'call'] as const).map((point) => ({
      ...kind,
      id: `${kind.kind} · ${mode} · ${point === 'call' ? 'b' : `a/${point}`}`,
      mode,
      point,
      writes: { ...earlier, [kind.targetCall]: TARGET_CALL },
    })),
  ),
);

const noteRows: Row[] = [
  ...(['start', 'acquired', 'call'] as const).map((point) => ({
    id: `note: same file in an earlier and the kept attempt · worktree · ${point === 'call' ? 'b' : `a/${point}`}`,
    kind: 'worktree resume, kept attempt (an earlier attempt changed its file)',
    mode: 'worktree' as const,
    point,
    writes: { 1: FIRST_CALL, 2: { 'src/a.ts': 'call 2\n' }, 3: TARGET_CALL },
    failingChecks: 1,
    consults: [GUIDANCE],
    cutAt: 2,
    targetStart: 2,
    targetCall: 3,
  })),
  ...(['checkout', 'worktree'] as const).map((mode) => ({
    id: `note: at rest on a rewritten brief that wrote nothing · ${mode} · rest`,
    kind: 'rewrite by a consult, its first call cut before a write',
    mode,
    point: 'rest' as const,
    writes: { 1: FIRST_CALL },
    failingChecks: 1,
    consults: [rewrite('T001', 'Rewritten brief')],
    cutAt: 2,
    targetStart: 2,
    targetCall: 2,
  })),
  ...(['checkout', 'worktree'] as const).map((mode) => ({
    id: `control: at rest on a brief whose cut call wrote · ${mode} · rest`,
    kind: 'fresh brief, its first call cut after a write',
    mode,
    point: 'rest' as const,
    writes: { 1: FIRST_CALL },
    cutAt: 1,
    targetStart: 1,
    targetCall: 1,
  })),
];

const consultRows: Row[] = (['checkout', 'worktree'] as const).flatMap((mode) => [
  {
    id: `window: the consult after a first call that wrote nothing · ${mode} · consult`,
    kind: 'fresh brief, its first call wrote nothing',
    mode,
    point: 'consult' as const,
    writes: {},
    targetStart: 1,
    targetCall: 1,
    targetConsult: 1,
  },
  {
    id: `control: the consult after a first call that wrote · ${mode} · consult`,
    kind: 'fresh brief, its first call wrote and failed its check',
    mode,
    point: 'consult' as const,
    writes: { 1: FIRST_CALL },
    failingChecks: 1,
    targetStart: 1,
    targetCall: 1,
    targetConsult: 1,
  },
  {
    id: `window: the second consult after two calls that wrote nothing · ${mode} · consult`,
    kind: 'fresh brief, its first call and the retry the consult guided wrote nothing',
    mode,
    point: 'consult' as const,
    writes: {},
    failingChecks: 1,
    consults: [GUIDANCE],
    targetStart: 1,
    targetCall: 2,
    targetConsult: 2,
  },
  {
    id: `control: the second consult after a retry that wrote · ${mode} · consult`,
    kind: 'fresh brief, its first call wrote nothing and the retry the consult guided wrote',
    mode,
    point: 'consult' as const,
    writes: { 2: FIRST_CALL },
    failingChecks: 1,
    consults: [GUIDANCE],
    targetStart: 1,
    targetCall: 2,
    targetConsult: 2,
  },
]);

const afterCallRows: Row[] = (['checkout', 'worktree'] as const).flatMap((mode) => [
  {
    id: `window: the pre-escalation hook after a first call that wrote nothing · ${mode} · hook`,
    kind: 'fresh brief, its first call wrote nothing',
    mode,
    point: 'hook' as const,
    writes: {},
    targetStart: 1,
    targetCall: 1,
  },
  {
    id: `control: the pre-escalation hook after a first call that wrote · ${mode} · hook`,
    kind: 'fresh brief, its first call wrote and failed its check',
    mode,
    point: 'hook' as const,
    writes: { 1: FIRST_CALL },
    failingChecks: 1,
    targetStart: 1,
    targetCall: 1,
  },
  {
    id: `control: the checks after a first call that wrote · ${mode} · checks`,
    kind: 'fresh brief, its first call wrote',
    mode,
    point: 'checks' as const,
    writes: { 1: FIRST_CALL },
    targetStart: 1,
    targetCall: 1,
  },
  {
    id: `control: the checks after a retry call that wrote · ${mode} · checks`,
    kind: 'fresh brief, its first call wrote nothing and the retry the consult guided wrote',
    mode,
    point: 'checks' as const,
    writes: { 2: FIRST_CALL },
    consults: [GUIDANCE],
    targetStart: 1,
    targetCall: 2,
  },
  {
    id: `window: the checks after a first call that wrote nothing · ${mode} · checks`,
    kind: 'fresh brief whose first call may write nothing, its first call wrote nothing',
    mode,
    point: 'checks' as const,
    writes: {},
    allowsNoChange: 'first call',
    targetStart: 1,
    targetCall: 1,
  },
  {
    id: `window: the checks after a retry that wrote nothing · ${mode} · checks`,
    kind: 'fresh brief, its first call wrote nothing and the retry, which may write nothing, too',
    mode,
    point: 'checks' as const,
    writes: {},
    consults: [GUIDANCE],
    allowsNoChange: 'retry',
    targetStart: 1,
    targetCall: 2,
  },
]);

const HOOK = { command: 'node', args: ['-e', ''], timeout_ms: 30_000, on_failure: 'warn' } as const;

const dirs: string[] = [];
// A hook's trust receipt lives under the home directory.
let trustHome: ReturnType<typeof useTrustHome>;
beforeEach(() => {
  trustHome = useTrustHome('kept-promise-home-');
});
afterEach(async () => {
  await settleTrackedWorkflows();
  vi.restoreAllMocks();
  resetAllStores();
  for (const dir of dirs.splice(0)) cleanupTempDir(dir);
  trustHome.restore();
});

function readShown(): Shown {
  const input = readStopMenuInput();
  const rows = stopMenuRows(input);
  return {
    stopNow: rows.find((row) => row.id === 'stop-now')?.consequence,
    endRun: rows.find((row) => row.id === 'end-run')?.consequence,
    title: stopMenuFooter(input),
    briefKept: input.view.briefKept,
  };
}

function writeAll(dir: string, files: Files): void {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
}

/**
 * The files BUILD wrote that differ from their seed bytes after the action: in the checkout, in the
 * kept workspace of a worktree run that Stop now left open, or in the run.patch of a worktree run
 * that End run closed.
 */
function stayedFiles(
  ref: SessionRef,
  mode: Mode,
  action: Action,
  written: readonly string[],
): string[] {
  const differs = (dir: string) =>
    written.filter((file) => {
      const path = join(dir, file);
      const now = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
      return now !== SEED[file];
    });
  if (mode === 'checkout') return differs(ref.projectDir);
  const state = loadState(ref);
  if (action === 'stop-now') {
    const path = state?.workspace?.path;
    if (path === undefined || !existsSync(path)) throw new Error('Stop now left no kept workspace');
    return differs(path);
  }
  const patch = state?.closed?.patch;
  if (patch === undefined) return [];
  const text = readFileSync(join(ref.projectDir, patch), 'utf8');
  return written.filter((file) => text.includes(`diff --git a/${file} b/${file}`));
}

async function runCell(
  row: Row,
  action: Action,
): Promise<{ shown: Shown; stayed: string[]; closedAs: string | undefined }> {
  const ref = setupGitSessionProject({
    prefix: 'kept-promise-',
    sessionId: 'kept-promise-sid',
    files: SEED,
  });
  dirs.push(ref.projectDir);
  const hooks: HooksConfig | undefined =
    row.point === 'hook' ? { pre_escalation: [{ ...HOOK, args: [...HOOK.args] }] } : undefined;
  if (hooks !== undefined) markHooksConfigTrusted(ref.projectDir, hooks, 'loaded');
  const config = makeNoValidationConfig({
    workflow: { approve: 'none', isolation: row.mode === 'checkout' ? 'none' : 'worktree' },
    ...(hooks !== undefined && { hooks }),
  });
  let failingChecks = row.failingChecks ?? 0;
  vi.spyOn(commandRunner, 'runCommand').mockImplementation(async (command) => {
    // The user acts while the brief checks after the target call run, and the stop cuts them.
    if (command === 'tsc' && row.point === 'checks' && calls === row.targetCall && !acted) {
      acted = true;
      shown = readShown();
      act();
      throw abortError(controller.signal);
    }
    if (command === 'tsc' && failingChecks > 0) {
      failingChecks -= 1;
      throw processError.exitCode({ command: 'tsc', code: 2, stderr: 'not finished', output: '' });
    }
    return { stdout: '', stderr: '', code: 0 };
  });
  // The user acts while the pre-escalation hook runs.
  const spawnHook = hookProcess.spawnWithTimeout;
  vi.spyOn(hookProcess, 'spawnWithTimeout').mockImplementation((opts) => {
    if (hooks !== undefined && opts.command === HOOK.command && !acted) {
      acted = true;
      shown = readShown();
      act();
    }
    return spawnHook(opts);
  });
  const written = [...new Set(Object.values(row.writes).flatMap((files) => Object.keys(files)))];
  let starts = 0;
  let calls = 0;
  let consultCalls = 0;
  let armed = false;
  let acted = false;
  let shown: Shown | undefined;
  let controller = new AbortController();
  const act = () =>
    action === 'end-run'
      ? controller.abort(WORKFLOW_USER_CANCELLED_ABORT_REASON)
      : controller.abort();
  const consults = [...(row.consults ?? [])];
  const planner = makePlanner({
    typedCall: typedCallPlanAndConsult(
      () => planFromTasks([BRIEF]),
      () => {
        if (row.point === 'consult' && ++consultCalls === row.targetConsult) {
          shown = readShown();
          act();
          throw abortError(controller.signal);
        }
        const answer = consults.shift();
        if (answer === undefined || answer === 'fail') throw new Error('Planner call failed');
        return answer;
      },
    ),
  });
  const bus = createEventBus();
  const build = createImplementerBase({
    extractsCode: false,
    detectChanges: createChangeDetector('Kept promise BUILD'),
    publisher: createImplementerPublisher(bus),
    invoke: async ({ projectDir, signal }) => {
      if (signal?.aborted) throw abortError(signal);
      calls += 1;
      writeAll(projectDir, row.writes[calls] ?? {});
      if (calls === row.cutAt && !row.heldRecord) {
        controller.abort();
        throw abortError(signal);
      }
      if (calls === row.targetCall && row.point === 'call') {
        shown = readShown();
        act();
        throw abortError(signal);
      }
      return makeRunnerCallResult({ status: 'completed', text: `call ${calls}` });
    },
  });
  // After the acquire and before the call starts: the user acts as the call is sent.
  const sendCall = () => {
    if (!armed) return;
    armed = false;
    shown = readShown();
    act();
  };
  const implementer: Implementer = {
    ...build,
    implement: (opts) => {
      sendCall();
      return build.implement(
        row.allowsNoChange === 'first call' ? { ...opts, allowNoChange: true } : opts,
      );
    },
    retry: (opts) => {
      sendCall();
      return build.retry(row.allowsNoChange === 'retry' ? { ...opts, allowNoChange: true } : opts);
    },
  };
  const pass = async (savedState: WorkflowState | undefined) => {
    controller = new AbortController();
    await runTrackedWorkflow({
      prepared: makePreparedExecution({
        ...ref,
        feature: 'keep the promise',
        config,
        ...(savedState !== undefined && { resumeState: savedState }),
      }),
      sinks: TEST_SINKS,
      callbacks: makeCallbacks(
        row.heldRecord && savedState === undefined
          ? {
              onTieredApproval: async () => ({
                decision: 'deny',
                reason: WORKFLOW_CANCEL_REASON_USER,
              }),
            }
          : undefined,
      ).callbacks,
      signal: controller.signal,
      eventBus: bus,
      savedState,
      _eventSink: (event) => {
        addTuiEvent(event);
        if (event.type !== 'task_started' || ++starts !== row.targetStart) return;
        if (row.point === 'start') {
          shown = readShown();
          act();
        } else if (row.point === 'acquired') armed = true;
      },
      _planner: planner,
      _implementer: implementer,
    });
  };
  const atRest = (): WorkflowState => {
    const state = loadState(ref);
    if (state === null) throw new Error('the run saved no state');
    stopStore.reset();
    hydrateFromState(state, false);
    return state;
  };

  await pass(undefined);
  if (row.heldRecord === true) {
    const record = readFileSync(
      join(sessionDir(ref.projectDir, ref.sessionId), 'checkout-approval.json'),
      'utf8',
    );
    expect(JSON.parse(record)).toMatchObject({ taskId: 'T001' });
  }
  if (row.tryAgain === true) {
    const recovered = await applyRecoveryAction({
      ...ref,
      state: atRest(),
      action: 'retry-same-worker',
      bus,
      config,
    });
    expect(recovered.ok).toBe(true);
  }
  if (row.point === 'rest') {
    const state = atRest();
    const record = readRunRecord(ref, false);
    routerStore.init({ screen: 'workflow', run: record, execution: atRestExecution(record) });
    shown = readShown();
    await endRunAtRest({ ...ref, bus }, state);
  } else if (row.cutAt !== undefined || row.tryAgain === true) await pass(atRest());
  if (shown === undefined) throw new Error(`the run never reached the window of ${row.id}`);
  return {
    shown,
    stayed: stayedFiles(ref, row.mode, action, written),
    closedAs: loadState(ref)?.closed?.as,
  };
}

const KEEP_PARTIAL = 'keep ordinary and approved edits';
const KEEP_OPEN = 'stop execution; keep the run open';
const END_KEEPS = 'stop execution; close this run; keep changes';
const END_KEEPS_NOTHING = 'stop execution; close this run';

/** Once a BUILD call ended, the run view counts the brief's files that stay, as the disk does. */
function expectCountAfterCall(row: Row, shown: Shown, stayed: readonly string[]): void {
  if (row.point !== 'checks' && row.point !== 'hook') return;
  expect.soft({ briefKept: shown.briefKept, stayed }).toEqual({
    briefKept: stayed.length,
    stayed,
  });
}

function describeRow(row: Row): void {
  describe(row.id, () => {
    if (row.point !== 'rest')
      it('Stop now: the Stop now row and the title promise kept changes exactly when files stay', async ({
        task,
      }) => {
        const { shown, stayed, closedAs } = await runCell(row, 'stop-now');
        Object.assign(task.meta, { shown, stayed });

        expect(closedAs).toBeUndefined();
        expect.soft({ stopNow: shown.stopNow, stayed }).toEqual({
          stopNow: stayed.length > 0 ? KEEP_PARTIAL : KEEP_OPEN,
          stayed,
        });
        expect.soft({ title: shown.title, stayed }).toEqual({
          title: stayed.length > 0 ? 'Changes stay.' : null,
          stayed,
        });
        expectCountAfterCall(row, shown, stayed);
      });

    it('End run: the End run row promises kept changes exactly when files stay', async ({
      task,
    }) => {
      const { shown, stayed, closedAs } = await runCell(row, 'end-run');
      Object.assign(task.meta, { shown, stayed });

      expect(closedAs).toBe('ended');
      expectCountAfterCall(row, shown, stayed);
      if (row.point !== 'rest') {
        expect({ endRun: shown.endRun, stayed }).toEqual({
          endRun: stayed.length > 0 ? END_KEEPS : END_KEEPS_NOTHING,
          stayed,
        });
        return;
      }
      // At rest every row keeps what End run keeps, so the title answers to End run.
      expect.soft({ endRun: shown.endRun, stayed }).toEqual({
        endRun: stayed.length > 0 ? 'close this run; keep changes' : 'close this run',
        stayed,
      });
      expect.soft({ title: shown.title, stayed }).toEqual({
        title: stayed.length > 0 ? 'Changes stay.' : null,
        stayed,
      });
    });
  });
}

describe('the kept-changes promise of the Stop options against what stays after the action', () => {
  for (const row of [...matrixRows, ...noteRows, ...consultRows, ...afterCallRows])
    describeRow(row);
});
