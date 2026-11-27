import { clamp } from '../../utils/math.js';

export function normalizeCount(value: number): number {
  return Math.max(0, Math.floor(value));
}

export function availableRows(opts: {
  rows: number;
  chromeRows: number;
  floor?: number | undefined;
}): number {
  return Math.max(
    normalizeCount(opts.rows) - normalizeCount(opts.chromeRows),
    normalizeCount(opts.floor ?? 0),
  );
}

/** The key legend takes one row. A list gets the rest of its panel after its header and details. */
export function overlayListRows(bodyRows: number, headerRows: number, detailRows = 0): number {
  return availableRows({ rows: bodyRows, chromeRows: headerRows + detailRows + 1 });
}

export function computeScrollOffset(opts: {
  index: number;
  windowSize: number;
  totalItems: number;
}): number {
  const totalItems = normalizeCount(opts.totalItems);
  const windowSize = normalizeCount(opts.windowSize);
  if (windowSize === 0) return 0;
  if (totalItems <= windowSize) return 0;
  const half = Math.floor(windowSize / 2);
  return Math.max(0, Math.min(Math.floor(opts.index) - half, totalItems - windowSize));
}

// A cursor-following window over whole entries of any height: the first entry holds while the
// index entry fits under it and moves by the least that brings it back in, so the cursor walks to
// the edge before the list slides. At the end of the list the window takes back the entries that
// fit above. An entry taller than the rows is the whole window. `end` is exclusive.
export function keepInViewWindow(opts: {
  previous: number;
  index: number;
  heights: readonly number[];
  rowBudget: number;
}): { first: number; end: number } {
  const { heights } = opts;
  const height = (entry: number) => heights[entry] ?? 0;
  const index = clamp(Math.floor(opts.index), 0, heights.length - 1);
  let first = clamp(normalizeCount(opts.previous), 0, index);
  let rows = heights.slice(first, index + 1).reduce((sum, entry) => sum + entry, 0);
  while (first < index && rows > opts.rowBudget) {
    rows -= height(first);
    first += 1;
  }
  let end = index + 1;
  while (end < heights.length && rows + height(end) <= opts.rowBudget) {
    rows += height(end);
    end += 1;
  }
  while (end === heights.length && first > 0 && rows + height(first - 1) <= opts.rowBudget) {
    first -= 1;
    rows += height(first);
  }
  return { first, end };
}

export function windowSlice<T>(opts: { items: T[]; selectedIndex: number; windowSize: number }) {
  const { items, selectedIndex } = opts;
  const windowSize = normalizeCount(opts.windowSize);
  if (windowSize === 0) {
    return {
      scrollOffset: 0,
      visibleSlice: [],
      showScrollUp: false,
      showScrollDown: false,
    };
  }
  const scrollOffset = computeScrollOffset({
    index: selectedIndex,
    windowSize,
    totalItems: items.length,
  });
  return {
    scrollOffset,
    visibleSlice: items.slice(scrollOffset, scrollOffset + windowSize),
    showScrollUp: scrollOffset > 0,
    showScrollDown: scrollOffset + windowSize < items.length,
  };
}
