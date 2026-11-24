import { afterEach, expect, it, onTestFinished } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { messageReader, queuedUserMessage } from '../../core/queue/state.js';
import { taskId } from '../../core/schemas/task.js';
import { plainUserMessage } from '../../core/types/user-input.js';
import { WORKFLOW_USER_CANCELLED_ABORT_REASON } from '../../engine/events/workflow-cancel.js';
import { buildReviewFailedRecoveryIssue } from '../../engine/orchestrator/recovery/builders/review-failed.js';
import { configStore } from '../../stores/project/config.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { hydrateFromState } from '../../stores/workflow/actions/hydrate.js';
import { runViewStore } from '../../stores/workflow/run-view.js';
import { InputFooter } from './components/input-footer.js';
import type { QuestionAnswer } from './hooks/use-input-mode.js';
import { createRecoveryDriver } from './recovery/driver.js';

afterEach(resetAllStores);

it('review F1: the queued count follows a move of REVIEW to None while the halt panel waits', async () => {
  const projectDir = createTempDir('rr-fxpr-b-f1');
  onTestFinished(() => cleanupTempDir(projectDir));
  terminalSizeStore.__testReset({ cols: 120, rows: 24, isSmall: false });
  const config = makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } });
  configStore.__testReset({ projectDir, config });
  const issue = buildReviewFailedRecoveryIssue({
    blocking: 1,
    phase: 'implementing',
    createdAt: '2026-11-09T00:00:00.000Z',
  });
  const state = makeImplState(
    [makeTask({ id: 'T001', status: 'done' }), makeTask({ id: 'T002', status: 'pending' })],
    {
      currentTaskIndex: 1,
      pendingScheduledReview: { afterTaskId: taskId('T001') },
      pendingRecovery: issue,
      messageQueue: [queuedUserMessage(plainUserMessage('Keep it small'), 'implementing')],
    },
  );
  hydrateFromState(state, false);
  const ui = renderFeature(<InputFooter />);
  onTestFinished(ui.unmount);
  await flushEffects();
  expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('1 queued for REVIEW');

  const prepared = makePreparedExecution({
    projectDir,
    sessionId: 'rr-fxpr-b-f1',
    feature: 'review move',
    config,
    resumeState: state,
  });
  const wait = Promise.withResolvers<QuestionAnswer>();
  const asked = Promise.withResolvers<void>();
  const answered = createRecoveryDriver({
    prepared,
    configOfRun: prepared.sourceConfig,
    inputMode: {
      mode: 'question',
      hint: '',
      questionEpoch: 0,
      setReviewMode: async () => ({ approved: false }),
      setQuestionMode: () => {
        asked.resolve();
        return wait.promise;
      },
      resolve: () => {},
      resetMode: () => {},
    },
    abortedRef: { current: false },
    retentionNoticeHandled: { current: true },
    sink: () => {},
    setInlineResume: () => {},
  })({ state, controller: new AbortController(), republishPrompt: false }).catch(
    (err: unknown) => err,
  );
  onTestFinished(() => wait.reject(WORKFLOW_USER_CANCELLED_ABORT_REASON));
  await asked.promise;

  configStore.__testReset({ projectDir, config: { ...config, reviewer: 'none' } });
  await flushEffects();

  expect(runViewStore.get().reviewNone).toBe(true);
  const frame = stripAnsiStyles(ui.lastFrame() ?? '');
  expect(frame).toContain('1 queued for BUILD on T002');
  expect(frame).not.toContain('for REVIEW');
  expect(runViewStore.get().messageReader).toEqual(messageReader(state, true));

  wait.reject(WORKFLOW_USER_CANCELLED_ABORT_REASON);
  expect(await answered).toBe(WORKFLOW_USER_CANCELLED_ABORT_REASON);
});
