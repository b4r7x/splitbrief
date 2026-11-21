import type { StepRef, StepCut } from '../../../core/schemas/run-step.js';
import { assertNever } from '../../../utils/type-guards.js';

export const CONTINUE_KEY_HINT = '⏎ to continue';

/**
 * A step in the words the rest of the screen uses for it: a brief by id, every planner call or
 * gate as the plan, the one stage the rail shows for them.
 */
export function stepWord(step: StepRef): string {
  switch (step.kind) {
    case 'planner':
    case 'gate':
      return 'the plan';
    case 'brief':
      return step.taskId;
    case 'review':
      return 'the review';
    case 'apply':
      return 'Apply';
    case 'completion':
      return 'completion';
    default:
      return assertNever(step);
  }
}

/**
 * The stop point the transcript and bylines share. A boundary can hold a brief, review
 * or run completion.
 */
export function stopPoint(step: StepRef, at: StepCut | undefined): string {
  const word = stepWord(step);
  if (
    at === 'boundary' &&
    (step.kind === 'brief' || step.kind === 'review' || step.kind === 'completion')
  ) {
    return `before ${word}`;
  }
  return `at ${word}`;
}
