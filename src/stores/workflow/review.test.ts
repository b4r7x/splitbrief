import { afterEach, describe, expect, it } from 'vitest';
import { reviewStore } from './review.js';

afterEach(() => {
  reviewStore.reset();
});

describe('reviewStore document state', () => {
  it('preserves scrolling, confirms and load errors when the same source is reclaimed', () => {
    reviewStore.setReviewFile('specs/001/spec.md', 42);
    reviewStore.setScrollOffset(12);
    reviewStore.setConfirms(['install dependencies']);
    reviewStore.setLoadError('Failed to read spec.md');

    reviewStore.setReviewFile('specs/001/spec.md');

    expect(reviewStore.get()).toMatchObject({
      source: { kind: 'file', filePath: 'specs/001/spec.md' },
      scrollOffset: 12,
      renderedLineCount: 42,
      confirms: ['install dependencies'],
      loadError: 'Failed to read spec.md',
    });
  });

  it('resets document state when switching from a file to an artifact', () => {
    reviewStore.setReviewFile('specs/001/spec.md');
    reviewStore.setRenderedLineCount(42);
    reviewStore.setScrollOffset(12);
    reviewStore.setConfirms(['install dependencies']);
    reviewStore.setLoadError('Failed to read spec.md');

    const ownerToken = reviewStore.setReviewArtifact('Artifact to review');

    expect(reviewStore.get()).toMatchObject({
      source: { kind: 'artifact', text: 'Artifact to review' },
      filePath: null,
      scrollOffset: 0,
      renderedLineCount: 0,
      confirms: [],
      loadError: null,
      ownerToken,
    });
  });
});

describe('reviewStore owner token', () => {
  it('clears the review when the completing owner still owns the session', () => {
    const owner = reviewStore.setReviewFile('specs/001/spec.md');

    reviewStore.clearReviewIfOwner(owner);

    expect(reviewStore.get().filePath).toBeNull();
  });

  it('does not clear a re-claimed review when a superseded owner completes', () => {
    // Mirrors IPC re-delivery: a stale handler resumes after the same prompt was re-claimed.
    const stale = reviewStore.setReviewFile('specs/001/spec.md');
    const live = reviewStore.setReviewFile('specs/001/spec.md');
    expect(stale).not.toBe(live);

    reviewStore.clearReviewIfOwner(stale);
    expect(reviewStore.get().filePath).toBe('specs/001/spec.md');

    reviewStore.clearReviewIfOwner(live);
    expect(reviewStore.get().filePath).toBeNull();
  });
});
