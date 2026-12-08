import wrapAnsi from 'wrap-ansi';
import type { Publication } from './publication.js';
import { getTerminalCellWidth, splitTerminalGraphemes } from './width.js';

export function wrapHard(text: string, width: number): string {
  return wrapAnsi(text, width, { trim: false, hard: true });
}

const PATH_SEGMENT = /[^/]*\/|[^/]+/gu;
const PRINTABLE_ASCII_LINE = /^[ -~]*$/;

export interface WrapPathAwareLineOptions {
  continuationWidth?: number;
  dropSeparator?: string;
}

function protectedRanges(source: string | Publication): readonly { start: number; end: number }[] {
  if (typeof source === 'string') return [];
  const ranges: { start: number; end: number }[] = [];
  let offset = 0;
  for (const part of source.parts) {
    const length = typeof part === 'string' ? part.length : part.command.length;
    if (typeof part !== 'string' && length > 0) {
      ranges.push({ start: offset, end: offset + length });
    }
    offset += length;
  }
  return ranges;
}

/**
 * The widest run `wrapPathAware` keeps whole at `width`: a word that fits, else a path segment of it
 * that fits. A box narrower than this run cuts it.
 */
export function widestPathAwareUnit(text: string, width: number): number {
  const maxCells = Math.max(1, width);
  const units = text
    .split(/[ \n]/u)
    .flatMap((word) =>
      getTerminalCellWidth(word) <= maxCells
        ? [word]
        : Array.from(word.matchAll(PATH_SEGMENT), ([segment]) => segment),
    );
  return Math.max(0, ...units.map(getTerminalCellWidth).filter((cells) => cells <= maxCells));
}

/** Emits contiguous spans of a display line. A dropped space can split a row into two spans. */
export function wrapPathAwareLine(
  source: string | Publication,
  width: number,
  emit: (text: string, start: number, endsRow: boolean) => void,
  options?: WrapPathAwareLineOptions,
): void {
  const text = String(source);
  const firstMaxCells = Math.max(1, width);
  if (text.length <= firstMaxCells && PRINTABLE_ASCII_LINE.test(text)) {
    emit(text, 0, true);
    return;
  }

  const continuationMaxCells = Math.max(1, options?.continuationWidth ?? width);
  const dropSeparator = options?.dropSeparator;
  const protectedSpans = dropSeparator ? protectedRanges(source) : [];
  const isProse = (from: number, to: number): boolean =>
    protectedSpans.every((span) => to <= span.start || from >= span.end);

  let rowIndex = 0;
  let start = 0;
  let current: string[] = [];
  let currentWidth = 0;
  let currentHasNonSpace = false;

  const rowMaxCells = (): number => (rowIndex === 0 ? firstMaxCells : continuationMaxCells);

  const flush = (endsRow: boolean): void => {
    const line = current.join('');
    emit(line, start, endsRow);
    start += line.length;
    current = [];
    currentWidth = 0;
    if (endsRow) {
      rowIndex += 1;
      currentHasNonSpace = false;
    }
  };

  const append = (grapheme: string): void => {
    current.push(grapheme);
    currentWidth += getTerminalCellWidth(grapheme);
    if (grapheme !== ' ') currentHasNonSpace = true;
  };

  const place = (chunk: string): void => {
    let maxCells = rowMaxCells();
    const chunkWidth = getTerminalCellWidth(chunk);
    if (chunkWidth <= maxCells) {
      if (currentWidth > 0 && currentWidth + chunkWidth > maxCells) {
        flush(true);
        maxCells = rowMaxCells();
      }
      if (chunkWidth <= maxCells) {
        for (const grapheme of splitTerminalGraphemes(chunk)) append(grapheme);
        return;
      }
    }

    for (const grapheme of splitTerminalGraphemes(chunk)) {
      const graphemeWidth = getTerminalCellWidth(grapheme);
      if (currentWidth > 0 && currentWidth + graphemeWidth > maxCells) {
        flush(true);
        maxCells = rowMaxCells();
      }
      append(grapheme);
    }
  };

  const placeWord = (word: string): void => {
    if (getTerminalCellWidth(word) <= rowMaxCells()) {
      place(word);
      return;
    }
    for (const [segment] of word.matchAll(PATH_SEGMENT)) place(segment);
  };

  const words = text.split(' ');
  const wordStarts: number[] = [];
  let cursor = 0;
  for (const word of words) {
    wordStarts.push(cursor);
    cursor += word.length + 1;
  }

  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? '';
    const wordStart = wordStarts[index] ?? 0;
    const separator = index === 0 ? '' : ' ';
    const separatorWidth = getTerminalCellWidth(separator);
    const wordWidth = getTerminalCellWidth(word);

    if (
      dropSeparator !== undefined &&
      dropSeparator !== '' &&
      index > 0 &&
      word === dropSeparator &&
      currentWidth > 0 &&
      currentHasNonSpace
    ) {
      let nextIndex = index + 1;
      while (nextIndex < words.length && words[nextIndex] === '') nextIndex += 1;
      const sepFrom = wordStart - 1;
      const sepTo =
        nextIndex < words.length ? (wordStarts[nextIndex] ?? wordStart + word.length) : text.length;
      if (isProse(sepFrom, sepTo)) {
        if (nextIndex >= words.length) {
          const trailingSpaces = words.length - 1 - index;
          if (currentWidth + separatorWidth + wordWidth + trailingSpaces <= rowMaxCells()) {
            place(separator);
            place(word);
          } else {
            break;
          }
          continue;
        }
        const nextWord = words[nextIndex] ?? '';
        const gapWidth = nextIndex - index;
        const nextWordWidth = getTerminalCellWidth(nextWord);
        if (currentWidth + separatorWidth + wordWidth + gapWidth + nextWordWidth > rowMaxCells()) {
          flush(true);
          start = wordStarts[nextIndex] ?? start;
          placeWord(nextWord);
          index = nextIndex;
          continue;
        }
      }
    }

    if (currentWidth + separatorWidth + wordWidth <= rowMaxCells()) {
      place(separator);
      place(word);
      continue;
    }

    // A kept separator alone on its row starts the next path, if that path splits at `/` anyway.
    const firstSegmentWidth = getTerminalCellWidth(word.match(PATH_SEGMENT)?.[0] ?? '');
    if (
      currentWidth > 0 &&
      current.join('') === dropSeparator &&
      wordWidth > rowMaxCells() &&
      currentWidth + separatorWidth + firstSegmentWidth <= rowMaxCells()
    ) {
      place(separator);
      placeWord(word);
      continue;
    }

    if (currentWidth > 0) flush(true);
    else if (current.length > 0) flush(false);
    start += separator.length;
    placeWord(word);
  }

  flush(true);
}

export function wrapPathAware(text: string, width: number): string {
  const lines: string[] = [];
  for (const source of text.split('\n')) {
    let line = '';
    wrapPathAwareLine(source, width, (span, _start, endsRow) => {
      line += span;
      if (endsRow) {
        lines.push(line);
        line = '';
      }
    });
  }
  return lines.join('\n');
}
