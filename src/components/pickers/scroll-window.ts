import { normalizeCount, availableRows, computeScrollOffset } from './scroll-offset.js';

export type ScrollDirection = 'up' | 'down' | 'both';

export type ListDisplaySlot<T> =
  | { kind: 'indicator'; direction: ScrollDirection }
  | { kind: 'header'; itemIndex: number; section: string }
  | { kind: 'gap'; itemIndex: number }
  | { kind: 'before'; itemIndex: number }
  | { kind: 'after'; itemIndex: number }
  | {
      kind: 'item';
      item: T;
      itemIndex: number;
      section: string | null;
      clippedRows?: number;
    };

interface ListSectionOptions<T> {
  by: (item: T) => string;
  gapBetweenSections?: boolean | undefined;
  headerFor?: ((section: string) => boolean) | undefined;
}

interface ListDecorationOptions<T> {
  before?: ((item: T, index: number) => boolean) | undefined;
  after?: ((item: T, index: number) => boolean) | undefined;
}

interface ListDisplayWindowInput<T> {
  items: T[];
  selectedIndex: number;
  scrollOffset?: number | undefined;
  rowBudget?: number | undefined;
  terminalRows?: number | undefined;
  chromeRows?: number | undefined;
  maxVisible?: number | undefined;
  listFloor?: number | undefined;
  section?: ListSectionOptions<T> | undefined;
  decorations?: ListDecorationOptions<T> | undefined;
  pinnedHead?: number | undefined;
  itemHeight?: ((item: T, index: number) => number) | undefined;
}

function buildListDisplaySlots<T>(
  items: T[],
  section: ListSectionOptions<T> | undefined,
  decorations: ListDecorationOptions<T> | undefined,
): ListDisplaySlot<T>[] {
  const slots: ListDisplaySlot<T>[] = [];
  for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
    const item = items[itemIndex];
    if (item === undefined) continue;

    const current = section ? section.by(item) : null;
    if (section && current !== null) {
      const previous = itemIndex > 0 ? items[itemIndex - 1] : undefined;
      const previousSection = previous === undefined ? null : section.by(previous);
      if (current !== previousSection) {
        if (section.gapBetweenSections && slots.length > 0) {
          slots.push({ kind: 'gap', itemIndex });
        }
        if (section.headerFor === undefined || section.headerFor(current)) {
          slots.push({ kind: 'header', itemIndex, section: current });
        }
      }
    }

    if (decorations?.before?.(item, itemIndex)) slots.push({ kind: 'before', itemIndex });
    slots.push({ kind: 'item', item, itemIndex, section: current });
    if (decorations?.after?.(item, itemIndex)) slots.push({ kind: 'after', itemIndex });
  }
  return slots;
}

function resolveRowBudget<T>(opts: ListDisplayWindowInput<T>): number {
  if (opts.rowBudget !== undefined) return normalizeCount(opts.rowBudget);

  const terminalRows = opts.terminalRows ?? 0;
  const chromeRows = opts.chromeRows ?? 0;
  const available = availableRows({
    rows: terminalRows,
    chromeRows,
    floor: opts.listFloor ?? 0,
  });
  return opts.maxVisible === undefined
    ? available
    : Math.min(available, normalizeCount(opts.maxVisible));
}

function itemRow(item: unknown): number | undefined {
  return typeof item === 'object' && item !== null && 'row' in item && typeof item.row === 'number'
    ? item.row
    : undefined;
}

