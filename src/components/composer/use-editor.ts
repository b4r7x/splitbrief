import { isDeepStrictEqual } from 'node:util';
import { useEffect, useRef, useState } from 'react';
import {
  createDraftDocument,
  draftLength,
  insertDraftImage,
  replaceDraftRange,
  type DraftRange,
} from '../../core/composer/document.js';
import type { InputMode, Screen } from '../../core/navigation/types.js';
import type { Attachment } from '../../core/schemas/attachment.js';
import type { DraftDocument } from '../../core/schemas/draft-document.js';
import { isRunHeldElsewhere } from '../../core/sessions/run/record.js';
import type { SessionRef } from '../../core/types/session-ref.js';
import { routerStore, type RouteData } from '../../stores/navigation/router.js';
import { configStore } from '../../stores/project/config.js';
import { feedbackStore } from '../../stores/ui/feedback.js';
import {
  flushSessionDrafts,
  loadHomeDraft,
  loadSessionDraft,
  nameDraftsNotRemoved,
  reportDraftNotSaved,
  saveHomeDraft,
  saveSessionDraft,
} from '../../stores/ui/session-drafts.js';
import { toErrorMessage } from '../../utils/format/errors.js';
import {
  expandEditOverAtoms,
  resolveInputEdit,
  snapCaretOutOfAtoms,
  type InputEdit,
} from '../input/atoms.js';
import {
  buildDraftView,
  draftOffsetAt,
  joinDrafts,
  PASTE_LINE_THRESHOLD,
  pasteLineCount,
  shiftFolds,
  viewOffsetOf,
  type DraftHold,
  type DraftState,
  type DraftView,
} from './draft-view.js';

export function sessionDraftOwner(route: RouteData): SessionRef | null {
  if (route.screen !== 'workflow') return null;
  if (route.execution.observing === true) return null;
  if (route.execution.kind === 'at-rest' && isRunHeldElsewhere(route.run)) return null;
  return route.run.ref;
}

interface EditorState {
  /** The owner of the draft. A new owner starts the editor again, as a new composer would. */
  key: string;
  draft: DraftState;
  /** The draft a command stands in front of, and the command as it was filled in. */
  hold: DraftHold | null;
  /** A box offset; it reads through the view of the draft it lands in. */
  caret: number;
  folds: number;
  restoreError: string | null;
}

function restoreEditor(
  key: string,
  sessionRef: SessionRef | null,
  currentScreen: Screen,
  projectDir: string,
): EditorState {
  const start = (document: DraftDocument, restoreError: string | null): EditorState => ({
    key,
    draft: { document, folds: [] },
    hold: null,
    caret: buildDraftView(document).text.length,
    folds: 0,
    restoreError,
  });
  try {
    return start(
      sessionRef !== null
        ? loadSessionDraft(sessionRef)
        : currentScreen === 'home'
          ? loadHomeDraft(projectDir)
          : createDraftDocument(''),
      null,
    );
  } catch (error) {
    return start(
      createDraftDocument(''),
      `Could not restore session draft: ${toErrorMessage(error)}`,
    );
  }
}

/** The caret as the box shows it: inside the text and never inside a marker. */
function caretIn(view: DraftView, caret: number): number {
  return snapCaretOutOfAtoms(view.atoms, Math.min(caret, view.text.length), 'backward');
}

// What the box would leave if its command went: the held draft, with the edited command below
// it. A box that still reads as the command did joins nothing.
function keptDraft({ draft, hold }: Pick<EditorState, 'draft' | 'hold'>): DraftState {
  if (hold === null) return draft;
  return isDeepStrictEqual(draft.document, hold.front) ? hold.draft : joinDrafts(hold.draft, draft);
}

