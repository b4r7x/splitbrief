import { ELLIPSIS, truncateTerminalDisplayText } from '../../utils/display-text/truncate.js';
import { wrapPathAware } from '../../utils/display-text/wrap.js';
import { stripTerminalControls } from '../../utils/display-text/sanitize.js';

/** The text rows a detail block shows at most. */
const DETAIL_TEXT_MAX_ROWS = 3;

function wrapLine(line: string, width: number): string[] {
  return wrapPathAware(stripTerminalControls(line, { preserveLineBreaks: true }), width).split(
    '\n',
  );
}

function wrapDetail(text: readonly string[], width: number): string[] {
  return text.flatMap((line) => wrapLine(line, width));
}

/**
 * The rows of the detail block an overlay stands on its legend: a rule row and the text rows of
 * its tallest detail at `width`, at most three, so the block keeps one height as the selection
 * moves. The block takes at most a third of the `sharedRows` the list and the block share, so the
 * list keeps at least twice its rows: the block gives up text rows first, and where that third has
 * no room for the rule and one text row, the overlay shows no block.
 */
export function overlayDetailRows(
  details: readonly (readonly string[])[],
  width: number,
  sharedRows: number,
): number {
  const tallest = Math.max(0, ...details.map((text) => wrapDetail(text, width).length));
  const rows = Math.min(1 + Math.min(DETAIL_TEXT_MAX_ROWS, tallest), Math.floor(sharedRows / 3));
  return rows >= 2 ? rows : 0;
}

/** Whether `rows` text rows show all of `text` at `width`, so no row is cut. */
export function detailFits(text: readonly string[], width: number, rows: number): boolean {
  return wrapDetail(text, width).length <= rows;
}

/**
 * The rows of one detail at `width`: at most `rows`. Where the detail runs on, its last row runs on
 * in its own line only and ends with `…`, so a line below it never joins that row.
 */
export function detailTextRows(text: readonly string[], width: number, rows: number): string[] {
  const shown: string[] = [];
  for (const [index, line] of text.entries()) {
    const room = rows - shown.length;
    const wrapped = wrapLine(line, width);
    const last = index === text.length - 1;
    if (wrapped.length < room || (last && wrapped.length === room)) {
      shown.push(...wrapped);
      continue;
    }
    const rest = wrapped.slice(room - 1).join(' ');
    return [
      ...shown,
      ...wrapped.slice(0, room - 1),
      truncateTerminalDisplayText(last ? rest : `${rest}${ELLIPSIS}`, width),
    ];
  }
  return shown;
}
