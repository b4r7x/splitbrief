import { createStore, storeBase } from '../create.js';
import {
  createDraftDocument,
  normalizeDraftDocument,
  normalizeRestoredDraft,
} from '../../core/composer/document.js';
import type { Screen } from '../../core/navigation/types.js';
import type { DraftDocument, DraftPart } from '../../core/schemas/draft-document.js';

export interface InputHistoryState {
  entries: DraftDocument[];
  workflowEntries: DraftDocument[];
}

export const MAX_INPUT_HISTORY = 50;

const initial: InputHistoryState = { entries: [], workflowEntries: [] };

const store = createStore<InputHistoryState>(initial);
const submissionListeners = new Set<(document: DraftDocument) => void>();

export interface InputHistorySubmissionOptions {
  currentScreen: Screen;
}

export interface InputHistoryEntriesOptions {
  currentScreen: Screen;
}

export function draftDocumentText(document: DraftDocument): string {
  return document.parts.map((part) => (part.kind === 'text' ? part.text : '')).join('');
}

function isBlankDocument(document: DraftDocument): boolean {
  return document.parts.every((part) => part.kind === 'text' && part.text.trim() === '');
}

function isSamePart(a: DraftPart, b: DraftPart): boolean {
  if (a.kind === 'text' || b.kind === 'text') {
    return a.kind === 'text' && b.kind === 'text' && a.text === b.text;
  }
  return (
    a.attachment.id === b.attachment.id &&
    a.attachment.path === b.attachment.path &&
    a.attachment.mimeType === b.attachment.mimeType &&
    a.attachment.sizeBytes === b.attachment.sizeBytes
  );
}

function isSameDocument(a: DraftDocument, b: DraftDocument): boolean {
  if (a.parts.length !== b.parts.length) return false;
  return a.parts.every((part, index) => {
    const other = b.parts[index];
    return other !== undefined && isSamePart(part, other);
  });
}

export function normalizeInputHistoryEntries(entries: readonly DraftDocument[]): DraftDocument[] {
  const deduped: DraftDocument[] = [];
  for (const entry of entries) {
    const document = normalizeRestoredDraft(entry);
    if (isBlankDocument(document)) continue;
    if (deduped.some((kept) => isSameDocument(kept, document))) continue;
    deduped.push(document);
    if (deduped.length >= MAX_INPUT_HISTORY) break;
  }
  return deduped;
}

function putEntry(
  entries: readonly DraftDocument[],
  document: DraftDocument,
): DraftDocument[] | null {
  const first = entries[0];
  if (first !== undefined && isSameDocument(first, document)) return null;
  return [document, ...entries.filter((entry) => !isSameDocument(entry, document))].slice(
    0,
    MAX_INPUT_HISTORY,
  );
}

function pushDocumentSubmission(
  document: DraftDocument,
  opts: InputHistorySubmissionOptions,
): void {
  const normalized = normalizeDraftDocument(document);
  if (isBlankDocument(normalized)) return;

  const state = store.get();
  const entries = putEntry(state.entries, normalized);
  const workflowEntries =
    opts.currentScreen === 'home'
      ? state.workflowEntries
      : (putEntry(state.workflowEntries, normalized) ?? state.workflowEntries);

  if (entries === null && workflowEntries === state.workflowEntries) return;
  store.set({ entries: entries ?? state.entries, workflowEntries });
  if (entries !== null) {
    for (const listener of submissionListeners) listener(normalized);
  }
}

function subscribeToSubmissions(listener: (document: DraftDocument) => void): () => void {
  submissionListeners.add(listener);
  return () => {
    submissionListeners.delete(listener);
  };
}

function hydrate(entries: readonly (string | DraftDocument)[]): void {
  store.set({
    entries: normalizeInputHistoryEntries(
      entries.map((entry) =>
        typeof entry === 'string' ? createDraftDocument(entry.trim()) : entry,
      ),
    ),
    workflowEntries: [],
  });
}

export function getInputHistoryDocuments(
  state: InputHistoryState,
  opts: InputHistoryEntriesOptions,
): DraftDocument[] {
  if (opts.currentScreen === 'home') return state.entries;
  return normalizeInputHistoryEntries([...state.workflowEntries, ...state.entries]);
}

export const inputHistoryStore = {
  ...storeBase(store),
  pushDocumentSubmission,
  subscribeToSubmissions,
  hydrate,
};
