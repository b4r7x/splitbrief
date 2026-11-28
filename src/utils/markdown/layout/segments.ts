import {
  getTerminalCellWidth,
  splitTerminalGraphemes,
  wrapTerminalGraphemes,
} from '../../display-text/width.js';
import { assertNever } from '../../type-guards.js';
import type { MarkdownInlineToken, MarkdownLayoutLine, MarkdownLayoutSegment } from '../types.js';

type WrapMode = 'word' | 'hard';

interface WrapPart {
  segment: MarkdownLayoutSegment;
  text: string;
}

export function appendSegment(
  target: MarkdownLayoutSegment[],
  segment: MarkdownLayoutSegment,
): void {
  if (segment.text.length === 0) return;
  const last = target[target.length - 1];
  if (
    last?.kind === segment.kind &&
    last.href === segment.href &&
    last.scope === segment.scope &&
    last.cut === segment.cut
  ) {
    target[target.length - 1] = { ...last, text: `${last.text}${segment.text}` };
    return;
  }
  target.push({ ...segment });
}

export function inlineTokenToSegment(token: MarkdownInlineToken): MarkdownLayoutSegment {
  switch (token.kind) {
    case 'text':
      return { kind: 'text', text: token.text };
    case 'code':
      return { kind: 'code', text: token.text };
    case 'bold':
      return { kind: 'bold', text: token.text };
    case 'italic':
      return { kind: 'italic', text: token.text };
    case 'boldItalic':
      return { kind: 'boldItalic', text: token.text };
    case 'strikethrough':
      return { kind: 'strikethrough', text: token.text };
    case 'link':
      return { kind: 'link', text: token.text, href: token.href };
    default:
      return assertNever(token);
  }
}

export function trimTrailingSpace(
  segments: readonly MarkdownLayoutSegment[],
): MarkdownLayoutSegment[] {
  const trimmed = [...segments];
  while (trimmed.length > 0) {
    const last = trimmed[trimmed.length - 1];
    if (last === undefined) break;
    const text = last.text.replace(/\s+$/, '');
    if (text.length > 0) {
      trimmed[trimmed.length - 1] = { ...last, text };
      break;
    }
    trimmed.pop();
  }
  return trimmed;
}

export function measureSegments(segments: readonly MarkdownLayoutSegment[]): number {
  return segments.reduce((sum, segment) => sum + getTerminalCellWidth(segment.text), 0);
}

// The text of each line a word lands on, the first on the current line. Every piece of a word
// that lands on more than one line carries the whole word and its own start in it; a piece of a
// piece that is cut again keeps the first word.
export function wordPieces(
  segment: MarkdownLayoutSegment,
  lineTexts: readonly string[],
): MarkdownLayoutSegment[] {
  if (lineTexts.filter((text) => text.length > 0).length < 2) {
    return lineTexts.map((text) => ({ ...segment, text }));
  }
  const word = segment.cut?.word ?? { text: lineTexts.join('') };
  let start = segment.cut?.start ?? 0;
  return lineTexts.map((text) => {
    const piece = { ...segment, text, cut: { word, start } };
    start += text.length;
    return piece;
  });
}

// A cut is a line break between two non-space cells of one segment text, so each whitespace run
// is placed whole before any of it lands.
export function appendWrappedText(input: {
  segment: MarkdownLayoutSegment;
  text: string;
  maxWidth: number;
  lineWidth: () => number;
  continuationWidth: number;
  newLine: () => void;
  append: (piece: MarkdownLayoutSegment) => void;
}): void {
  for (const run of input.text.split(/(\s+)/)) {
    if (run.length === 0) continue;
    const lineTexts: string[][] = [[]];
    wrapTerminalGraphemes({
      graphemes: splitTerminalGraphemes(run),
      maxWidth: input.maxWidth,
      initialWidth: input.lineWidth(),
      flush: () => {
        lineTexts.push([]);
        return input.continuationWidth;
      },
      append: (grapheme) => lineTexts.at(-1)?.push(grapheme),
    });
    const texts = lineTexts.map((graphemes) => graphemes.join(''));
    const pieces = /\S/.test(run)
      ? wordPieces(input.segment, texts)
      : texts.map((text) => ({ ...input.segment, text }));
    for (const [index, piece] of pieces.entries()) {
      if (index > 0) input.newLine();
      if (piece.text.length > 0) input.append(piece);
    }
  }
}

