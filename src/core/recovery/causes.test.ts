import { describe, expect, it } from 'vitest';
import {
  retryExhaustedCause,
  reviewFailedCause,
  reviewFixQuestion,
  withReviewFilePointer,
} from './causes.js';

describe('retryExhaustedCause', () => {
  it('falls back to exhausted retries when neither fact is present', () => {
    expect(retryExhaustedCause({ task: 'T005' })).toBe('T005 failed');
  });
});

describe('withReviewFilePointer', () => {
  it('names the review file in a sentence of its own after a question', () => {
    expect(withReviewFilePointer(reviewFixQuestion(3))).toBe(
      '3 fix rounds used. Start another? See review.md.',
    );
  });

  it('joins the review file to a cause with no end mark', () => {
    expect(withReviewFilePointer(reviewFailedCause('Final review', 1))).toBe(
      'Final review failed with 1 blocking finding; see review.md',
    );
  });
});
