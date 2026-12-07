import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConsultAnswer } from '../../../core/schemas/consult.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { EngineEvent } from '../../events/types.js';
import { EMPTY_RUN_VIEW, reduceRunView, type RunView } from '../../../core/run-view/reduce.js';
import { transition } from '../../../core/state/machine.js';
import { loadState } from '../../../core/state/persistence.js';
import { stopSheetRows } from '../../../features/workflow/stop/options.js';
import { processError } from '../../../lib/process/errors.js';
import * as commandRunner from '../../../lib/process/spawn/run-command.js';
import { isolateCliPathPerTest } from '#testing/helpers/cli-path-fixture.js';
import { makeNoValidationConfig } from '#testing/helpers/factories/config.js';
import { makeRunnerCallResult } from '#testing/helpers/factories/runner-call.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { setupGitSessionProject } from '#testing/helpers/git-session.js';
import {
  disposeWctxIsolations,
  makeBusRecorder,
  makeImplementer,
  makePlanner,
  makeWctx,
} from '#testing/helpers/orchestrator-factories.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import type { Implementer } from '../../implementers/types.js';
import type { Planner, TypedCallContext } from '../../planners/types.js';
import type { TypedSeatCall } from '../../runners/typed-output.js';
import { captureWorkspaceSnapshot } from '../isolation/entry-snapshot.js';
import { keptBriefFiles } from '../kept-work.js';
import { handleRetryAndEscalation } from './handle.js';

isolateCliPathPerTest();
vi.setConfig({ testTimeout: 60_000 });

const SOURCE = 'src/greet.ts';
let dirs: string[] = [];
let trustHome: ReturnType<typeof useTrustHome>;

beforeEach(() => {
  trustHome = useTrustHome('verify-after-retry-trust-home');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeWctxIsolations();
  for (const dir of dirs) cleanupTempDir(dir);
  dirs = [];
  trustHome.restore();
});

function consultPlanner(script: readonly ConsultAnswer[], onCall: () => Promise<void>): Planner {
  const answers = [...script];
  const typedCall = (ctx: TypedCallContext): TypedSeatCall => ({
    seat: ctx.seat,
    typedOutput: 'fallback',
    canResume: false,
    invoke: async () => {
      await onCall();
      const next = answers.shift();
      if (next === undefined) throw new Error('the planner was asked once too often');
      return makeRunnerCallResult({ status: 'completed', text: JSON.stringify(next) });
    },
  });
  return makePlanner({ typedCall });
}

const guidance: ConsultAnswer = {
  answer: { diagnosis: 'Still broken', action: 'guidance', instructions: 'Fix it.', context: null },
};

type Window = { view: RunView; stays: string[] };
type Windows = { afterVerify: Window; nextConsult: Window; nextRetryGate: Window };

/**
 * A retry fails, the consult asks for a `verify`, whose check rewrites a file that no earlier step
 * of the brief wrote and fails. The next consult answers guidance, and the next retry writes
 * nothing and passes its gate. The windows fold the bus as the stop options read it.
 */