function computeContentWindow<T>({
  slots,
  selectedIndex,
  rowBudget,
  pinToStart,
  itemHeight,
  scrollOffset: offset,
}: {
  slots: ListDisplaySlot<T>[];
  selectedIndex: number;
  rowBudget: number;
  pinToStart: boolean;
  itemHeight: ListDisplayWindowInput<T>['itemHeight'];
  scrollOffset: number | undefined;
}) {
  const edges: { slot: number; row: number }[] = [];
  const heightOf = (slot: ListDisplaySlot<T>) =>
    slot.kind === 'item' ? (itemHeight?.(slot.item, slot.itemIndex) ?? 1) : 1;
  let totalRows = 0;
  let selectedGroup = 0;
  let previousRow: number | undefined;
  for (const [index, slot] of slots.entries()) {
    const row = slot.kind === 'item' ? itemRow(slot.item) : undefined;
    if (row === undefined || row !== previousRow) edges.push({ slot: index, row: totalRows });
    if (slot.kind === 'item' && slot.itemIndex === selectedIndex) selectedGroup = edges.length - 1;
    totalRows += heightOf(slot);
    previousRow = row;
  }
  edges.push({ slot: slots.length, row: totalRows });

  if (offset !== undefined) {
    const lastScrollOffset = totalRows <= rowBudget ? 0 : totalRows - Math.max(1, rowBudget - 1);
    const scrollOffset = Math.min(normalizeCount(offset), lastScrollOffset);
    const showScrollUp = scrollOffset > 0;
    const remaining = totalRows - scrollOffset;
    const room = Math.max(1, rowBudget - Number(showScrollUp));
    const showScrollDown = remaining > room;
    const content = slots.slice(
      scrollOffset,
      scrollOffset + Math.max(1, room - Number(showScrollDown)),
    );
    return {
      content,
      contentRows: content.length,
      totalRows,
      scrollOffset,
      lastScrollOffset,
      requiredRows: 0,
      showScrollUp,
      showScrollDown,
    };
  }

  const selectedStart = edges[selectedGroup]?.row ?? 0;
  const selectedEnd = edges[selectedGroup + 1]?.row ?? totalRows;
  const selectedHeight = selectedEnd - selectedStart;
  const startSlot = edges[selectedGroup]?.slot ?? 0;
  const endSlot = edges[selectedGroup + 1]?.slot ?? slots.length;
  const hiddenUp = slots.slice(0, startSlot).some((slot) => slot.kind === 'item');
  const hiddenDown = slots.slice(endSlot).some((slot) => slot.kind === 'item');
  const hasMarks = hiddenUp || hiddenDown;
  const requiredRows = selectedHeight + Number(hasMarks);
  const markerRoom = rowBudget - selectedHeight;
  if (requiredRows > rowBudget) {
    const markRows = Number(hasMarks && rowBudget > 1);
    let contentRows = 0;
    const content: ListDisplaySlot<T>[] = [];
    for (const slot of slots.slice(startSlot, endSlot)) {
      const room = rowBudget - markRows - contentRows;
      if (room <= 0 || slot.kind !== 'item') break;
      const height = Math.min(heightOf(slot), room);
      contentRows += height;
      const clipped = contentRows < selectedHeight && contentRows === rowBudget - markRows;
      content.push(clipped ? { ...slot, clippedRows: height } : slot);
    }
    return {
      content,
      contentRows,
      totalRows,
      scrollOffset: selectedStart,
      lastScrollOffset: 0,
      requiredRows,
      showScrollUp: hiddenUp,
      showScrollDown: hiddenDown,
    };
  }

  const windowAt = (room: number, pinned = false) => {
    const size = Math.max(selectedHeight, room);
    const centered = computeScrollOffset({
      index: selectedStart,
      windowSize: size,
      totalItems: totalRows,
    });
    const target = pinned ? 0 : Math.max(centered, selectedEnd - size);
    const start = edges.find((edge) => edge.row >= target) ?? { slot: 0, row: 0 };
    const end = edges.findLast((edge) => edge.row <= start.row + size) ?? start;
    return {
      content: slots.slice(start.slot, end.slot),
      scrollOffset: start.row,
      showScrollUp: start.row > 0,
      showScrollDown: end.row < totalRows,
    };
  };

  const pinned = pinToStart && totalRows > rowBudget && selectedEnd < rowBudget;
  let window =
    totalRows <= rowBudget
      ? windowAt(totalRows)
      : windowAt(rowBudget - Math.min(pinned ? 1 : 2, markerRoom), pinned);
  if (!pinned && markerRoom >= 2 && window.showScrollUp !== window.showScrollDown) {
    const wider = windowAt(rowBudget - 1);
    if (!wider.showScrollUp || !wider.showScrollDown) window = wider;
  }
  const { lead, content } = trimEdgeDecorations(window.content);
  const contentRows = content.reduce((rows, slot) => rows + heightOf(slot), 0);
  return {
    ...window,
    scrollOffset: window.scrollOffset + lead,
    content,
    contentRows,
    totalRows,
    requiredRows,
    lastScrollOffset: 0,
  };
}