export function wrapSegments(input: {
  segments: readonly MarkdownLayoutSegment[];
  firstPrefix: readonly MarkdownLayoutSegment[];
  continuationPrefix: readonly MarkdownLayoutSegment[];
  width: number;
  mode: WrapMode;
}): MarkdownLayoutLine[] {
  const { segments, firstPrefix, continuationPrefix, width, mode } = input;
  const wrapWidth = Math.max(1, width);
  let maxContentGraphemeWidth = 1;
  for (const segment of segments) {
    for (const grapheme of splitTerminalGraphemes(segment.text)) {
      maxContentGraphemeWidth = Math.max(maxContentGraphemeWidth, getTerminalCellWidth(grapheme));
    }
  }
  const prefixBudget = Math.max(0, wrapWidth - maxContentGraphemeWidth);
  const fittedFirstPrefix = fitPrefixSegments(firstPrefix, prefixBudget);
  const fittedContinuationPrefix = fitPrefixSegments(continuationPrefix, prefixBudget);
  const continuationLength = measureSegments(fittedContinuationPrefix);
  const lines: MarkdownLayoutLine[] = [];
  let current = cloneSegments(fittedFirstPrefix);
  let currentLength = measureSegments(current);
  let prefixLength = currentLength;

  const startContinuation = () => {
    lines.push({ segments: trimTrailingSpace(current) });
    current = cloneSegments(fittedContinuationPrefix);
    currentLength = measureSegments(current);
    prefixLength = currentLength;
  };

  const appendPart = (segment: MarkdownLayoutSegment, text: string) => {
    appendSegment(current, { ...segment, text });
    currentLength += getTerminalCellWidth(text);
  };

  const appendHard = (segment: MarkdownLayoutSegment, text: string) =>
    appendWrappedText({
      segment,
      text,
      maxWidth: wrapWidth,
      lineWidth: () => currentLength,
      continuationWidth: continuationLength,
      newLine: startContinuation,
      append: (piece) => appendPart(piece, piece.text),
    });

  const appendFitted = (segment: MarkdownLayoutSegment, text: string) => {
    const textWidth = getTerminalCellWidth(text);
    if (textWidth > wrapWidth - prefixLength) {
      if (currentLength > prefixLength) startContinuation();
      appendHard(segment, text);
      return;
    }
    if (currentLength + textWidth > wrapWidth) startContinuation();
    appendPart(segment, text);
  };

  const appendSpace = (segment: MarkdownLayoutSegment, text: string) => {
    if (currentLength === prefixLength) return;
    if (currentLength + getTerminalCellWidth(text) <= wrapWidth) {
      appendPart(segment, text);
    } else {
      startContinuation();
    }
  };

  if (mode === 'hard') {
    for (const segment of segments) {
      appendHard(segment, segment.text);
    }
  } else {
    const parts: WrapPart[] = [];
    for (const segment of segments) {
      for (const text of segment.text.split(/(\s+)/)) {
        if (text.length > 0) parts.push({ segment, text });
      }
    }

    let index = 0;
    while (index < parts.length) {
      const part = parts[index];
      if (part === undefined) break;
      if (/^\s+$/.test(part.text)) {
        appendSpace(part.segment, part.text);
        index += 1;
        continue;
      }

      const word: WrapPart[] = [];
      while (index < parts.length) {
        const next = parts[index];
        if (next === undefined || /^\s+$/.test(next.text)) break;
        word.push(next);
        index += 1;
      }

      const wordWidth = word.reduce((sum, entry) => sum + getTerminalCellWidth(entry.text), 0);
      // A glued word no line can hold breaks at its styled edges; only a part
      // wider than the line breaks inside itself.
      if (wordWidth > wrapWidth - prefixLength) {
        for (const entry of word) appendFitted(entry.segment, entry.text);
        continue;
      }

      if (currentLength + wordWidth > wrapWidth) startContinuation();
      for (const entry of word) appendPart(entry.segment, entry.text);
    }
  }

  lines.push({ segments: trimTrailingSpace(current) });
  return lines;
}

function cloneSegments(segments: readonly MarkdownLayoutSegment[]): MarkdownLayoutSegment[] {
  return segments.map((segment) => ({ ...segment }));
}

function fitPrefixSegments(
  segments: readonly MarkdownLayoutSegment[],
  maxCells: number,
): MarkdownLayoutSegment[] {
  if (maxCells <= 0) return [];
  const fitted: MarkdownLayoutSegment[] = [];
  let remaining = maxCells;

  for (const segment of segments) {
    const graphemes: string[] = [];
    for (const grapheme of splitTerminalGraphemes(segment.text)) {
      const graphemeWidth = getTerminalCellWidth(grapheme);
      if (graphemeWidth > remaining) {
        appendSegment(fitted, { ...segment, text: graphemes.join('') });
        return fitted;
      }
      graphemes.push(grapheme);
      remaining -= graphemeWidth;
      if (remaining === 0) {
        appendSegment(fitted, { ...segment, text: graphemes.join('') });
        return fitted;
      }
    }
    appendSegment(fitted, { ...segment, text: graphemes.join('') });
  }

  return fitted;
}
