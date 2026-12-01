import { PALETTES } from '../../src/core/theme/palette.js';
import { glyph } from '../../src/lib/glyphs.js';
import { ELLIPSIS } from '../../src/utils/display-text/truncate.js';
import type { Cell } from './contracts/cells.js';

/**
 * The rule: a list row with a highlight opens with the bar, and its right-side value ends 2 cells
 * before the right edge of the highlight, the mirror of the bar and the blank after it. The rows
 * of the list that are not selected keep the same end, and a check ends exactly there. A scrollbar
 * glyph that a list draws inside its highlight is not a value. On the left, the bar takes the lead
 * column and the text of the selected row starts in a column where the other rows start text.
 * When a list's only row is directly under a divider, over a divider or the blank feedback row, and
 * ends with its own inline mark, the mark ends exactly at the highlight edge. The panel reserves
 * end cells only when it has a title row, so the inline row gives those cells to the selected
 * action.
 */

const SELECTION = PALETTES.dark.swatches.selectionBg.truecolor;
const BAR = glyph('liveBar', 'unicode');
const CHECK = glyph('check', 'unicode');
const SCROLL_GLYPHS = new Set([glyph('scrollThumb', 'unicode'), glyph('scrollTrack', 'unicode')]);
/** The blank cells a value keeps before the edge of its highlight. */
export const END = 2;
/**
 * The cells of a check column that no row in view checks: the values of such a list end that much
 * earlier. A right column is exact only where two values end in it from different starts; equal
 * descriptions start and end together.
 */
const CHECK_SLOT = 2;
/**
 * A mark one blank after other text that stands in its own column: the scroll count the composer
 * completion draws after a cut description line, and the check a picker draws after its chevron.
 */
const OWN_COLUMN = new RegExp(`^(.*\\S) ([↑↓]\\d+|${CHECK})$`, 'u');
const OWN_MARK = new RegExp(`^([↑↓]\\d+|${CHECK})$`, 'u');
/** The blank cells between a label and its description. */
const LABEL_GAP = 2;
const BOX_CORNER = /[╭╮╰╯]/u;
/** The line under or over a list that counts the rows out of view. */
const SCROLL_NOTE = /^[↑↓](?: \d+)? more$/u;
/** The mark of the rows out of view that a list with no row left for it draws at a row's end. */
const ROW_END_MARK = /^(?:↑↓|↑|↓)(?: more)?$/u;
const PANEL_DIVIDER = /^[─━].*[─━]$/u;

