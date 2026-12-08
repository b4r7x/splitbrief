import { SOFT_SEP } from '../../../../core/separators.js';
import {
  fieldPublication,
  isPublication,
  publication,
  publicationRecord,
  slicePublication,
  type Publication,
} from '../../../../utils/display-text/publication.js';
import {
  truncateTerminalDisplayText,
  truncateTerminalDisplayTextMiddle,
} from '../../../../utils/display-text/truncate.js';
import { getTerminalCellWidth } from '../../../../utils/display-text/width.js';
import { wrapPathAwareLine } from '../../../../utils/display-text/wrap.js';
import { wrapWidthFor } from './markers.js';
import type {
  ConversationRow,
  ConversationRowKind,
  ConversationRowSegment,
  ConversationRowTone,
} from '../types.js';
import { publishedSegmentedRow } from './rows.js';
import { publishRowDisplayText, sanitizeRowDisplayText } from './text.js';

const CARD_MIN_WIDTH = 10;
const LIST_ITEM = /^- /;
const LIST_ITEM_HANG = '  ';

function displayWidth(text: string): number {
  return getTerminalCellWidth(text);
}

export interface CardBodyLineInput {
  text: string;
  tone?: ConversationRowTone;
  bold?: boolean;
  segments?: ConversationRowSegment[];
}

export interface CardBlockInput {
  keyPrefix: string;
  label: string;
  labelTone?: ConversationRowTone;
  metaSegments?: ConversationRowSegment[];
  bodyLines: CardBodyLineInput[];
  width: number;
  bodyPrefix?: string;
  // The kinds the rows will actually render with. The write budget is derived from them, so a caller
  // whose rows carry a wider leading than a card's cannot compute one width and paint another.
  topKind?: ConversationRowKind;
  bodyKind?: ConversationRowKind;
}

export interface PreparedCardRows {
  rowCount: number;
  createRows: (windowStart: number, windowEnd: number) => ConversationRow[];
}

function fittedCardHeaderSegments(input: {
  label: string;
  labelTone: ConversationRowTone;
  metaSegments: ConversationRowSegment[] | undefined;
  width: number;
}): ConversationRowSegment[] {
  if (input.width <= 0) return [];
  if (input.metaSegments === undefined || input.metaSegments.length === 0) {
    const text = truncateTerminalDisplayText(input.label, input.width);
    return [
      {
        text: `${text}${' '.repeat(Math.max(0, input.width - displayWidth(text)))}`,
        tone: input.labelTone,
        bold: true,
      },
    ];
  }

  const separator = '  ';
  const separatorWidth = displayWidth(separator);
  const metaWidth = input.metaSegments.reduce(
    (sum, segment) => sum + displayWidth(segment.text),
    0,
  );
  const labelBudget =
    metaWidth + separatorWidth < input.width
      ? input.width - metaWidth - separatorWidth
      : Math.max(1, Math.floor(input.width / 2));
  const segments: ConversationRowSegment[] = [];
  const label = truncateTerminalDisplayTextMiddle(input.label, labelBudget);
  let used = displayWidth(label);

  segments.push({ text: label, tone: input.labelTone, bold: true });
  if (used < input.width) {
    const fittedSeparator = ' '.repeat(Math.min(separatorWidth, input.width - used));
    segments.push({ text: fittedSeparator, tone: input.labelTone, bold: true });
    used += displayWidth(fittedSeparator);
  }

  for (const segment of input.metaSegments) {
    if (used >= input.width) break;
    const text = truncateTerminalDisplayText(segment.text, input.width - used);
    if (text.length === 0) continue;
    segments.push({ ...segment, text });
    used += displayWidth(text);
  }

  if (used < input.width) {
    segments.push({ text: ' '.repeat(input.width - used), tone: 'text' });
  }

  return segments;
}

// A soft wrap drops a prose separator. A project path keeps its punctuation.
function wrappedCardBodyLines(
  source: string | Publication,
  width: number,
): (string | Publication)[] {
  let sourceStart = 0;
  return String(source)
    .split('\n')
    .flatMap((sourceLine) => {
      const hang = LIST_ITEM.test(sourceLine) ? LIST_ITEM_HANG : '';
      const lineSource = slicePublication(source, sourceStart, sourceStart + sourceLine.length);
      const lines: (string | Publication)[] = [];
      let current: string | Publication | undefined;
      wrapPathAwareLine(
        lineSource,
        width - hang.length,
        (span, start, endsRow) => {
          const piece = slicePublication(lineSource, start, start + span.length);
          current =
            current === undefined
              ? piece
              : typeof current === 'string' && typeof piece === 'string'
                ? current + piece
                : publication(current, piece);
          if (!endsRow) return;
          const row = current;
          current = undefined;
          if (hang && lines.length > 0) {
            lines.push(isPublication(row) ? publication(hang, row) : hang + row);
          } else {
            lines.push(row);
          }
        },
        { dropSeparator: SOFT_SEP.trim() },
      );
      sourceStart += sourceLine.length + 1;
      return lines;
    });
}