async function verifyAfterARetry(): Promise<Windows> {
  const { projectDir, sessionId } = setupGitSessionProject({
    prefix: 'verify-after-retry-kept',
    sessionId: 'sess-verify-after-retry',
    files: { [SOURCE]: 'export const greet = "base";\n' },
  });
  dirs.push(projectDir);
  const ref = { projectDir, sessionId };
  const task = makeTask({
    id: 'T001',
    checks: [{ id: 'K1', kind: 'cmd', value: 'node --version' }],
  });
  const taskStartSnapshot = await captureWorkspaceSnapshot(projectDir, ref);
  const sent = transition(transition(makeImplState([task]), { type: 'TASK_SENT' }), {
    type: 'COUNT_ATTEMPT',
    taskId: task.id,
  });
  const currentState: WorkflowState = {
    ...sent,
    changedFilesBaseline: {
      head: taskStartSnapshot.head,
      fingerprints: {},
      activeTaskSnapshot: structuredClone(taskStartSnapshot),
    },
  };
  saveState(ref, currentState);
  const { bus, events } = makeBusRecorder();
  const fold = (until: readonly EngineEvent[]): RunView =>
    until.reduce(reduceRunView, EMPTY_RUN_VIEW);
  const retry = vi.fn<Implementer['retry']>().mockImplementation(async () => {
    // The BUILD call starts as the implementer pipeline publishes it.
    bus.publish({
      type: 'implementer_generate_running',
      ts: Date.now(),
      phase: 'escalating',
      taskId: task.id,
    });
    return retry.mock.calls.length === 1
      ? { success: false, output: '', error: 'still broken' }
      : { success: true, output: 'done' };
  });
  const stays = async (): Promise<string[]> => {
    const saved = loadState(ref);
    return saved === null
      ? []
      : keptBriefFiles(projectDir, saved, { kind: 'brief', taskId: task.id, attempt: 3 }, ref);
  };
  let nextConsult: string[] | undefined;
  let nextRetryGate: Window | undefined;
  let checks = 0;
  vi.spyOn(commandRunner, 'runCommand').mockImplementation(async () => {
    checks += 1;
    if (checks === 1) {
      writeFileSync(join(projectDir, SOURCE), 'export const greet = "fixed";\n');
      throw processError.exitCode({ command: 'node', code: 1, stderr: 'check failed' });
    }
    nextRetryGate = { view: fold(events), stays: await stays() };
    return { stdout: 'ok', stderr: '', code: 0 };
  });
  let asked = 0;
  const planner = consultPlanner(
    [
      guidance,
      {
        answer: { diagnosis: 'May predate', action: 'verify', checkIds: ['K1'], reason: 'Run it' },
      },
      guidance,
    ],
    async () => {
      asked += 1;
      if (asked === 3) nextConsult = await stays();
    },
  );

  const outcome = await handleRetryAndEscalation({
    wctx: makeWctx({
      ...ref,
      config: makeNoValidationConfig({ workflow: { review: 'task' } }),
      planner,
      implementer: makeImplementer({ retry }),
      bus,
    }),
    task,
    initialError: 'check K1 failed',
    currentState,
    taskStartSnapshot,
    onConsult: () => {},
  });

  const consults = events.flatMap((event, index) =>
    event.type === 'consult_started' ? [index] : [],
  );
  const third = consults[2];
  expect(outcome.result).toMatchObject({ completed: true });
  expect(retry).toHaveBeenCalledTimes(2);
  expect(checks).toBe(2);
  if (third === undefined || nextConsult === undefined || nextRetryGate === undefined) {
    throw new Error('the ladder did not reach the next retry gate');
  }
  return {
    afterVerify: { view: fold(events.slice(0, third)), stays: nextConsult },
    nextConsult: { view: fold(events.slice(0, third + 1)), stays: nextConsult },
    nextRetryGate,
  };
}

function stopNow(view: RunView): string | undefined {
  return stopSheetRows({
    currentTaskId: 'T001',
    nextTaskId: null,
    boundaryPauseRequested: false,
    briefKept: view.briefKept,
  })[0]?.consequence;
}

describe('the stop options around a consult verify whose check rewrote a file after a retry', () => {
  it('promise the file the verify check rewrote once the verify ends', async () => {
    const { afterVerify } = await verifyAfterARetry();

    expect(afterVerify.stays).toEqual([SOURCE]);
    expect(stopNow(afterVerify.view)).toBe('stop execution; keep partial changes');
  });

  it('promise the file the verify check rewrote while the next consult runs', async () => {
    const { nextConsult } = await verifyAfterARetry();

    expect(nextConsult.stays).toEqual([SOURCE]);
    expect(stopNow(nextConsult.view)).toBe('stop execution; keep partial changes');
  });

  it('promise the file the verify check rewrote while the gate of the next retry runs its check', async () => {
    const { nextRetryGate } = await verifyAfterARetry();

    expect(nextRetryGate.stays).toEqual([SOURCE]);
    expect(stopNow(nextRetryGate.view)).toBe('stop execution; keep partial changes');
  });
});