interface Segment {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

interface RightValue {
  readonly y: number;
  readonly value: Segment;
  readonly kind: 'mark' | 'apart' | 'tail' | 'gap';
}

export interface Highlight {
  readonly rows: readonly number[];
  readonly start: number;
  readonly end: number;
}

export interface ListRowEndResult {
  readonly lists: number;
  readonly values: number;
  readonly failures: readonly string[];
}

const isBlank = (cell: Cell | undefined): boolean =>
  cell === undefined || (!cell.continuation && cell.grapheme.trim() === '');

function hexOf(cell: Cell): string | undefined {
  const { background } = cell;
  if (background.kind !== 'rgb') return undefined;
  return `#${[background.red, background.green, background.blue]
    .map((part) => part.toString(16).padStart(2, '0'))
    .join('')}`;
}

const selected = (cell: Cell | undefined): boolean =>
  cell !== undefined && hexOf(cell) === SELECTION;

/** Each run of selected cells that opens with the bar, with the rows below it that share it. */
export function highlights(grid: readonly (readonly Cell[])[]): Highlight[] {
  const found: Highlight[] = [];
  for (const [y, row] of grid.entries()) {
    let x = 0;
    while (x < row.length) {
      if (!selected(row[x])) {
        x += 1;
        continue;
      }
      const start = x;
      while (selected(row[x])) x += 1;
      const open = found.find(
        (span) => span.start === start && span.end === x && span.rows.at(-1) === y - 1,
      );
      if (open !== undefined) (open.rows as number[]).push(y);
      else if (row[start]?.grapheme === BAR) found.push({ rows: [y], start, end: x });
    }
  }
  return found;
}

/** The ink of one row between two columns, split where two or more blank cells stand. */
function segments(row: readonly Cell[], from: number, to: number): Segment[] {
  const found: Segment[] = [];
  let current: { start: number; end: number; text: string } | undefined;
  let blanks = 0;
  for (let x = from; x < to; x += 1) {
    const cell = row[x];
    const ink = !(x === to - 1 && SCROLL_GLYPHS.has(cell?.grapheme ?? '')) && !isBlank(cell);
    if (!ink) {
      blanks += 1;
      if (current !== undefined && blanks >= 2) {
        found.push(current);
        current = undefined;
      }
      continue;
    }
    const text = cell?.grapheme ?? '';
    if (current === undefined) current = { start: x, end: x, text };
    else current = { ...current, end: x, text: current.text + ' '.repeat(blanks) + text };
    blanks = 0;
  }
  if (current !== undefined) found.push(current);
  const last = found.at(-1);
  const mark = last === undefined ? null : OWN_COLUMN.exec(last.text);
  if (last === undefined || mark === null) return found;
  const [, head = '', tail = ''] = mark;
  return [
    ...found.slice(0, -1),
    { start: last.start, end: last.end - tail.length - 1, text: head },
    { start: last.end - tail.length + 1, end: last.end, text: tail },
  ];
}

/** A row of the list: blank lead cells, then ink where the selected row has its label. */
function kindOf(row: readonly Cell[], span: Highlight, lead: number) {
  const leadBlank = Array.from({ length: lead }, (_, i) => row[span.start + i]).every(isBlank);
  if (leadBlank && !isBlank(row[span.start + lead])) return 'row' as const;
  if (leadBlank && segments(row, span.start, span.end).length > 0) return 'continuation' as const;
  if (!isBlank(row[span.start])) return 'header' as const;
  return 'gap' as const;
}

/**
 * The rows of the list around a highlight: list rows and the lines they wrap onto, through at
 * most two header or blank rows between them. A divider, the corner of a box drawn over the list,
 * or any other row ends the list.
 */
function listRows(grid: readonly (readonly Cell[])[], span: Highlight, lead: number): number[] {
  const rows = [...span.rows];
  for (const step of [-1, 1]) {
    let pending: number[] = [];
    for (let y = (step < 0 ? span.rows[0] : span.rows.at(-1)) ?? 0; ; ) {
      y += step;
      const row = grid[y];
      if (row === undefined || selected(row[span.start]) || BOX_CORNER.test(textOf(row, span))) {
        break;
      }
      const kind = kindOf(row, span, lead);
      if (kind === 'row' || (kind === 'continuation' && pending.length === 0)) {
        rows.push(...pending, y);
        pending = [];
      } else if (pending.length < 2 && !isDivider(row, span)) pending.push(y);
      else break;
    }
  }
  return rows.toSorted((a, b) => a - b);
}

function isDivider(row: readonly Cell[], span: Highlight): boolean {
  const text = row
    .slice(span.start, span.end)
    .map((cell) => cell.grapheme)
    .join('')
    .trim();
  return text.length > 1 && /^[─━]+$/u.test(text.replace(/^\S+ /u, ''));
}

const textOf = (row: readonly Cell[], span: Highlight): string =>
  row
    .slice(span.start, span.end)
    .map((cell) => cell.grapheme)
    .join('')
    .trimEnd();

/**
 * The right-side value of each row: its last segment beside other ink. A segment is a description
 * instead when it starts in a column where segments of other lengths start too, when it is cut
 * after a whole label (a list cuts its label before its value), or when it stands at the label gap
 * and ends in a column no other row ends in. A segment at the gap after a description is the tail
 * of that description, such as an argument hint, unless it ends where a value apart from its text
 * ends. A check and a scroll count are always values. A row's only segment is a value when it
 * starts right of the text column, in a column where no segment of another length starts.
 */
function rightValues(
  grid: readonly (readonly Cell[])[],
  rows: readonly number[],
  span: Highlight,
  lead: number,
): { y: number; value: Segment }[] {
  const split = rows.map((y) => ({
    y,
    parts: segments(grid[y] ?? [], span.start + lead, span.end),
  }));
  const ends = new Map<number, Set<number>>();
  for (const { parts } of split) {
    for (const part of parts)
      ends.set(part.start, (ends.get(part.start) ?? new Set()).add(part.end));
  }
  const lastEnds = split.map(({ parts }) => parts.at(-1)?.end);
  const found = split.flatMap(({ y, parts }): RightValue[] => {
    const value = parts.at(-1);
    const before = parts.at(-2);
    if (value === undefined) return [];
    if (before === undefined) {
      // A value the list moves to its own row, under a name it does not fit beside.
      return value.start > span.start + lead && ends.get(value.start)?.size === 1
        ? [{ y, value, kind: 'apart' }]
        : [];
    }
    if (OWN_MARK.test(value.text)) return [{ y, value, kind: 'mark' }];
    if ((ends.get(value.start)?.size ?? 0) > 1) return [];
    if (value.text.endsWith(ELLIPSIS) && !before.text.endsWith(ELLIPSIS)) return [];
    if (value.start - before.end - 1 > LABEL_GAP) return [{ y, value, kind: 'apart' }];
    return [{ y, value, kind: parts.length > 2 ? 'tail' : 'gap' }];
  });
  const apartEnds = new Set(
    found.flatMap(({ kind, value }) => (kind === 'apart' ? [value.end] : [])),
  );
  return found.filter(
    ({ kind, value }) =>
      kind === 'mark' ||
      kind === 'apart' ||
      apartEnds.has(value.end) ||
      (kind === 'gap' && lastEnds.filter((end) => end === value.end).length > 1),
  );
}

function oneRowPanelMark(
  grid: readonly (readonly Cell[])[],
  rows: readonly number[],
  span: Highlight,
  lead: number,
): Segment | undefined {
  const [y] = rows;
  if (rows.length !== 1 || y === undefined) return undefined;
  const [above, below] = [grid[y - 1], grid[y + 1]].map(
    (row) =>
      row
        ?.map((cell) => cell.grapheme)
        .join('')
        .trim() ?? '',
  );
  // A panel that leaves the transcript no row stands on the blank feedback row: the rule under the
  // transcript does not draw.
  const alone =
    PANEL_DIVIDER.test(above ?? '') && (below === '' || PANEL_DIVIDER.test(below ?? ''));
  if (!alone) return undefined;
  const mark = segments(grid[y] ?? [], span.start + lead, span.end).at(-1);
  return mark !== undefined && ROW_END_MARK.test(mark.text) ? mark : undefined;
}

export function checkListRowEnds(grid: readonly (readonly Cell[])[]): ListRowEndResult {
  const failures: string[] = [];
  let lists = 0;
  let values = 0;
  for (const span of highlights(grid)) {
    const first = grid[span.rows[0] ?? 0] ?? [];
    const lead = isBlank(first[span.start + 1]) ? 2 : 1;
    const rows = listRows(grid, span, lead);
    const mark = oneRowPanelMark(grid, rows, span, lead);
    const found =
      mark === undefined ? rightValues(grid, rows, span, lead) : [{ y: rows[0] ?? 0, value: mark }];
    if (found.length === 0) continue;
    lists += 1;
    values += found.length;
    const [top = 0] = span.rows;
    const opening = first.findIndex((cell, x) => x > span.start && !isBlank(cell));
    // The other rows by either lead, so a selected row that moves its text does not hide them.
    const others = new Set([...listRows(grid, span, 1), ...listRows(grid, span, 2)]);
    const textStarts = new Set(
      [...others].flatMap((y) =>
        span.rows.includes(y) || SCROLL_NOTE.test(textOf(grid[y] ?? [], span).trim())
          ? []
          : segments(grid[y] ?? [], span.start, span.end).map(({ start }) => start),
      ),
    );
    if (textStarts.size > 0 && !textStarts.has(opening)) {
      failures.push(
        `row ${top}: "${textOf(first, span)}" starts ${opening - span.start} cells after the bar, where no other row of its list starts`,
      );
    }
    const edge = span.end - 1 - (mark === undefined ? END : 0);
    const column = Math.max(...found.map(({ value }) => value.end));
    const starts = new Set(
      found.flatMap(({ value }) => (value.end === column ? [value.start] : [])),
    );
    const offColumn = starts.size > 1 && column !== edge && column !== edge - CHECK_SLOT;
    for (const { y, value } of found) {
      if (
        value.end > edge ||
        ((value.text === CHECK || value === mark) && value.end !== edge) ||
        (offColumn && value.end === column)
      ) {
        failures.push(
          `row ${y}: "${textOf(grid[y] ?? [], span)}" ends ${span.end - 1 - value.end} cells before the highlight edge`,
        );
      }
    }
  }
  return { lists, values, failures };
}
