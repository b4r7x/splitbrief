import {
  padTerminalDisplayTextEnd,
  truncateTerminalDisplayText,
} from '../../utils/display-text/truncate.js';
import { getTerminalCellWidth, segmentsForRowText } from '../../utils/display-text/width.js';
import { stripTerminalControls } from '../../utils/display-text/sanitize.js';
import { wrapPathAware } from '../../utils/display-text/wrap.js';
import { fitRowValue, LIST_ROW_END, LIST_ROW_GAP, LIST_ROW_LEAD } from './fit.js';
import { fitKeyLegend } from '../key-legend.js';
import type { TextTone } from '../../core/theme/tone-color.js';
import type { TextSpan } from '../text-spans.js';
import type { ScrollDirection } from '../pickers/scroll-window.js';

interface ListRowFields {
  name: string;
  metadata?: string | undefined;
  metadataTone?: TextTone | undefined;
  checked?: boolean | undefined;
  treeLead?: string | undefined;
  keepWhole?: 'label' | 'metadata' | undefined;
  maxWidth?: number | undefined;
  wrapName?: boolean;
  key?: string | undefined;
  trailingParts?: readonly TextSpan[] | undefined;
  description?: string | null | undefined;
  descriptionBelow?: boolean;
  /** The description stays on the name's row, cut with `…` where it runs past the row's end. */
  oneRow?: boolean;
  hint?: string | null | undefined;
  trailing?: string | null | undefined;
  /** A shortcut or recommendation that yields to the name and description. */
  badge?: string | null | undefined;
  /** Names in the same group share a column, even across category headings. */
  group?: string | undefined;
}

export type ListRowModel = ListRowFields &
  (
    | { nameParts?: undefined; nameTruncate?: 'path' | 'shortcut' | undefined }
    | { nameParts?: readonly TextSpan[] | undefined; nameTruncate?: undefined }
  );

export interface ListLine {
  row: number;
  part: number;
  keyCell: string;
  name: string;
  nameParts: ListRowModel['nameParts'];
  description: string;
  trailing: string;
  trailingGap: string;
  trailingParts: ListRowModel['trailingParts'];
  /** The blank cells after the trailing text, the mirror of the lead. */
  end: number;
  cells: number;
}

/**
 * The cells a mark drawn on the right side of the line keeps free after it. A line with trailing
 * text already counts them in `cells`.
 */
export function markEnd(line: ListLine): number {
  return line.trailing ? 0 : line.end;
}

/**
 * The mark of the rows a list with no row left for a scroll line hides, drawn after a row that
 * takes `cells` of `width`: its words where the cells left after the gap hold them, else its arrows.
 */
export function scrollMark(direction: ScrollDirection, width: number, cells: number): string {
  const arrows = direction === 'both' ? '↑↓' : direction === 'up' ? '↑' : '↓';
  const words = `${arrows} more`;
  return getTerminalCellWidth(words) <= width - cells - LIST_ROW_GAP ? words : arrows;
}

/**
 * The line with that mark after its trailing text. The name and description give up their cells
 * to the mark first; the trailing text is cut only where the row keeps no other cell for them.
 */
export function withScrollMark(
  line: ListLine,
  direction: ScrollDirection | undefined,
  width: number,
  clipped: boolean,
): ListLine {
  if (direction === undefined) return line;
  const gap = ' '.repeat(LIST_ROW_GAP);
  const mark = scrollMark(direction, width, line.cells + markEnd(line) + Number(clipped));
  if (!line.trailing)
    return { ...line, trailing: mark, trailingGap: gap, trailingParts: undefined };
  // The cells the gap and the mark need past the row's end once its text keeps one cell, if any.
  const over =
    line.cells +
    LIST_ROW_GAP +
    getTerminalCellWidth(mark) -
    width -
    Math.max(0, getTerminalCellWidth(line.name + line.description) - 1);
  const trailing =
    over > 0
      ? truncateTerminalDisplayText(line.trailing, getTerminalCellWidth(line.trailing) - over)
      : line.trailing;
  return {
    ...line,
    trailing: trailing + gap + mark,
    trailingParts: line.trailingParts && [
      ...segmentsForRowText(line.trailingParts, trailing),
      { text: gap + mark, tone: 'textDim' },
    ],
  };
}

export interface ListFrame {
  width: number;
  marker?: boolean;
  nameColumnLimit?: number;
  /**
   * False when no blank cells follow a row's right side: the list draws a scroll gutter in its
   * highlight after each row, or a row's highlight ends at its text.
   */
  end?: boolean;
}

export function planListRows(rows: readonly ListRowModel[], frame: ListFrame): ListLine[] {
  const width = Math.max(1, frame.width);
  const names = new Map<string, number>();
  let keyWidth = 0;
  for (const row of rows) {
    const group = row.group ?? '';
    names.set(group, Math.max(names.get(group) ?? 0, getTerminalCellWidth(row.name)));
    keyWidth = Math.max(keyWidth, getTerminalCellWidth(row.key ?? ''));
  }
  const lead = (frame.marker === false ? 0 : LIST_ROW_LEAD) + (keyWidth ? keyWidth + 2 : 0);
  const end = frame.end === false ? 0 : LIST_ROW_END;
  return rows.flatMap((row, index) => {
    const groupWidth = names.get(row.group ?? '') ?? 0;
    const keyCell = keyWidth ? padTerminalDisplayTextEnd(row.key ?? '', keyWidth + 2) : '';
    const rowWidth = Math.min(width, row.maxWidth ?? width);
    const fitted =
      row.metadata ||
      row.checked !== undefined ||
      row.treeLead ||
      (row.keepWhole && !row.description) ||
      row.nameTruncate === 'path'
        ? fitRowValue(row, rowWidth - lead, end)
        : row;
    const plan = (trailing: string) =>
      planRow(
        fitted,
        index,
        groupWidth,
        { width: rowWidth, keyCell, lead, end, nameColumnLimit: frame.nameColumnLimit },
        trailing,
      );
    if (!row.badge) return plan(fitted.trailing ?? '');
    const plain = plan('');
    const marked = plan(row.badge);
    return marked.length === plain.length &&
      marked[0]?.name === plain[0]?.name &&
      marked[0]?.trailing === row.badge
      ? marked
      : plain;
  });
}

