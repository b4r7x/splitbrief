import type { FilterableItem } from '../../../components/pickers/filtering.js';
import type { CycleOutcome, EscapeAction } from './types.js';
import { isVirtualCustomItem, type RightItemOrVirtual } from './virtual-items.js';

function stepIndex<T>(items: T[], from: number, direction: 1 | -1): number {
  if (items.length === 0) return from;
  return (from + direction + items.length) % items.length;
}

export interface KeyboardContext<L extends FilterableItem, R extends { id: string }> {
  singlePane: boolean;
  leftActive: boolean;
  rightActive: boolean;
  /** The highlighted left row answers for itself: Enter commits, → is inert. */
  isTerminal: boolean;
  isDisabled: boolean;
  /** The right column holds at least one row Enter can act on. */
  hasSelectableRight: boolean;
  currentRightIsCustom: boolean;
  leftCurrentItem: L | undefined;
  leftFiltered: L[];
  filteredRight: RightItemOrVirtual<R>[];
  leftFilter: string;
  rightFilter: string;
  /** Virtual rows pinned ahead of the right matches; the first real match sits at this index. */
  rightVirtualCount: number;
  leftEffectiveIndex: number;
  rightEffectiveIndex: number;
  isRightItemCustom: ((item: R) => boolean) | undefined;
  onDeleteRight: ((item: R) => void) | undefined;
  onCancel: () => void;
  onRefresh?: (() => void) | undefined;
  maxVisible: number;
  setActiveColumn: (col: 'left' | 'right') => void;
  backToTools: () => void;
  setLeftFilter: (fn: (prev: string) => string) => void;
  setRightFilter: (fn: (prev: string) => string) => void;
  /** Returns the left item the cursor lands on, so the right column can reset against it. */
  setLeftIndex: (index: number) => L | undefined;
  setRightIndex: (index: number) => void;
  resetRight: (left?: L | undefined) => void;
  /** The two activation paths; Enter never re-implements either. */
  activateLeft: (index: number) => void;
  activateRight: (index: number) => void;
  /** Steps the right row in place; `none` leaves the key to the query. */
  cycleRight: (index: number) => CycleOutcome;
  isExpanded: boolean;
  onCollapse?: (() => void) | undefined;
}

/** The key handler acts on this decision and the key line names it. */
export function escapeAction(state: {
  isExpanded: boolean;
  singlePane: boolean;
  leftActive: boolean;
  rightActive: boolean;
  leftFilter: string;
  rightFilter: string;
}): EscapeAction {
  if (state.isExpanded) return 'collapse';
  if (state.leftActive && state.leftFilter !== '') return 'clear-left';
  if (state.rightActive && state.rightFilter !== '') return 'clear-right';
  return state.rightActive && state.singlePane ? 'back' : 'cancel';
}

/** The column an arrow moves the focus to: the key handler acts on this decision and the key line names it. */
export function columnMove(state: {
  leftActive: boolean;
  rightActive: boolean;
  leftCurrentItem: unknown;
  isDisabled: boolean;
  isTerminal: boolean;
  hasSelectableRight: boolean;
}): 'left' | 'right' | undefined {
  if (state.rightActive) return 'left';
  return state.leftActive &&
    state.leftCurrentItem !== undefined &&
    !state.isDisabled &&
    !state.isTerminal &&
    state.hasSelectableRight
    ? 'right'
    : undefined;
}

export function handleKeyboardInput<L extends FilterableItem, R extends { id: string }>(
  input: string,
  key: {
    escape: boolean;
    ctrl: boolean;
    meta: boolean;
    leftArrow: boolean;
    rightArrow: boolean;
    upArrow: boolean;
    downArrow: boolean;
    return: boolean;
    backspace: boolean;
    delete: boolean;
    tab: boolean;
  },
  ctx: KeyboardContext<L, R>,
): void {
  if (key.escape) {
    switch (escapeAction(ctx)) {
      case 'collapse':
        ctx.onCollapse?.();
        return;
      case 'clear-left':
        ctx.setLeftFilter(() => '');
        ctx.resetRight(ctx.setLeftIndex(0));
        return;
      case 'clear-right':
        ctx.setRightFilter(() => '');
        ctx.setRightIndex(ctx.rightVirtualCount);
        return;
      case 'back':
        ctx.backToTools();
        return;
      case 'cancel':
        ctx.onCancel();
        return;
    }
  }

  if (key.ctrl && input === 'd') {
    if (ctx.rightActive && ctx.currentRightIsCustom && ctx.onDeleteRight) {
      const item = ctx.filteredRight[ctx.rightEffectiveIndex];
      if (item && !isVirtualCustomItem(item) && ctx.isRightItemCustom?.(item)) {
        ctx.onDeleteRight(item);
      }
    }
    return;
  }

  if (key.ctrl && input === 'r') {
    ctx.onRefresh?.();
    return;
  }

  if (key.leftArrow) {
    if (columnMove(ctx) === 'left') ctx.backToTools();
    return;
  }

  if (key.rightArrow) {
    if (columnMove(ctx) === 'right') ctx.setActiveColumn('right');
    return;
  }

  if (key.upArrow || key.downArrow) {
    const direction: 1 | -1 = key.upArrow ? -1 : 1;
    if (ctx.leftActive) {
      if (ctx.leftFiltered.length === 0) return;
      const next = stepIndex(ctx.leftFiltered, ctx.leftEffectiveIndex, direction);
      ctx.resetRight(ctx.setLeftIndex(next));
    } else {
      if (ctx.filteredRight.length === 0) return;
      const next = stepIndex(ctx.filteredRight, ctx.rightEffectiveIndex, direction);
      ctx.setRightIndex(next);
    }
    return;
  }

  if (key.return) {
    if (ctx.maxVisible <= 0) return;
    if (ctx.leftActive) {
      ctx.activateLeft(ctx.leftEffectiveIndex);
      return;
    }
    ctx.activateRight(ctx.rightEffectiveIndex);
    return;
  }

  // A printable key edits the focused column's query on any row. The cursor then lands on the
  // first visible match. An expanded model collapses before the query filters the list.
  if (key.backspace || key.delete) {
    if (ctx.leftActive) {
      ctx.setLeftFilter((prev) => prev.slice(0, -1));
      ctx.resetRight(ctx.setLeftIndex(0));
    } else if (ctx.rightActive) {
      ctx.setRightFilter((prev) => prev.slice(0, -1));
      ctx.setRightIndex(ctx.rightVirtualCount);
    }
    return;
  }

  if (input && !key.ctrl && !key.meta && !key.tab) {
    if (input === ' ') {
      if (ctx.rightActive && ctx.cycleRight(ctx.rightEffectiveIndex) !== 'none') {
        return;
      }
      // A bare space is not the start of a query: with nothing typed in the
      // focused column it stays inert — no filtering, no collapse, no cursor
      // move. Once the query holds text, space is just a character in it.
      if ((ctx.leftActive ? ctx.leftFilter : ctx.rightFilter) === '') {
        return;
      }
    }
    if (ctx.isExpanded) ctx.onCollapse?.();
    if (ctx.leftActive) {
      ctx.setLeftFilter((prev) => prev + input);
      ctx.resetRight(ctx.setLeftIndex(0));
    } else if (ctx.rightActive) {
      ctx.setRightFilter((prev) => prev + input);
      ctx.setRightIndex(ctx.rightVirtualCount);
    }
  }
}