export interface ComposerEditor {
  key: string;
  sessionRef: SessionRef | null;
  document: DraftDocument;
  view: DraftView;
  caret: number;
  /**
   * The caret after every key read so far, as a document offset, for a read that lands after the
   * render. A document offset stays put when a marker label in front of it grows.
   */
  currentCaret: () => number;
  /** The draft the box leaves when its command goes. */
  keptDocument: () => DraftDocument;
  setCaret: (index: number) => void;
  /**
   * An edit the box made, its caret already set, and the edit in the document: the range it
   * replaced and the length it put there. `back` is true when the edit emptied the box and the held
   * draft came back in its place: the caret goes to the side the delete moves away from, so a held
   * Backspace or Delete stops at the draft's edge instead of eating into it.
   */
  applyEdit: (edit: InputEdit) => { back: boolean; range: DraftRange; inserted: number };
  /** Text put in at a document offset, as a paste is; the length it took in the document. */
  insertText: (text: string, at: number) => number;
  setText: (value: string) => boolean;
  /** A whole new draft — recall, restore, clear. Its markers belong to the draft they came from. */
  replaceDocument: (document: DraftDocument) => boolean;
  /**
   * A command in front of the draft: the draft is held, whole, and comes back the moment the box
   * is empty again, however it got there. An earlier command the box edited joins the held draft
   * on its own line.
   */
  holdDocument: (front: DraftDocument) => boolean;
  /** Text put back in front of the draft, joined on a new line, so neither one is lost. */
  prependDocument: (front: DraftDocument) => boolean;
  /** An image at a document offset, the caret by default; the length it took in the document. */
  insertImage: (attachment: Attachment, at?: number) => number;
}

/**
 * The composer's draft, its folded pastes and its caret, owned by the screen so that the screen
 * lays its body out around the rows this draft takes in the render that changes it. It restores
 * the owner's saved draft and saves each later one there.
 */
