import {
  draftLength,
  normalizeDraftDocument,
  replaceDraftRange,
} from '../../core/composer/document.js';
import type { DraftDocument } from '../../core/schemas/draft-document.js';
import type { InputAtom } from '../input/atoms.js';

export const PASTE_LINE_THRESHOLD = 4;

/** A collapsed paste: a span of the document the box shows as one marker. The text stays put. */
interface DraftFold {
  id: string;
  start: number;
  end: number;
  lineCount: number;
}

interface DraftRun {
  viewStart: number;
  viewEnd: number;
  draftStart: number;
  draftEnd: number;
  text: string;
  atom: boolean;
}

export interface DraftView {
  text: string;
  atoms: InputAtom[];
  runs: DraftRun[];
}

// The image number matches the attachment in the submission legend.
function imageAtomLabel(index: number): string {
  return `[image #${index + 1}]`;
}

function pasteAtomLabel(index: number, lineCount: number): string {
  return `[Pasted #${index + 1} +${lineCount} lines]`;
}

export function pasteLineCount(text: string): number {
  return text.length === 0 ? 0 : text.split('\n').length;
}

export function buildDraftView(
  document: DraftDocument,
  folds: readonly DraftFold[] = [],
): DraftView {
  const view: DraftView = { text: '', atoms: [], runs: [] };
  let draftOffset = 0;
  let imageIndex = 0;
  let foldIndex = 0;

  const push = (text: string, draftStart: number, draftEnd: number, atom: boolean) => {
    const viewStart = view.text.length;
    view.text += text;
    view.runs.push({ viewStart, viewEnd: view.text.length, draftStart, draftEnd, text, atom });
    if (atom) view.atoms.push({ start: viewStart, end: view.text.length });
  };

  for (const part of document.parts) {
    if (part.kind === 'image') {
      push(imageAtomLabel(imageIndex), draftOffset, draftOffset + 1, true);
      imageIndex += 1;
      draftOffset += 1;
      continue;
    }
    const codePoints = Array.from(part.text);
    const partEnd = draftOffset + codePoints.length;
    let cursor = draftOffset;
    while (cursor < partEnd) {
      const fold = folds.find((entry) => entry.start === cursor && entry.end <= partEnd);
      if (fold !== undefined) {
        push(pasteAtomLabel(foldIndex, fold.lineCount), fold.start, fold.end, true);
        foldIndex += 1;
        cursor = fold.end;
        continue;
      }
      const next = folds.find((entry) => entry.start > cursor && entry.start < partEnd);
      const until = next?.start ?? partEnd;
      push(
        codePoints.slice(cursor - draftOffset, until - draftOffset).join(''),
        cursor,
        until,
        false,
      );
      cursor = until;
    }
    draftOffset = partEnd;
  }
  return view;
}

/** Where a box offset lands in the document. Atoms are whole, so a boundary is never interpolated. */
export function draftOffsetAt(view: DraftView, index: number): number {
  for (const run of view.runs) {
    if (index >= run.viewEnd) continue;
    if (index <= run.viewStart) return run.draftStart;
    if (run.atom) {
      return index - run.viewStart < run.viewEnd - index ? run.draftStart : run.draftEnd;
    }
    return run.draftStart + Array.from(run.text.slice(0, index - run.viewStart)).length;
  }
  return view.runs.at(-1)?.draftEnd ?? 0;
}

export function viewOffsetOf(view: DraftView, draftOffset: number): number {
  for (const run of view.runs) {
    if (draftOffset >= run.draftEnd) continue;
    if (draftOffset <= run.draftStart) return run.viewStart;
    if (run.atom) return run.viewEnd;
    return (
      run.viewStart +
      Array.from(run.text)
        .slice(0, draftOffset - run.draftStart)
        .join('').length
    );
  }
  return view.text.length;
}

/** Trailing and leading whitespace is typing residue, not content; images keep their place. */
export function trimDraftDocument(document: DraftDocument): DraftDocument {
  const parts = [...document.parts];
  const first = parts[0];
  if (first?.kind === 'text') parts[0] = { kind: 'text', text: first.text.replace(/^\s+/, '') };
  const last = parts.at(-1);
  if (last?.kind === 'text') {
    parts[parts.length - 1] = { kind: 'text', text: last.text.replace(/\s+$/, '') };
  }
  return normalizeDraftDocument({ version: 1, parts });
}

/** A draft of spaces is as blank as an empty one: what the submission would carry is nothing. */
export function isBlankDraft(document: DraftDocument): boolean {
  return trimDraftDocument(document).parts.length === 0;
}

export function shiftFolds(
  folds: readonly DraftFold[],
  range: { start: number; end: number },
  delta: number,
): DraftFold[] {
  const kept: DraftFold[] = [];
  for (const fold of folds) {
    if (range.end <= fold.start) {
      kept.push({ ...fold, start: fold.start + delta, end: fold.end + delta });
      continue;
    }
    // An edit that reaches into a fold takes all of it: the box never shows half a marker.
    if (range.start >= fold.end) kept.push(fold);
  }
  return kept;
}

export interface DraftState {
  document: DraftDocument;
  folds: DraftFold[];
}

/** The draft a command stands in front of, and the command as it was filled in. */
export interface DraftHold {
  draft: DraftState;
  front: DraftDocument;
}

/** `front` on its own line above `back`, folds kept; either one alone when the other is empty. */
export function joinDrafts(front: DraftState, back: DraftState): DraftState {
  if (draftLength(front.document) === 0) return back;
  if (draftLength(back.document) === 0) return front;
  const joint = [...front.document.parts, { kind: 'text' as const, text: '\n' }];
  const next = replaceDraftRange(back.document, { start: 0, end: 0 }, joint);
  const folds = shiftFolds(back.folds, { start: 0, end: 0 }, next.caret);
  return { document: next.document, folds: [...front.folds, ...folds] };
}
