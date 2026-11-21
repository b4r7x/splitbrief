import type { TriageInput, TriageResult } from '../../../../core/schemas/review/verdict.js';
import type { WorkflowState } from '../../../../core/schemas/workflow/state.js';
import { stuckConsult, stuckTarget } from '../../../../core/review/stuck.js';
import {
  consultAnswerCorrection,
  consultQuestion,
  consultReplyAnswer,
} from '../../consult/ask-user.js';
import { askOperator } from '../../planning/call-loop.js';
import { recordBriefCorrection } from '../../state-ops/corrections.js';
import { transitionAndSave } from '../../state-ops/transition.js';
import { rebaseOnPersistedWorkflowState } from '../../state-ops/head.js';
import { recordUserMessage } from '../../transcript/user-message.js';
import type { WorkflowContext, OrchestratorCallbacks } from '../../types.js';
import { haltFailedReview } from './halts.js';

/**
 * The question a review answer asks you: it waits in the triage queue, and your answer joins the
 * triage inputs as `A<n>` for the review to judge again. A question without an answer or a default halts the review.
 */
export async function followReviewQuestion(args: {
  wctx: WorkflowContext;
  state: WorkflowState;
  setTrackedState: (s: WorkflowState) => void;
  callbacks: OrchestratorCallbacks;
  candidate: Record<string, string> | undefined;
  ask: NonNullable<TriageResult['ask']>;
  inputs: readonly TriageInput[];
  blocking: number;
  redInputs: readonly TriageInput[];
}): Promise<Readonly<{ state: WorkflowState; next: 'stop' | 'review' }>> {
  const { wctx, state: reviewed, setTrackedState, inputs, ask } = args;
  const text = ask.question;
  const judged = reviewed.review;
  const target = judged === undefined ? undefined : stuckTarget(reviewed, judged.judges);
  const plannerAnswer =
    target === undefined || judged === undefined
      ? undefined
      : stuckConsult(reviewed, target, judged.at)?.answer.answer;
  const matchingAnswer =
    plannerAnswer?.action === 'ask-user' && plannerAnswer.question === text
      ? plannerAnswer
      : undefined;
  const choices = ask.choices ?? matchingAnswer?.choices ?? undefined;
  const defaultChoice = ask.default ?? matchingAnswer?.default ?? undefined;
  const savedAsk = {
    ...ask,
    ...(choices !== undefined && { choices }),
    ...(defaultChoice !== undefined && { default: defaultChoice }),
  };
  let state = transitionAndSave(wctx, reviewed, {
    type: 'QUEUE_TRIAGE',
    inputs: [...inputs],
    question: savedAsk,
  });
  setTrackedState(state);
  const question = consultQuestion('review-ask', text, savedAsk);
  const asking = await askOperator({ ...wctx, callbacks: args.callbacks }, state, {
    call: 'plan',
    text,
    questions: [question],
    answers: [],
    answered: false,
  });
  state = asking.state;
  const reply = asking.reply;
  if (reply === undefined && question.default === undefined) {
    state = await haltFailedReview({
      wctx,
      state,
      setTrackedState,
      candidate: args.candidate,
      blocking: args.blocking,
      redInputs: args.redInputs,
      question: text,
    });
    return { state, next: 'stop' };
  }
  const answered = consultReplyAnswer(question, reply);
  if (target !== undefined && matchingAnswer !== undefined) {
    state = recordBriefCorrection(wctx, state, target.id, consultAnswerCorrection(answered.qa));
  }
  state = transitionAndSave(wctx, state, {
    type: 'QUEUE_TRIAGE',
    inputs: [
      ...inputs,
      {
        id: `A${inputs.length + 1}`,
        kind: 'answer',
        source: 'user',
        text: answered.message.text,
        file: null,
      },
    ],
  });
  recordUserMessage({ ...wctx, phase: state.phase }, answered.message, {
    qa: answered.qa,
    answerIndex: (state.userAnswers?.length ?? 0) - 1,
  });
  state = rebaseOnPersistedWorkflowState(wctx, state);
  setTrackedState(state);
  return { state, next: 'review' };
}
