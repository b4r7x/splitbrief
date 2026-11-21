import { createStore, storeBase } from '../create.js';

export type ReviewSource =
  | Readonly<{ kind: 'file'; filePath: string }>
  | Readonly<{ kind: 'artifact'; text: string }>;

export interface ReviewState {
  source: ReviewSource | null;
  filePath: string | null;
  scrollOffset: number;
  renderedLineCount: number;
  /** The protected operations approving the plan card confirms in advance. */
  confirms: readonly string[];
  loadError: string | null;
  ownerToken: number;
}

const initial: ReviewState = {
  source: null,
  filePath: null,
  scrollOffset: 0,
  renderedLineCount: 0,
  confirms: [],
  loadError: null,
  ownerToken: 0,
};

const store = createStore<ReviewState>(initial);

let nextOwnerToken = 1;

function setReviewFile(path: string | null, renderedLineCount?: number): number {
  return setReviewSource(
    path === null ? null : { kind: 'file', filePath: path },
    renderedLineCount,
  );
}

function setReviewArtifact(text: string): number {
  return setReviewSource({ kind: 'artifact', text });
}

function setReviewSource(source: ReviewSource | null, renderedLineCount?: number): number {
  const ownerToken = nextOwnerToken++;
  store.set((s) =>
    sameReviewSource(s.source, source)
      ? { ...s, ownerToken }
      : {
          ...s,
          source: copyReviewSource(source),
          filePath: reviewSourceFilePath(source),
          scrollOffset: 0,
          renderedLineCount: renderedLineCount ?? 0,
          confirms: [],
          loadError: null,
          ownerToken,
        },
  );
  return ownerToken;
}

function sameReviewSource(left: ReviewSource | null, right: ReviewSource | null): boolean {
  if (left === null || right === null) return left === right;
  if (left.kind === 'file') {
    return right.kind === 'file' && left.filePath === right.filePath;
  }
  return right.kind === 'artifact' && left.text === right.text;
}

function copyReviewSource(source: ReviewSource | null): ReviewSource | null {
  if (source === null) return null;
  return source.kind === 'file'
    ? { kind: 'file', filePath: source.filePath }
    : { kind: 'artifact', text: source.text };
}

function reviewSourceFilePath(source: ReviewSource | null): string | null {
  return source?.kind === 'file' ? source.filePath : null;
}

function setScrollOffset(offset: number) {
  store.set((s) => (s.scrollOffset === offset ? s : { ...s, scrollOffset: offset }));
}

function setRenderedLineCount(count: number) {
  store.set((s) => (s.renderedLineCount === count ? s : { ...s, renderedLineCount: count }));
}

function setConfirms(confirms: readonly string[]) {
  store.set((s) => ({ ...s, confirms }));
}

function setLoadError(loadError: string | null) {
  store.set((s) => (s.loadError === loadError ? s : { ...s, loadError }));
}

function clearReview() {
  store.set((s) => (s.source === null ? s : initial));
}

function clearReviewIfOwner(ownerToken: number) {
  if (store.get().ownerToken !== ownerToken) return;
  clearReview();
}

export const reviewStore = {
  ...storeBase(store),
  setReviewFile,
  setReviewArtifact,
  setScrollOffset,
  setRenderedLineCount,
  setConfirms,
  setLoadError,
  clearReview,
  clearReviewIfOwner,
};
