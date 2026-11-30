import { PALETTES } from '../../src/core/theme/palette.js';
import { glyph } from '../../src/lib/glyphs.js';
import type { Cell } from './contracts/cells.js';
import { findHintRows } from './hint-rows.js';

/**
 * The rule: a full-height overlay stands its key legend on its last content row, and the detail
 * block of its selected row right above the legend. The block is a rule row and at most three
 * text rows. Its text opens under the rule, so a detail shorter than the block leaves blank rows
 * under its text. The rows between the list and the block are blank. A notice that stands right
 * under the list, as a Settings message does, counts with the list.
 */

/** The text rows a detail block holds at most. */
const DETAIL_TEXT_ROWS = 3;
const SELECTION = PALETTES.dark.swatches.selectionBg.truecolor;
const BAR = glyph('liveBar', 'unicode');
/** The rule that heads a detail block: its label, then a divider to the right edge. */
const RULE_ROW = /^\S.* ─{3,}$/u;

export interface OverlayBottomResult {
  /** The frame holds a panel from its first row to its last. */
  readonly overlay: boolean;
  /** The panel holds a detail block under its list. */
  readonly detail: boolean;
  readonly failures: readonly string[];
}

const NO_OVERLAY: OverlayBottomResult = { overlay: false, detail: false, failures: [] };

function hexOf(cell: Cell): string | undefined {
  const { background } = cell;
  if (background.kind !== 'rgb') return undefined;
  return `#${[background.red, background.green, background.blue]
    .map((part) => part.toString(16).padStart(2, '0'))
    .join('')}`;
}

/** The left and right border columns of a panel that spans every row, or undefined. */
function panelColumns(grid: readonly (readonly Cell[])[]) {
  const top = grid[0] ?? [];
  const bottom = grid.at(-1) ?? [];
  const left = top.findIndex((cell) => cell.grapheme === '╭');
  const right = top.findIndex((cell, x) => x > left && cell.grapheme === '╮');
  if (left < 0 || right < 0) return undefined;
  if (bottom[left]?.grapheme !== '╰' || bottom[right]?.grapheme !== '╯') return undefined;
  const sides = grid
    .slice(1, -1)
    .every((row) => row[left]?.grapheme === '│' && row[right]?.grapheme === '│');
  return sides ? { left, right } : undefined;
}

export function checkOverlayBottom(grid: readonly (readonly Cell[])[]): OverlayBottomResult {
  const columns = panelColumns(grid);
  if (columns === undefined) return NO_OVERLAY;
  const { left, right } = columns;
  const inner = (y: number): string =>
    (grid[y] ?? [])
      .slice(left + 1, right)
      .filter((cell) => !cell.continuation)
      .map((cell) => cell.grapheme)
      .join('')
      .trim();
  const blank = (y: number): boolean => inner(y) === '';
  const last = grid.length - 1;
  const padding = blank(1) ? 1 : 0;
  const lastContent = last - 1 - padding;
  let legend = last - 1;
  while (legend > 0 && blank(legend)) legend -= 1;
  if (legend <= 0 || findHintRows(inner(legend)).length === 0) {
    return { overlay: true, detail: false, failures: [] };
  }

  const failures: string[] = [];
  if (legend !== lastContent) {
    failures.push(
      `row ${legend + 1}: the legend "${inner(legend)}" is not on the last content row ${lastContent + 1}`,
    );
  }

  const selected = (y: number): boolean =>
    (grid[y] ?? [])
      .slice(left + 1, right)
      .some((cell) => cell.grapheme === BAR && hexOf(cell) === SELECTION);
  let list = legend - 1;
  while (list > 0 && !selected(list)) list -= 1;
  if (list <= 0) return { overlay: true, detail: false, failures };
  let rule = legend - 1;
  while (rule > list && !RULE_ROW.test(inner(rule))) rule -= 1;
  if (rule <= list) return { overlay: true, detail: false, failures };

  const label = inner(rule).replace(/ ─+$/u, '');
  const textRows = legend - rule - 1;
  if (textRows > DETAIL_TEXT_ROWS) {
    failures.push(
      `row ${rule + 1}: the detail block of "${label}" opens ${textRows + 1} rows above the legend, not at most ${DETAIL_TEXT_ROWS + 1}`,
    );
  }
  const filled = Array.from({ length: textRows }, (_, offset) => !blank(rule + 1 + offset));
  if (filled[0] !== true) failures.push(`row ${rule + 2}: no detail text under "${label}"`);
  const gap = filled.indexOf(false);
  if (gap >= 0 && filled.slice(gap).includes(true)) {
    failures.push(`row ${rule + 1}: the detail text of "${label}" has a blank row inside it`);
  }

  // The list ends where two blank rows stand: one blank row is the gap between two sections. Its
  // bottom scroll marker counts with it, over the rows a heading kept with its first row leaves.
  let end = list;
  for (let y = list + 1; y < rule; y += 1) {
    if (blank(y)) continue;
    if (y - end > 2 && !inner(y).startsWith('↓')) break;
    end = y;
  }
  for (let y = end + 1; y < rule; y += 1) {
    if (!blank(y)) {
      failures.push(`row ${y + 1}: "${inner(y)}" stands between the list and the detail block`);
    }
  }
  return { overlay: true, detail: true, failures };
}
