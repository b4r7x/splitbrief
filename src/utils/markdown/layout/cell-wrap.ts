import {
  getTerminalCellWidth,
  wrapTerminalGraphemes,
  splitTerminalGraphemes,
} from '../../display-text/width.js';
import { assertNever } from '../../type-guards.js';
import type {
  MarkdownLayoutSegment,
  MarkdownTableAlignment,
  MarkdownLayoutLine,
} from '../types.js';
import {
  appendSegment,
  appendWrappedText,
  measureSegments,
  trimTrailingSpace,
  wordPieces,
} from './segments.js';

// Where a token too wide for its column may break before the layout resorts to cutting
// graphemes. The break lands after the punctuation, so the reader keeps the boundary that
// separates the two halves instead of finding a path sliced mid-segment.
const CELL_BREAK_RUN = /[^/\-_.]*[/\-_.]+|[^/\-_.]+/g;

// A cell wraps on words like every other block. A token wider than its column breaks at its
// punctuation first, and only a run with no punctuation left in it falls through to the
// grapheme split, because by then there is nowhere else for it to break.
export function wrapCellSegments(
  segments: readonly MarkdownLayoutSegment[],
  maxWidth: number,
): MarkdownLayoutSegment[][] {
  const lines: MarkdownLayoutSegment[][] = [[]];
  let lineWidth = 0;

  const appendPart = (segment: MarkdownLayoutSegment, text: string) => {
    const line = lines[lines.length - 1];
    if (line === undefined) return;
    appendSegment(line, { ...segment, text });
    lineWidth += getTerminalCellWidth(text);
  };

  const appendWidePart = (segment: MarkdownLayoutSegment, part: string) => {
    const lineTexts: string[][] = [[]];
    let width = lineWidth;
    const breakLine = () => {
      lineTexts.push([]);
      width = 0;
    };
    const add = (text: string) => {
      lineTexts.at(-1)?.push(text);
      width += getTerminalCellWidth(text);
    };
    for (const run of part.match(CELL_BREAK_RUN) ?? [part]) {
      const runWidth = getTerminalCellWidth(run);
      if (width > 0 && width + runWidth > maxWidth) breakLine();
      if (runWidth <= maxWidth) {
        add(run);
        continue;
      }
      wrapTerminalGraphemes({
        graphemes: splitTerminalGraphemes(run),
        maxWidth,
        initialWidth: width,
        flush: () => {
          breakLine();
          return 0;
        },
        append: add,
      });
    }
    const pieces = wordPieces(
      segment,
      lineTexts.map((texts) => texts.join('')),
    );
    for (const [index, piece] of pieces.entries()) {
      if (index > 0) {
        lines.push([]);
        lineWidth = 0;
      }
      if (piece.text.length > 0) appendPart(piece, piece.text);
    }
  };

  for (const segment of segments) {
    for (const part of segment.text.split(/(\s+)/)) {
      if (part.length === 0) continue;
      const partWidth = getTerminalCellWidth(part);

      if (/^\s+$/.test(part)) {
        if (lineWidth === 0) continue;
        if (lineWidth + partWidth > maxWidth) {
          lines.push([]);
          lineWidth = 0;
          continue;
        }
        appendPart(segment, part);
        continue;
      }

      if (partWidth > maxWidth) {
        appendWidePart(segment, part);
        continue;
      }

      if (lineWidth > 0 && lineWidth + partWidth > maxWidth) {
        lines.push([]);
        lineWidth = 0;
      }
      appendPart(segment, part);
    }
  }

  return lines;
}

function hardWrapSegments(
  segments: readonly MarkdownLayoutSegment[],
  maxWidth: number,
): MarkdownLayoutSegment[][] {
  const lines: MarkdownLayoutSegment[][] = [[]];
  let lineWidth = 0;

  for (const segment of segments) {
    appendWrappedText({
      segment,
      text: segment.text,
      maxWidth,
      lineWidth: () => lineWidth,
      continuationWidth: 0,
      newLine: () => {
        lines.push([]);
        lineWidth = 0;
      },
      append: (piece) => {
        const line = lines[lines.length - 1];
        if (line === undefined) return;
        appendSegment(line, piece);
        lineWidth += getTerminalCellWidth(piece.text);
      },
    });
  }

  return lines;
}

export function padCellLine(
  segments: readonly MarkdownLayoutSegment[],
  columnWidth: number,
  alignment: MarkdownTableAlignment,
): MarkdownLayoutSegment[] {
  const pad = Math.max(0, columnWidth - measureSegments(segments));
  if (pad === 0) return [...segments];

  switch (alignment) {
    case 'left':
      return [...segments, paddingSegment(pad)];
    case 'right':
      return [paddingSegment(pad), ...segments];
    case 'center': {
      const left = Math.floor(pad / 2);
      const right = pad - left;
      return left > 0
        ? [paddingSegment(left), ...segments, paddingSegment(right)]
        : [...segments, paddingSegment(right)];
    }
    default:
      return assertNever(alignment);
  }
}

function paddingSegment(width: number): MarkdownLayoutSegment {
  return { kind: 'tableBorder', text: ' '.repeat(width) };
}

export function clampLineToWidth(
  segments: MarkdownLayoutSegment[],
  width: number,
): MarkdownLayoutLine[] {
  if (measureSegments(segments) <= width) return [{ segments }];
  return hardWrapSegments(segments, width).map((lineSegments) => ({
    segments: trimTrailingSpace(lineSegments),
  }));
}
