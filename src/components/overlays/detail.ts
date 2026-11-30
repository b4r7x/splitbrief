import { truncateTerminalDisplayText } from '../../utils/display-text/truncate.js';
import { wrapPathAware } from '../../utils/display-text/wrap.js';

/** The text rows a detail block shows at most. */
const DETAIL_TEXT_MAX_ROWS = 3;

function wrapDetail(text: readonly string[], width: number): string[] {
  return text.flatMap((line) => wrapPathAware(line, width).split('\n'));
}

/**
 * The rows of the detail block an overlay stands on its legend: a rule row and the text rows of
 * its tallest detail at `width`, at most three, so the block keeps one height as the selection
 * moves. The block takes at most a third of the `sharedRows` the list and the block share, so the
 * list keeps at least twice its rows; where it would take more, the overlay shows no block.
 */
export function overlayDetailRows(
  details: readonly (readonly string[])[],
  width: number,
  sharedRows: number,
): number {
  const tallest = Math.max(0, ...details.map((text) => wrapDetail(text, width).length));
  const rows = 1 + Math.min(DETAIL_TEXT_MAX_ROWS, tallest);
  return tallest > 0 && rows * 3 <= sharedRows ? rows : 0;
}

/** The rows of one detail at `width`: at most `rows`, the last one cut with `…` when it runs on. */
export function detailTextRows(text: readonly string[], width: number, rows: number): string[] {
  const wrapped = wrapDetail(text, width);
  if (wrapped.length <= rows) return wrapped;
  return [
    ...wrapped.slice(0, rows - 1),
    truncateTerminalDisplayText(wrapped.slice(rows - 1).join(' '), width),
  ];
}
