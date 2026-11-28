import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeNoValidationConfig } from '#testing/helpers/factories/config.js';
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
import type { HooksConfig } from '../../../core/schemas/hooks.js';
import { loadState } from '../../../core/state/persistence.js';
import type { SessionRef } from '../../../core/types/session-ref.js';
import { stopMenuFooter, stopMenuRows } from '../../../features/workflow/stop/options.js';
import { addTuiEvent } from '../../../features/workflow/tui-sink.js';
import { processError } from '../../../lib/process/errors.js';
import * as hookProcess from '../../../lib/process/spawn/progress.js';
import * as commandRunner from '../../../lib/process/spawn/run-command.js';
import { abortError } from '../../../utils/abort.js';
import { createChangeDetector } from '../../change-detection.js';
import { createEventBus } from '../../events/bus.js';
import { WORKFLOW_USER_CANCELLED_ABORT_REASON } from '../../events/workflow-cancel.js';
import { createImplementerBase } from '../../implementers/pipeline/run.js';
import type { Implementer } from '../../implementers/types.js';
import { createImplementerPublisher } from '../publish/runner.js';

type Mode = 'checkout' | 'worktree';
type Action = 'stop-now' | 'end-run';

const SEED = { 'README.md': '# test\n', 'package.json': '{}\n', 'src/a.ts': 'one\n' } as const;
/** The file the brief check rewrites, as a lint fix or a formatter does. */
const FIXED = 'src/a.ts';
const BRIEF = makeTask({
  id: 'T001',
  title: 'Original brief',
  action: 'modify',
  suggestedFiles: ['src/a.ts'],
  scope: { inBounds: ['src/a.ts'] },
  criteria: [],
  checks: [{ id: 'K1', kind: 'cmd', value: 'tsc --noEmit' }],
});
const HOOK = { command: 'node', args: ['-e', ''], timeout_ms: 30_000, on_failure: 'warn' } as const;

const dirs: string[] = [];
let trustHome: ReturnType<typeof useTrustHome>;
beforeEach(() => {
  trustHome = useTrustHome('kept-promise-check-write-home-');
});
afterEach(async () => {
  await settleTrackedWorkflows();
  vi.restoreAllMocks();
  resetAllStores();
  for (const dir of dirs.splice(0)) cleanupTempDir(dir);
  trustHome.restore();
});

function readShown() {
  const input = readStopMenuInput();
  const rows = stopMenuRows(input);
  return {
    stopNow: rows.find((row) => row.id === 'stop-now')?.consequence,
    endRun: rows.find((row) => row.id === 'end-run')?.consequence,
    title: stopMenuFooter(input),
    briefKept: input.view.briefKept,
  };
}

/** Whether the fixed file still differs from its seed after the action, as `stayedFiles` reads it. */
function fixedStays(ref: SessionRef, mode: Mode, action: Action): boolean {
  if (mode === 'checkout') return readFileSync(join(ref.projectDir, FIXED), 'utf8') !== SEED[FIXED];
  const state = loadState(ref);
  if (action === 'stop-now') {
    const path = state?.workspace?.path;
    if (path === undefined || !existsSync(path)) throw new Error('Stop now left no kept workspace');
    return readFileSync(join(path, FIXED), 'utf8') !== SEED[FIXED];
  }
  const patch = state?.closed?.patch;
  if (patch === undefined) return false;
  return readFileSync(join(ref.projectDir, patch), 'utf8').includes(
    `diff --git a/${FIXED} b/${FIXED}`,
  );
}

/**
 * A brief whose first call may write nothing writes nothing; its check rewrites a file and fails;
 * the user acts while the pre-escalation hook runs.
 */
async function runCell(mode: Mode, action: Action) {
  const ref = setupGitSessionProject({
    prefix: 'kept-promise-check-write-',
    sessionId: 'kept-promise-check-write-sid',
    files: SEED,
  });
  dirs.push(ref.projectDir);
  const hooks: HooksConfig = { pre_escalation: [{ ...HOOK, args: [...HOOK.args] }] };
  markHooksConfigTrusted(ref.projectDir, hooks, 'loaded');
  const config = makeNoValidationConfig({
    workflow: { approve: 'none', isolation: mode === 'checkout' ? 'none' : 'worktree' },
    hooks,
  });
  const controller = new AbortController();
  let shown: ReturnType<typeof readShown> | undefined;
  let checked = false;
  vi.spyOn(commandRunner, 'runCommand').mockImplementation(async (command, _args, options) => {
    if (command !== 'tsc' || checked) return { stdout: '', stderr: '', code: 0 };
    checked = true;
    writeFileSync(join(options?.cwd ?? ref.projectDir, FIXED), 'one;\n');
    throw processError.exitCode({ command: 'tsc', code: 2, stderr: 'not finished', output: '' });
  });
  const spawnHook = hookProcess.spawnWithTimeout;
  vi.spyOn(hookProcess, 'spawnWithTimeout').mockImplementation((opts) => {
    if (opts.command === HOOK.command && shown === undefined) {
      shown = readShown();
      if (action === 'end-run') controller.abort(WORKFLOW_USER_CANCELLED_ABORT_REASON);
      else controller.abort();
    }
    return spawnHook(opts);
  });
  const bus = createEventBus();
  const build = createImplementerBase({
    extractsCode: false,
    detectChanges: createChangeDetector('Kept promise BUILD'),
    publisher: createImplementerPublisher(bus),
    invoke: async ({ signal }) => {
      if (signal?.aborted) throw abortError(signal);
      return makeRunnerCallResult({ status: 'completed', text: 'nothing to change' });
    },
  });
  const implementer: Implementer = {
    ...build,
    implement: (opts) => build.implement({ ...opts, allowNoChange: true }),
  };
  await runTrackedWorkflow({
    prepared: makePreparedExecution({ ...ref, feature: 'keep the promise', config }),
    sinks: TEST_SINKS,
    callbacks: makeCallbacks().callbacks,
    signal: controller.signal,
    eventBus: bus,
    savedState: undefined,
    _eventSink: addTuiEvent,
    _planner: makePlanner({
      typedCall: typedCallPlanAndConsult(
        () => planFromTasks([BRIEF]),
        () => {
          throw new Error('Planner call failed');
        },
      ),
    }),
    _implementer: implementer,
  });
  if (shown === undefined) throw new Error('the run never reached the pre-escalation hook');
  if (!checked) throw new Error('the brief check never ran');
  return { shown, stays: fixedStays(ref, mode, action), closedAs: loadState(ref)?.closed?.as };
}

describe.each(['checkout', 'worktree'] as const)(
  'the Stop options after a BUILD call that wrote nothing and a check that rewrote a file · %s',
  (mode) => {
    it('Stop now and the title promise the file the check rewrote, which stays', {
      timeout: 60_000,
    }, async () => {
      const { shown, stays, closedAs } = await runCell(mode, 'stop-now');

      expect(closedAs).toBeUndefined();
      expect(stays).toBe(true);
      expect({ stopNow: shown.stopNow, title: shown.title, briefKept: shown.briefKept }).toEqual({
        stopNow: 'stop execution; keep partial changes',
        title: 'Changes stay.',
        briefKept: 1,
      });
    });

    it('End run promises the file the check rewrote, which stays', {
      timeout: 60_000,
    }, async () => {
      const { shown, stays, closedAs } = await runCell(mode, 'end-run');

      expect(closedAs).toBe('ended');
      expect(stays).toBe(true);
      expect({ endRun: shown.endRun, briefKept: shown.briefKept }).toEqual({
        endRun: 'stop execution; close this run; keep changes',
        briefKept: 1,
      });
    });
  },
);