function planRow(
  row: ListRowModel,
  index: number,
  groupWidth: number,
  frame: {
    width: number;
    keyCell: string;
    lead: number;
    end: number;
    nameColumnLimit: number | undefined;
  },
  suffixText: string,
): ListLine[] {
  const { width, keyCell, lead, end, nameColumnLimit } = frame;
  const room = Math.max(1, width - lead);
  const name = stripTerminalControls(row.name, { preserveLineBreaks: row.wrapName }).trimEnd();
  const trailingGap = suffixText.trim() ? ' '.repeat(LIST_ROW_GAP) : '';
  const trailing = truncateTerminalDisplayText(
    suffixText,
    Math.max(0, room - 1 - trailingGap.length - end),
  );
  const tail = trailing ? getTerminalCellWidth(trailing) + trailingGap.length + end : 0;
  const hasDescription = Boolean(row.description || row.hint);
  const labelRoom = Math.max(1, room - tail);
  const cap = nameColumnLimit ?? width * 0.4;
  const keepLabel = row.keepWhole === 'label';
  const columnWidth = Math.min(groupWidth, Math.round(cap));
  // A name can use the rounded cell of the gap without moving the description column.
  const column = Math.min(groupWidth, Math.floor(cap)) + 2;
  const beside = labelRoom - column;
  const minimumDetail =
    nameColumnLimit === undefined
      ? 20
      : Math.min(20, getTerminalCellWidth(row.description ?? row.hint ?? ''));
  const below = hasDescription && !row.oneRow && (row.descriptionBelow || beside < minimumDetail);
  const useColumn = hasDescription && !row.descriptionBelow && !(below && keepLabel);
  const nameWidth = useColumn ? Math.min(columnWidth, labelRoom) : labelRoom;
  const label =
    row.nameTruncate === 'shortcut'
      ? fitKeyLegend(
          name.split(', ').map((text) => ({ text, separator: ', ' })),
          nameWidth,
        ).text
      : truncateTerminalDisplayText(name, nameWidth);
  const detailWidth = below ? room : Math.max(1, beside);
  const detail = stripTerminalControls(row.description ?? '');
  const withHint = row.hint ? [detail, row.hint].filter(Boolean).join('  ') : detail;
  const description = getTerminalCellWidth(withHint) <= detailWidth ? withHint : detail;
  // A cut ends where a value on the right of the row ends, so the row's end stays blank. A row
  // with no room for one cell of the text before the `…` shows no description.
  const cutWidth = trailing ? beside : beside - end;
  const lines = !description
    ? []
    : !row.oneRow
      ? wrapPathAware(description, detailWidth).split('\n')
      : getTerminalCellWidth(description) <= beside
        ? [description]
        : cutWidth > 1
          ? [truncateTerminalDisplayText(description, cutWidth)]
          : [];
  const head = lines[0] ?? '';
  // Only the first line carries the trailing text, so the lines below it wrap at the full width.
  const wrapped =
    below || !trailing || lines.length < 2
      ? lines
      : [
          head,
          ...wrapPathAware(
            description.slice(head.length).replace(/^[ \n]/u, ''),
            room - column,
          ).split('\n'),
        ];
  const trailingOnLast = row.wrapName && !hasDescription;
  const nameLines = row.wrapName
    ? wrapPathAware(name, trailingOnLast ? room : nameWidth).split('\n')
    : [label];
  if (trailingOnLast && trailing && getTerminalCellWidth(nameLines.at(-1) ?? '') + tail > room) {
    nameLines.push('');
  }
  const detailStart = below ? nameLines.length : 0;
  const count = Math.max(nameLines.length, detailStart + wrapped.length);
  return Array.from({ length: count }, (_, part) => {
    const line = wrapped[part - detailStart] ?? '';
    const first = part === 0;
    const text = nameLines[part] ?? '';
    const prefix = first ? keyCell : ' '.repeat(getTerminalCellWidth(keyCell));
    const padding =
      below || !line ? '' : ' '.repeat(Math.max(0, column - getTerminalCellWidth(text)));
    const suffix = part === (trailingOnLast ? nameLines.length - 1 : 0) ? trailing : '';
    return {
      row: index,
      part,
      keyCell: prefix,
      name: text,
      nameParts: first ? row.nameParts : undefined,
      description: padding + line,
      trailing: suffix,
      trailingGap: suffix ? trailingGap : '',
      trailingParts: suffix ? row.trailingParts : undefined,
      end,
      cells: lead + getTerminalCellWidth(text + padding + line) + (suffix ? tail : 0),
    };
  });
}
