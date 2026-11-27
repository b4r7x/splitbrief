import type { ListRowModel } from '../../../components/list-row/plan.js';
import type { ListRowState } from '../../../components/list-row/lead.js';
import type { ReactNode } from 'react';
import type { RightItemOrVirtual } from './virtual-items.js';

/**
 * A line of that card. A plain string is prose: the card breaks it on words at its own width. A
 * `whole` line is a value — a seat identity, a posture — which breaks only at its own separators.
 */
export type TerminalPaneLine = string | Readonly<{ whole: string }>;

/**
 * A left row that answers for itself: the right column becomes a read-only card.
 * With a verb, Enter commits the row instead of advancing into an empty model
 * column. An actionless card omits the verb, so the hint promises no Enter.
 */
export interface TerminalPane {
  label: string;
  /** The verb the hint promises for Enter on this row. Absent on an actionless card. */
  verb?: string | undefined;
  lines: TerminalPaneLine[];
}

/** What Enter does on the highlighted right row. */
export type RightActivation = 'confirm' | 'expand' | 'collapse' | 'refresh' | 'none';

/**
 * What a right row does with a value-stepping gesture. `stepped` marks the row as
 * the value control: it takes the space key, and a click on it steps instead of
 * activating. `held` takes the key without owning the click, which is how a row
 * inside an expansion refuses to collapse it.
 */
export type CycleOutcome = 'stepped' | 'held' | 'none';

export interface RightSectionProps<R> {
  by: (item: R) => string;
  headerFor?: ((section: string) => boolean) | undefined;
}

export type PickerEntry = ListRowModel & { state?: ListRowState };

export interface LeftRowMeta {
  isCursor: boolean;
  isSelected: boolean;
  /** The left row the right column is showing while the cursor sits in it. */
  isContext: boolean;
  maxWidth: number;
}

export interface LeftColumnProps<L> {
  minRowWidth: number;
  items: L[];
  label?: string | undefined;
  filterBy?: ((item: L, query: string) => boolean) | undefined;
  rowModel: (item: L, meta: LeftRowMeta) => PickerEntry;
  getKey: (item: L) => string;
  terminalPane?: ((item: L) => TerminalPane | undefined) | undefined;
  isDisabled?: ((item: L) => boolean) | undefined;
  initialIndex?: number | undefined;
  compare?: ((a: L, b: L) => number) | undefined;
}

export interface CustomRowOptions<L, R> {
  /** The left items whose column carries the row; every item when absent. */
  appliesTo?: ((left: L) => boolean) | undefined;
  onSelect: (left: L) => void;
  isCustom?: ((item: R) => boolean) | undefined;
  onDelete?: ((item: R) => void) | undefined;
}

export interface RightColumnProps<L, R> {
  items: R[];
  /** Model rows are available for navigation while the tool cannot be selected. */
  readOnly?: boolean | undefined;
  label?: string | undefined;
  filterBy?: ((item: R, query: string) => boolean) | undefined;
  rowModel: (item: R, meta: { isCursor: boolean; maxWidth: number }) => PickerEntry;
  getKey: (item: R) => string;
  placeholder?: ReactNode | undefined;
  customRow?: CustomRowOptions<L, R> | undefined;
  onLeftChange?: ((item: L) => void) | undefined;
  /** Index into `items`; the display offset for pinned virtual rows is added here. */
  initialIndex?: number | undefined;
  resolveInitialIndex?: ((left: L | undefined) => number | undefined) | undefined;
  section?: RightSectionProps<R> | undefined;
  activationOf?: ((item: R) => RightActivation) | undefined;
  onExpand?: ((item: R) => void) | undefined;
  onCollapse?: (() => void) | undefined;
  onCycle?: ((item: R) => CycleOutcome) | undefined;
  isExpanded?: boolean | undefined;
  /** The Enter verb of the highlighted row (`⏎ choose route` in an expansion, `⏎ confirm` otherwise). */
  enterHint?: ((item: R | undefined) => string | undefined) | undefined;
}

export interface ColumnState<T> {
  filter: string;
  items: T[];
  index: number;
  currentItem: T | undefined;
}

/** What Esc does next, in the column that holds the keys. */
export type EscapeAction = 'collapse' | 'clear-left' | 'clear-right' | 'back' | 'cancel';

export interface TwoColumnNavState<L, R> {
  activeColumn: 'left' | 'right';
  left: ColumnState<L>;
  right: ColumnState<RightItemOrVirtual<R>>;
  backToTools: () => void;
  hasSelectableRight: boolean;
  selectedLeftKey: string | null;
  terminalPane: TerminalPane | undefined;
  /** The highlighted left row is disabled: neither → nor ⏎ acts on it. */
  isDisabled: boolean;
  isOnCustomItem: boolean;
  currentRightIsCustom: boolean;
  escape: EscapeAction;
  /** The column ← or → moves the focus to; none when neither arrow acts. */
  columnMove: 'left' | 'right' | undefined;
  wheelLeft: (direction: 1 | -1) => void;
  wheelRight: (direction: 1 | -1) => void;
  clickLeft: (index: number) => void;
  clickRight: (index: number) => void;
}