export function useComposerEditor({
  currentScreen,
  mode,
  reviewEpoch,
}: {
  currentScreen: Screen;
  mode: InputMode;
  reviewEpoch?: number | undefined;
}): ComposerEditor {
  // The session draft belongs to the workflow's own composer. The review composer is a per-owner
  // comment box: it neither restores the draft nor overwrites it with comment text, and the key
  // keeps the two apart so switching modes never carries text across.
  const ownsSessionDraft = currentScreen === 'workflow' && mode !== 'review';
  const sessionRef = routerStore.use((route) =>
    ownsSessionDraft ? sessionDraftOwner(route) : null,
  );
  const projectDir = configStore.use((state) => state.projectDir);
  const key =
    mode === 'review'
      ? `review:${reviewEpoch ?? 0}`
      : sessionRef === null
        ? `${currentScreen}:root`
        : JSON.stringify([sessionRef.projectDir, sessionRef.sessionId]);
  const [state, setState] = useState(() =>
    restoreEditor(key, sessionRef, currentScreen, projectDir),
  );
  const currentRef = useRef(state);
  let shown = state;
  if (state.key !== key) {
    shown = restoreEditor(key, sessionRef, currentScreen, projectDir);
    currentRef.current = shown;
    setState(shown);
  }

  useEffect(() => {
    if (shown.restoreError !== null) feedbackStore.setError(shown.restoreError);
  }, [shown.key]);
  useEffect(
    () => () => {
      if (sessionRef === null) return;
      try {
        flushSessionDrafts();
      } catch (error) {
        reportDraftNotSaved(error, false);
      }
      nameDraftsNotRemoved('screen');
    },
    [sessionRef?.projectDir, sessionRef?.sessionId],
  );

  const write = (next: EditorState) => {
    currentRef.current = next;
    setState(next);
  };
  // Every change of the draft goes through here: a box left empty lets the held draft back.
  const update = (
    proposed: DraftState,
    place: (view: DraftView, back: boolean) => number,
    folds = currentRef.current.folds,
  ): boolean => {
    const current = currentRef.current;
    const released = current.hold !== null && draftLength(proposed.document) === 0;
    const draft = released && current.hold !== null ? current.hold.draft : proposed;
    const back = released && draftLength(draft.document) > 0;
    const next: EditorState = {
      ...current,
      draft,
      hold: released ? null : current.hold,
      caret: place(buildDraftView(draft.document, draft.folds), back),
      folds,
    };
    if (sessionRef !== null) saveSessionDraft(sessionRef, keptDraft(next).document);
    else if (currentScreen === 'home') saveHomeDraft(projectDir, keptDraft(next).document);
    write(next);
    return back;
  };
  const toEnd = (view: DraftView) => view.text.length;
  // A text edit of the draft, in document offsets: a marker label that grows in front of a place
  // never moves a document offset. `place` puts the caret in the next view, given the document
  // offset where the inserted text ends.
  const edit = (
    range: DraftRange,
    { text, kind }: Pick<InputEdit, 'text' | 'kind'>,
    place: (view: DraftView, back: boolean, insertEnd: number) => number,
  ): { back: boolean; range: DraftRange; inserted: number } => {
    const current = currentRef.current;
    const { start, end } = range;
    const inserted = Array.from(text).length;
    const lineCount = kind === 'newline' ? 0 : pasteLineCount(text);
    const folded = lineCount >= PASTE_LINE_THRESHOLD;
    const next = replaceDraftRange(
      current.draft.document,
      range,
      text === '' ? [] : [{ kind: 'text', text }],
    );
    const folds = shiftFolds(current.draft.folds, range, inserted - (end - start));
    if (folded) {
      folds.push({ id: `paste-${current.folds}`, start, end: start + inserted, lineCount });
      folds.sort((a, b) => a.start - b.start);
    }
    const back = update(
      { document: next.document, folds },
      (view, cameBack) => place(view, cameBack, start + inserted),
      folded ? current.folds + 1 : current.folds,
    );
    return { back, range, inserted };
  };
  const currentCaret = () => {
    const { draft, caret } = currentRef.current;
    const view = buildDraftView(draft.document, draft.folds);
    return draftOffsetAt(view, caretIn(view, caret));
  };

  const view = buildDraftView(shown.draft.document, shown.draft.folds);
  return {
    key,
    sessionRef,
    document: shown.draft.document,
    view,
    caret: caretIn(view, shown.caret),
    currentCaret,
    keptDocument: () => keptDraft(currentRef.current).document,
    setCaret: (index) => write({ ...currentRef.current, caret: index }),
    applyEdit: (change) => {
      const { draft } = currentRef.current;
      const shownView = buildDraftView(draft.document, draft.folds);
      return edit(
        {
          start: draftOffsetAt(shownView, change.start),
          end: draftOffsetAt(shownView, change.end),
        },
        change,
        (next, back, insertEnd) => {
          if (back) return change.caret >= change.end ? 0 : next.text.length;
          return viewOffsetOf(next, insertEnd);
        },
      );
    },
    insertText: (text, at) => {
      const caret = currentCaret();
      return edit({ start: at, end: at }, { text, kind: 'text' }, (next, _back, insertEnd) =>
        viewOffsetOf(next, caret < at ? caret : caret + insertEnd - at),
      ).inserted;
    },
    setText: (value) => {
      const { draft } = currentRef.current;
      const shownView = buildDraftView(draft.document, draft.folds);
      const change = expandEditOverAtoms(
        shownView.atoms,
        resolveInputEdit(shownView.text, value, value.length),
      );
      return edit(
        {
          start: draftOffsetAt(shownView, change.start),
          end: draftOffsetAt(shownView, change.end),
        },
        { text: change.text, kind: 'text' },
        toEnd,
      ).back;
    },
    replaceDocument: (document) => update({ document, folds: [] }, toEnd),
    holdDocument: (front) => {
      const current = currentRef.current;
      currentRef.current = { ...current, hold: { draft: keptDraft(current), front } };
      return update({ document: front, folds: [] }, toEnd);
    },
    prependDocument: (front) =>
      update(joinDrafts({ document: front, folds: [] }, currentRef.current.draft), toEnd),
    insertImage: (attachment, at) => {
      const current = currentRef.current;
      const caret = currentCaret();
      const offset = at ?? caret;
      const next = insertDraftImage(current.draft.document, offset, attachment);
      const folds = shiftFolds(current.draft.folds, { start: offset, end: offset }, 1);
      update({ document: next.document, folds }, (view) =>
        viewOffsetOf(view, caret < offset ? caret : caret + next.caret - offset),
      );
      return next.caret - offset;
    },
  };
}
