import { renderThroughFilteredStdin } from '#testing/helpers/filtered-stdin-harness.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { useLayoutEffect } from 'react';
import { afterEach, expect, it, onTestFinished } from 'vitest';
import { useRuntimeCommands } from '../../../app/command-context.js';
import { Composer } from '../../../components/composer/view.js';
import type { PlannerConversation } from '../../../core/schemas/workflow/state.js';
import { plainUserMessage } from '../../../core/types/user-input.js';
import { WORKFLOW_USER_CANCELLED_ABORT_REASON } from '../../../engine/events/workflow-cancel.js';
import { questionPromptStore } from '../../../stores/prompts/question.js';
import { composerDraftStore } from '../../../stores/ui/composer-draft.js';
import { composerLiveStore } from '../../../stores/ui/composer-live.js';
import { controlsStore } from '../../../stores/ui/controls.js';
import { feedbackStore } from '../../../stores/ui/feedback.js';
import { addEvent } from '../../../stores/workflow/actions/event.js';
import { lifecycleStore } from '../../../stores/workflow/lifecycle/state.js';
import { runViewStore } from '../../../stores/workflow/run-view.js';
import { createReviewInputHandler } from '../review-gate/input-handler.js';
import { buildPromptCallbacks } from '../run-loop/prompt-callbacks.js';
import { setQueueHandler } from '../run-requests/registry.js';
import { plainAnswer, type UseInputModeResult, useInputMode } from './use-input-mode.js';

const ANSWER = 'Use the existing adapter';
const PLANNER_REPLY: PlannerConversation = {
  call: 'plan',
  text: 'Which adapter should I use?',
  questions: [],
  answers: [],
  answered: false,
};

afterEach(() => {
  setQueueHandler(null);
  resetAllStores();
});

function Probe({
  onCommit,
  onSubmit,
}: {
  onCommit: (input: UseInputModeResult) => void;
  onSubmit: (input: UseInputModeResult, text: string) => void;
}) {
  const inputMode = useInputMode();
  const router = createReviewInputHandler(inputMode);
  const { commands, handleRuntimeCommand } = useRuntimeCommands({
    exit: () => {},
    phase: 'planning',
  });
  useLayoutEffect(() => onCommit(inputMode));
  return (
    <Composer
      currentScreen="workflow"
      mode={inputMode.mode}
      hint={inputMode.hint}
      questionEpoch={inputMode.questionEpoch}
      commands={commands}
      onRuntimeCommand={(raw) => handleRuntimeCommand(raw, 'workflow')}
      onSubmit={(submission) => {
        composerLiveStore.setDraft(submission.document);
        onSubmit(inputMode, submission.message.displayText);
        void router.handleInput(submission.message);
      }}
    />
  );
}

async function submitQuestion(afterCommit: boolean) {
  resetAllStores();
  runViewStore.__testReset({ phase: 'planning' });
  lifecycleStore.__testReset({ status: 'running' });
  const order: string[] = [];
  const answers: (string | undefined)[] = [];
  const queue: string[] = [];
  let committed: UseInputModeResult | undefined;
  let settled = false;
  setQueueHandler((message, phase) => {
    queue.push(message.displayText);
    order.push(`queued ${phase}`);
    return { status: 'accepted', messageId: 'probe-message' };
  });
  const ui = renderThroughFilteredStdin(
    <Probe
      onCommit={(input) => {
        if (input.mode !== committed?.mode) order.push(`commit ${input.mode}`);
        committed = input;
      }}
      onSubmit={(input, text) => {
        order.push(`submit ${input.mode} / ${controlsStore.get().inputMode} / ${text}`);
      }}
    />,
  );
  const sendEnter = () => {
    order.push('terminal Enter');
    ui.pressBytes('\r');
  };
  const off = controlsStore.subscribe(() => {
    const mode = controlsStore.get().inputMode;
    order.push(`store ${mode}`);
    if (!afterCommit && mode === 'question') sendEnter();
  });
  try {
    await ui.settled();
    ui.pressBytes(ANSWER);
    await ui.settled();
    expect(composerLiveStore.get().text).toBe(ANSWER);
    if (committed === undefined) throw new Error('The composer did not mount');
    const { onPlannerReply } = buildPromptCallbacks({
      inputMode: committed,
      abortedRef: { current: false },
      controller: new AbortController(),
    });
    if (onPlannerReply === undefined) throw new Error('The planner reply callback is missing');
    const turnsBeforeEnter = ui.turns();

    order.push('planner reply');
    void onPlannerReply(PLANNER_REPLY).then((answer) => {
      settled = true;
      const message = answer && ('message' in answer ? answer.message : answer);
      answers.push(message?.displayText);
      order.push(`settled ${message?.displayText}`);
    });
    if (afterCommit) {
      await ui.settled();
      expect(committed.mode).toBe('question');
      sendEnter();
    }
    await ui.settled();

    return {
      order: [...order],
      settled,
      answers: [...answers],
      draft: composerLiveStore.get().text,
      draftRequest: composerDraftStore.get().request,
      queue,
      notice: feedbackStore.get(),
      enterTurns: ui.turns() - turnsBeforeEnter,
    };
  } finally {
    off();
    ui.unmount();
  }
}