// A window edge never shows a slot whose row is somewhere else: an `after` or a gap with no row
// above it, a `before`, a gap or a section header with no row under it. Each dropped lead slot is
// one row, so `lead` is also the rows the window starts below its first slot.
const ORPHAN_LEAD = new Set<ListDisplaySlot<unknown>['kind']>(['after', 'gap']);
const ORPHAN_TAIL = new Set<ListDisplaySlot<unknown>['kind']>(['before', 'gap', 'header']);

function trimEdgeDecorations<T>(content: ListDisplaySlot<T>[]) {
  let start = 0;
  let end = content.length;
  while (start < end && ORPHAN_LEAD.has(content[start]?.kind ?? 'item')) start += 1;
  while (end > start && ORPHAN_TAIL.has(content[end - 1]?.kind ?? 'item')) end -= 1;
  return { lead: start, content: content.slice(start, end) };
}

export function isItemIndexVisible<T>(opts: {
  items: T[];
  selectedIndex: number;
  /** The row to look for, when it is not the selected row. */
  itemIndex?: number | undefined;
  rowBudget: number;
  section?: ListSectionOptions<T> | undefined;
  decorations?: ListDecorationOptions<T> | undefined;
  pinnedHead?: number | undefined;
}): boolean {
  if (opts.rowBudget <= 0 || opts.items.length === 0) return false;
  const { visibleSlots } = computeListDisplayWindow({
    items: opts.items,
    selectedIndex: opts.selectedIndex,
    rowBudget: opts.rowBudget,
    ...(opts.section ? { section: opts.section } : {}),
    ...(opts.decorations ? { decorations: opts.decorations } : {}),
    ...(opts.pinnedHead === undefined ? {} : { pinnedHead: opts.pinnedHead }),
  });
  const itemIndex = opts.itemIndex ?? opts.selectedIndex;
  return visibleSlots.some((slot) => slot.kind === 'item' && slot.itemIndex === itemIndex);
}

export function computeListDisplayWindow<T>(opts: ListDisplayWindowInput<T>) {
  const rowBudget = resolveRowBudget(opts);
  const slots = buildListDisplaySlots(opts.items, opts.section, opts.decorations);

  if (rowBudget <= 0 || slots.length === 0) {
    return {
      rowBudget,
      scrollOffset: 0,
      totalSlots: 0,
      contentRows: 0,
      height: 0,
      requiredRows: 0,
      lastScrollOffset: 0,
      inlineIndicator: undefined,
      visibleSlots: [],
      showScrollUp: false,
      showScrollDown: false,
    };
  }

  const {
    content,
    contentRows,
    totalRows,
    scrollOffset,
    requiredRows,
    lastScrollOffset,
    showScrollUp,
    showScrollDown,
  } = computeContentWindow({
    slots,
    selectedIndex: opts.selectedIndex,
    rowBudget,
    pinToStart: opts.selectedIndex < normalizeCount(opts.pinnedHead ?? 0),
    itemHeight: opts.itemHeight,
    scrollOffset: opts.scrollOffset,
  });
  const markerRows = rowBudget - contentRows;
  const visibleSlots: ListDisplaySlot<T>[] = [];
  let inlineIndicator: ScrollDirection | undefined;
  if (markerRows <= 0) {
    inlineIndicator =
      showScrollUp && showScrollDown
        ? 'both'
        : showScrollUp
          ? 'up'
          : showScrollDown
            ? 'down'
            : undefined;
    visibleSlots.push(...content);
  } else if (showScrollUp && showScrollDown && markerRows === 1) {
    visibleSlots.push({ kind: 'indicator', direction: 'both' }, ...content);
  } else {
    if (showScrollUp) visibleSlots.push({ kind: 'indicator', direction: 'up' });
    visibleSlots.push(...content);
    if (showScrollDown) visibleSlots.push({ kind: 'indicator', direction: 'down' });
  }

  return {
    rowBudget,
    scrollOffset,
    totalSlots: totalRows,
    contentRows,
    height: contentRows + visibleSlots.filter((slot) => slot.kind === 'indicator').length,
    requiredRows,
    lastScrollOffset,
    inlineIndicator,
    visibleSlots,
    showScrollUp,
    showScrollDown,
  };
}

export type ListDisplayWindow<T> = ReturnType<typeof computeListDisplayWindow<T>>;
