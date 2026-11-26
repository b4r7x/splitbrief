import { execFileSync } from 'node:child_process';
import { Text } from 'ink';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import { makeInputMode } from '#testing/helpers/review-input-mode.js';
import { RUN_CREW } from '#testing/helpers/factories/workflow-state.js';
import { renderFeature } from '#testing/helpers/ink.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { resumeStep } from '../../../core/sessions/run/status.js';
import { reactivateExistingSession } from '../../../core/sessions/active-pointer.js';
import { ensureSessionDir } from '../../../core/sessions/spec-files.js';
import { createInitialState, transition } from '../../../core/state/machine.js';
import { loadState } from '../../../core/state/persistence.js';
import { plainUserMessage } from '../../../core/types/user-input.js';
import { finalizeEndedRun } from '../../../engine/orchestrator/session-lifecycle/finalize.js';
import { transitionAndSave } from '../../../engine/orchestrator/state-ops/transition.js';
import type { QueueSubmissionResult } from '../../../engine/orchestrator/types.js';
import { killAllProcesses } from '../../../lib/process/registry.js';
import { installDiagnosticSink } from '../../../lib/warn.js';
import { routerStore } from '../../../stores/navigation/router.js';
import { configStore } from '../../../stores/project/config.js';
import { controlsStore } from '../../../stores/ui/controls.js';
import { feedbackStore } from '../../../stores/ui/feedback.js';
import { runViewStore } from '../../../stores/workflow/run-view.js';
import { stopStore } from '../../../stores/workflow/stop.js';
import { createReviewInputHandler } from '../review-gate/input-handler.js';
import { requestEndRun } from '../run-requests/end-run.js';
import { clearAllHandlers } from '../run-requests/registry.js';
import { useInputMode } from './use-input-mode.js';
import { useRunContinue } from './use-run-continue.js';
import { useRunLoop, type RunWorkflowFn } from './use-run-loop.js';

type Prepared = ReturnType<typeof makePreparedExecution>;

function Harness({ prepared, engine }: { prepared: Prepared; engine: RunWorkflowFn }) {
  const inputMode = useInputMode();
  const continuation = useRunContinue({ prepared, inputMode });
  useRunLoop({ prepared, inputMode, continuation, runWorkflow: engine });
  return <Text>{inputMode.mode}</Text>;
}

describe('a message typed while End run settles', () => {
  let projectDir = '';
  let mounted: ReturnType<typeof renderFeature> | undefined;
  let releaseSink = () => {};

  beforeEach(() => {
    projectDir = createTempDir('queue-receipt-after-close-');
    execFileSync('git', ['init', projectDir], { stdio: 'ignore' });
    resetAllStores();
    configStore.__testReset({ projectDir });
    clearAllHandlers();
    releaseSink = installDiagnosticSink(() => {});
  });

  afterEach(async () => {
    mounted?.unmount();
    mounted = undefined;
    await killAllProcesses();
    releaseSink();
    clearAllHandlers();
    resetAllStores();
    cleanupTempDir(projectDir);
  });

  it('gets no receipt when the queue takes it after the run closed', async () => {
    const state = transition(
      { ...createInitialState('receipt fixture'), ...RUN_CREW },
      { type: 'START' },
    );
    const ref = { projectDir, sessionId: 'receipt-session' };
    ensureSessionDir(projectDir, ref.sessionId);
    saveState(ref, state);
    const prepared = makePreparedExecution({
      projectDir,
      sessionId: ref.sessionId,
      feature: state.feature,
      resumeState: state,
      active: reactivateExistingSession(ref),
      config: makeConfig(),
    });
    const cleanup = Promise.withResolvers<void>();
    // The engine holds its call until the stop aborts it, then saves the cut step and returns.
    const engine = vi.fn<RunWorkflowFn>(async (options) => {
      await new Promise<void>((resolve) => {
        if (options.signal?.aborted) resolve();
        else options.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      await cleanup.promise;
      const saved = loadState(ref);
      if (saved === null) throw new Error('missing fixture state');
      const cut = transitionAndSave(ref, saved, {
        type: 'INTERRUPT_STEP',
        step: resumeStep(saved, false),
        source: 'user',
        cut: 'mid-step',
      });
      return finalizeEndedRun({ ref, active: options.prepared.session.active, state: cut });
    });
    routerStore.init({
      screen: 'workflow',
      run: makeRunRecord({ ref }),
      execution: { kind: 'local', prepared },
    });
    mounted = renderFeature(<Harness prepared={prepared} engine={engine} />);
    await vi.waitFor(() => expect(engine).toHaveBeenCalledTimes(1));
    runViewStore.__testReset({
      phase: 'implementing',
      messageReader: { seat: 'build', taskId: 'T001', timing: 'ends' },
    });
    controlsStore.setInputMode('normal');

    expect(requestEndRun()).toBe(true);
    await vi.waitFor(() => expect(stopStore.get().phase).toBe('settling'));

    // The queue takes the message only once the close has saved, as a serialized save holds it.
    const taken = Promise.withResolvers<QueueSubmissionResult>();
    const typed = createReviewInputHandler(makeInputMode('normal'), {
      openExternalEditor: async () => {},
      enqueue: () => taken.promise,
    }).handleInput(plainUserMessage('also fix the typo'));
    cleanup.resolve();
    await vi.waitFor(() => expect(stopStore.get().phase).toBe('ended'));
    expect(routerStore.get()).toMatchObject({
      execution: { kind: 'at-rest' },
      run: { status: { kind: 'closed', as: 'ended' } },
    });
    taken.resolve({ status: 'accepted', messageId: 'm-1' });
    await typed;

    expect(feedbackStore.get().message).toBeNull();
  });
});