// Segments pass through whole. Re-mapping them field by field is how a caller's href reached the
// card and never reached a row: the artifact filename rendered as plain text and every test that
// asserted on text and tone still passed.
function cardBodySegments(body: CardBodyLineInput): ConversationRowSegment[] {
  if (body.segments !== undefined && body.segments.length > 0) return body.segments;
  return [
    {
      text: body.text,
      tone: body.tone ?? 'text',
      ...(body.bold === true ? { bold: true } : {}),
    },
  ];
}

function cardBodyRowSegments(
  segments: ConversationRowSegment[],
  wrappedText: string | Publication,
  body: CardBodyLineInput,
  offset: number,
): ConversationRowSegment[] {
  const only = segments[0];
  if (segments.length === 1 && only !== undefined) {
    return [publicationRecord({ ...only, text: wrappedText })];
  }

  const plain = String(wrappedText);
  if (plain === segments.map((segment) => segment.text).join('')) {
    return segments;
  }

  if (offset > 0) {
    return [publicationRecord({ text: wrappedText, tone: body.tone ?? 'textDim' })];
  }

  return [publicationRecord({ text: wrappedText, tone: segments[0]?.tone ?? 'text' })];
}

// Sanitizing and wrapping happen once, when the block is built; createRows only slices. Doing the
// wrap inside createRows made every scroll step re-walk the card's whole body.
export function prepareCardRows(input: CardBlockInput): PreparedCardRows {
  const width = Math.max(CARD_MIN_WIDTH, input.width);
  const topKind = input.topKind ?? 'card-top';
  const bodyKind = input.bodyKind ?? 'card-body';
  const headerWidth = wrapWidthFor(topKind, width);
  const bodyPrefix = input.bodyPrefix ?? '  ';
  const bodyWrapWidth = Math.max(
    1,
    wrapWidthFor(bodyKind, width) - getTerminalCellWidth(bodyPrefix),
  );
  const metaSegments =
    input.metaSegments === undefined
      ? undefined
      : input.metaSegments.map((segment) => ({
          ...segment,
          text: sanitizeRowDisplayText(segment.text),
        }));
  const headerSegments = fittedCardHeaderSegments({
    label: sanitizeRowDisplayText(input.label),
    labelTone: input.labelTone ?? 'textDim',
    metaSegments,
    width: headerWidth,
  });
  const bodies = input.bodyLines.map((body) => {
    const segments = cardBodySegments(body);
    const source =
      body.segments !== undefined && body.segments.length > 0
        ? segments.map((segment) => segment.text).join('')
        : fieldPublication(body, 'text', body.text);
    return {
      body,
      segments,
      // Whole words, measured in the cells the rows paint: only a word wider than the row breaks.
      lines: wrappedCardBodyLines(publishRowDisplayText(source), bodyWrapWidth),
    };
  });
  const rowCount = bodies.reduce((count, entry) => count + entry.lines.length, 1);

  return {
    rowCount,
    createRows: (windowStart, windowEnd) => {
      const rows: ConversationRow[] = [];
      const start = Math.max(0, windowStart);
      const end = Math.max(start, windowEnd);
      let rowIndex = 0;

      if (rowIndex >= start && rowIndex < end) {
        rows.push(publishedSegmentedRow(`${input.keyPrefix}-top`, headerSegments, topKind));
      }
      rowIndex += 1;

      for (const [index, entry] of bodies.entries()) {
        if (rowIndex >= end) return rows;
        const from = Math.max(0, start - rowIndex);
        const to = Math.min(entry.lines.length, end - rowIndex);
        for (let offset = from; offset < to; offset += 1) {
          const text = entry.lines[offset] ?? '';
          rows.push(
            publishedSegmentedRow(
              `${input.keyPrefix}-body-${index}-${offset}`,
              [
                ...(bodyPrefix === '' ? [] : [{ text: bodyPrefix, tone: 'text' as const }]),
                ...cardBodyRowSegments(entry.segments, text, entry.body, offset),
              ],
              bodyKind,
            ),
          );
        }
        rowIndex += entry.lines.length;
      }

      return rows;
    },
  };
}
