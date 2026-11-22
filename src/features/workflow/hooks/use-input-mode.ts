import { useState, useRef, useEffect } from 'react';
import type { InputMode } from '../../../core/navigation/types.js';
import type { ApprovalReviewResult } from '../../../core/approval/types.js';
import { controlsStore } from '../../../stores/ui/controls.js';
import { questionPromptStore } from '../../../stores/prompts/question.js';
import { markWaitEnded, markWaitStarted } from '../../../stores/workflow/actions/wait.js';
import { markInterruptResumed } from '../../../stores/workflow/actions/resume.js';
import { lifecycleStore } from '../../../stores/workflow/lifecycle/state.js';
import { WORKFLOW_USER_CANCELLED_ABORT_REASON } from '../../../engine/events/workflow-cancel.js';
import { plainUserMessage, type UserMessageInput } from '../../../core/types/user-input.js';
import { createDraftDocument } from '../../../core/composer/document.js';
import type { DraftDocument } from '../../../core/schemas/draft-document.js';
import { setWaitingPromptHandler } from '../run-requests/registry.js';

/** A question's answer: the message the run takes, and the draft the composer sent it from. */
export interface QuestionAnswer {
  message: UserMessageInput;
  document: DraftDocument;
  /** The answer came from a menu row, not from the composer. */
  row?: true;
}

/** The answer of plain text, such as a letter picked on a menu. */
export function plainAnswer(text: string): QuestionAnswer {
  return { message: plainUserMessage(text), document: createDraftDocument(text) };
}

export interface UseInputModeResult {
  mode: InputMode;
  hint: string;
  questionEpoch: number;
  setReviewMode: (h: string) => Promise<ApprovalReviewResult>;
  setQuestionMode: (h: string) => Promise<QuestionAnswer>;
  resolve: (value: ApprovalReviewResult | QuestionAnswer) => void;
  resetMode: () => void;
}

/**
 * Answers the question that waits now. Contract: markInterruptResumed() runs before resolve(). A
 * resolve that reaches a loop still 'interrupted' is treated as superseded, and the loop asks again.
 */
export function answerWaitingQuestion(
  inputMode: Pick<UseInputModeResult, 'resolve'>,
  answer: QuestionAnswer,
): void {
  if (lifecycleStore.get().status === 'interrupted') markInterruptResumed();
  inputMode.resolve(answer);
}

export function useInputMode(): UseInputModeResult {
  const mode = controlsStore.use((state) => state.inputMode);
  const [{ hint, questionEpoch }, setPrompt] = useState({ hint: '', questionEpoch: 0 });
  const reviewResolverRef = useRef<((value: ApprovalReviewResult) => void) | null>(null);
  const questionResolverRef = useRef<((value: QuestionAnswer) => void) | null>(null);
  const questionRejectorRef = useRef<((reason: unknown) => void) | null>(null);

  const supersedePending = (): void => {
    const reviewResolver = reviewResolverRef.current;
    const questionResolver = questionResolverRef.current;
    reviewResolverRef.current = null;
    questionResolverRef.current = null;
    questionRejectorRef.current = null;
    questionPromptStore.clearHint();
    reviewResolver?.({ approved: false });
    questionResolver?.(plainAnswer(''));
  };

  const setReviewMode = (h: string): Promise<ApprovalReviewResult> => {
    supersedePending();
    return new Promise((resolve) => {
      reviewResolverRef.current = resolve;
      setPrompt((state) => ({ ...state, hint: h }));
      markWaitStarted();
      controlsStore.setInputMode('review');
    });
  };

  const setQuestionMode = (h: string): Promise<QuestionAnswer> => {
    supersedePending();
    const asked = Promise.withResolvers<QuestionAnswer>();
    questionResolverRef.current = asked.resolve;
    questionRejectorRef.current = asked.reject;
    // A steer answers the question as ⏎ on a composer draft over it does, and stops nothing.
    const closeSteer = setWaitingPromptHandler((message) =>
      answerWaitingQuestion(
        { resolve },
        { message, document: createDraftDocument(message.displayText) },
      ),
    );
    void asked.promise.then(closeSteer, closeSteer);
    questionPromptStore.setHint(h);
    setPrompt((state) => ({ hint: h, questionEpoch: state.questionEpoch + 1 }));
    markWaitStarted();
    controlsStore.setInputMode('question');
    return asked.promise;
  };

  const resolve = (value: ApprovalReviewResult | QuestionAnswer): void => {
    const currentMode = controlsStore.get().inputMode;
    if ('approved' in value) {
      const resolver = reviewResolverRef.current;
      if (currentMode !== 'review' || resolver === null) return;
      reviewResolverRef.current = null;
      resolver(value);
    } else {
      const resolver = questionResolverRef.current;
      if (currentMode !== 'question' || resolver === null) return;
      questionResolverRef.current = null;
      questionRejectorRef.current = null;
      resolver(value);
    }
    setPrompt((state) => ({ ...state, hint: '' }));
    clearWaitingMode();
  };

  // Ending a run leaves the question unanswered: resolving it with an empty string would put words
  // in the user's mouth and let the engine act on them.
  const resetMode = (): void => {
    const reviewResolver = reviewResolverRef.current;
    const questionRejector = questionRejectorRef.current;
    reviewResolverRef.current = null;
    questionResolverRef.current = null;
    questionRejectorRef.current = null;
    setPrompt((state) => ({ ...state, hint: '' }));
    clearWaitingMode();
    reviewResolver?.({ approved: false });
    questionRejector?.(WORKFLOW_USER_CANCELLED_ABORT_REASON);
  };

  useEffect(() => {
    return () => {
      reviewResolverRef.current?.({ approved: false });
      questionResolverRef.current?.(plainAnswer(''));
      reviewResolverRef.current = null;
      questionResolverRef.current = null;
      questionRejectorRef.current = null;
      clearWaitingMode();
    };
  }, []);

  return {
    mode,
    hint,
    questionEpoch,
    setReviewMode,
    setQuestionMode,
    resolve,
    resetMode,
  };
}

function clearWaitingMode(): void {
  questionPromptStore.clearHint();
  markWaitEnded();
  controlsStore.clearInputMode();
}