it('a submit after the question opens and before React commits answers that question once', async () => {
  const early = await submitQuestion(false);
  const control = await submitQuestion(true);

  expect(early.order).toContain(`submit normal / question / ${ANSWER}`);
  expect(control.order).toContain(`submit question / question / ${ANSWER}`);
  for (const result of [control, early]) {
    expect(result.enterTurns).toBe(1);
    expect(result.settled).toBe(true);
    expect(result.answers).toEqual([ANSWER]);
    expect(result.draft).toBe('');
    expect(result.draftRequest).toBeNull();
    expect(result.queue).toEqual([]);
    expect(result.notice.message).toBeNull();
  }
});

async function mountComposer(text = ANSWER) {
  resetAllStores();
  runViewStore.__testReset({ phase: 'planning' });
  lifecycleStore.__testReset({ status: 'running' });
  let committed: UseInputModeResult | undefined;
  const ui = renderThroughFilteredStdin(
    <Probe
      onCommit={(input) => {
        committed = input;
      }}
      onSubmit={() => {}}
    />,
  );
  onTestFinished(ui.unmount);
  await ui.settled();
  if (committed === undefined) throw new Error('The composer did not mount');
  await press(text);
  expect(composerLiveStore.get().text).toBe(text);

  async function press(bytes: string) {
    ui.pressBytes(bytes);
    await ui.settled();
  }
  return { ui, input: committed, press };
}

it('submits an ordinary answer after the question commits', async () => {
  const { ui, input, press } = await mountComposer();
  const answers: unknown[] = [];
  void input.setQuestionMode('Which adapter?').then((answer) => answers.push(answer));
  await ui.settled();
  await press('\r');
  expect(answers).toEqual([plainAnswer(ANSWER)]);
  expect(composerLiveStore.get().text).toBe('');
});

it('uses /steer to resume an interrupted question before resolving the answer', async () => {
  const { ui, input, press } = await mountComposer(`/steer ${ANSWER}`);
  lifecycleStore.__testReset({ status: 'interrupted' });
  const answer = input.setQuestionMode('Continue with which adapter?');
  await ui.settled();
  const whenClosed: string[] = [];
  const off = controlsStore.subscribe(() => {
    if (controlsStore.get().inputMode === 'normal') {
      whenClosed.push(lifecycleStore.get().status);
    }
  });
  try {
    await press('\r');
    await expect(answer).resolves.toEqual(plainAnswer(ANSWER));
    expect(whenClosed).toEqual(['running']);
  } finally {
    off();
  }
});

it.each([
  { text: 'approve', result: { approved: true } },
  {
    text: `revise ${ANSWER}`,
    result: { approved: false, action: 'revise', message: plainUserMessage(ANSWER) },
  },
])('routes review input $text after the gate opens', async ({ text, result }) => {
  const { ui, input, press } = await mountComposer('');
  const approvals: unknown[] = [];
  void input.setReviewMode('Review the plan').then((review) => approvals.push(review));
  await ui.settled();
  await press(text);
  await press('\r');
  expect(approvals).toEqual([result]);
});

it('queues ordinary input while no question or review waits', async () => {
  const { press } = await mountComposer();
  addEvent({ type: 'queue_reader', ts: 1, phase: 'planning', seat: 'plan' });
  const queue: string[] = [];
  setQueueHandler((message) => {
    queue.push(message.displayText);
    return { status: 'accepted', messageId: 'queued-instruction' };
  });
  await press('\r');
  expect(queue).toEqual([ANSWER]);
  expect(composerLiveStore.get().text).toBe('');
  expect(feedbackStore.get().message).toContain('Queued for PLAN');
});

it('settles a superseded question without sending it the new answer', async () => {
  const { ui, input, press } = await mountComposer('');
  const first = input.setQuestionMode('First question');
  await expect.poll(ui.lastFrame).toContain('First question');
  await press('Use a different adapter');
  expect(composerLiveStore.get().text).toBe('Use a different adapter');

  const next = input.setQuestionMode('Second question');
  await expect(first).resolves.toEqual(plainAnswer(''));
  await expect.poll(ui.lastFrame).toContain('Second question');
  expect(composerLiveStore.get().text).toBe('');
  await press(ANSWER);
  await press('\r');
  await expect(next).resolves.toEqual(plainAnswer(ANSWER));
});

it('keeps the pending question after a review answer of the wrong type', async () => {
  const { ui, input, press } = await mountComposer();
  const answer = input.setQuestionMode('Which adapter?');
  await ui.settled();
  input.resolve({ approved: true });
  expect(controlsStore.get().inputMode).toBe('question');
  expect(questionPromptStore.get().hint).toBe('Which adapter?');
  await press('\r');
  await expect(answer).resolves.toEqual(plainAnswer(ANSWER));
});

it('rejects a pending question when the run resets', async () => {
  const { ui, input } = await mountComposer();
  const reasons: unknown[] = [];
  void input.setQuestionMode('Which adapter?').catch((reason: unknown) => reasons.push(reason));
  await ui.settled();
  input.resetMode();
  await ui.settled();
  expect(reasons).toEqual([WORKFLOW_USER_CANCELLED_ABORT_REASON]);
  expect(controlsStore.get().inputMode).toBe('normal');
  expect(questionPromptStore.get().hint).toBeNull();
  expect(composerLiveStore.get().text).toBe(ANSWER);
});

it('settles a pending question without words when the screen unmounts', async () => {
  const { ui, input } = await mountComposer();
  const answers: unknown[] = [];
  void input.setQuestionMode('Which adapter?').then((answer) => answers.push(answer));
  await ui.settled();
  ui.unmount();
  await ui.settled();
  expect(answers).toEqual([plainAnswer('')]);
  expect(controlsStore.get().inputMode).toBe('normal');
  expect(questionPromptStore.get().hint).toBeNull();
});
