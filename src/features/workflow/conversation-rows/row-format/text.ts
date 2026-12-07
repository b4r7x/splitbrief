import {
  segmentsForRowText,
  getTerminalCellWidth,
  splitTerminalGraphemes,
} from '../../../../utils/display-text/width.js';
import {
  fieldPublication,
  publication,
  slicePublication,
  publicationRecord,
  publishText,
  type Publication,
} from '../../../../utils/display-text/publication.js';
import { stripTerminalControls } from '../../../../utils/display-text/sanitize.js';
import { wrapHard, wrapPathAwareLine } from '../../../../utils/display-text/wrap.js';
import { SPLITBRIEF_IDENTITY } from '../../../../core/identity.js';
import { SOFT_SEP } from '../../../../core/separators.js';
import type { ConversationRowSegment, ConversationRowTone } from '../types.js';

const MIN_ROW_WIDTH = 1;
const LINE_BREAK_PLACEHOLDER_PREFIX = `\ue000${SPLITBRIEF_IDENTITY.slug}-line-break`;

// Printable ASCII has one cell per character and carries no escape sequence a wrapper must track,
// so `length` is the exact rendered width.
const PRINTABLE_ASCII_ROW = /^[ -~]*$/;

// Splits a line into its path words and the prose runs between them. Each prose run wraps in one
// call, so a line with no path costs what wrappedRowTexts costs. A path that fits a row wraps as
// prose and moves to the next row whole; only a path wider than the row breaks after a slash.
const PATH_WORD = /(?<![^ ])([^ ]*\/[^ ]*)/u;

function cleanRowDisplayText(text: string): string {
  if (!text.includes('\n')) return stripTerminalControls(text);

  const placeholder = unusedLineBreakPlaceholder(text);
  return stripTerminalControls(text.replaceAll('\n', placeholder)).replaceAll(placeholder, '\n');
}

export function publishRowDisplayText(text: string | Publication): string | Publication {
  const sanitized = publishText(text, cleanRowDisplayText, { logicalLineAssignments: true });
  return sanitized.publication ?? sanitized.text;
}

export function sanitizeRowDisplayText(text: string | Publication): string {
  return String(publishRowDisplayText(text));
}

export function sanitizeSegment(segment: ConversationRowSegment): ConversationRowSegment {
  const clean = publishRowDisplayText(fieldPublication(segment, 'text', segment.text));
  return publicationRecord({ ...segment, text: clean });
}

// A credential can start in one style and end in another. Keep the styles of intact
// segments and give the replacement plain text. All slices get their command spans from
// the complete masked row.
function sanitizeProseSegments(
  segments: readonly ConversationRowSegment[],
): ConversationRowSegment[] {
  const clean = segments.map(sanitizeSegment);
  if (clean.length < 2) return clean;
  const values = clean.map((segment) => fieldPublication(segment, 'text', segment.text));
  const joined = clean.map((segment) => segment.text).join('');
  const masked = publishRowDisplayText(
    values.every((value) => typeof value === 'string') ? joined : publication(...values),
  );
  const text = String(masked);
  if (text === joined) return clean;

  const leading: ConversationRowSegment[] = [];
  const trailing: ConversationRowSegment[] = [];
  let start = 0;
  let end = text.length;
  for (const segment of clean) {
    if (!text.startsWith(segment.text, start)) break;
    const next = start + segment.text.length;
    leading.push(publicationRecord({ ...segment, text: slicePublication(masked, start, next) }));
    start = next;
  }
  for (let index = clean.length - 1; index >= leading.length; index--) {
    const segment = clean[index];
    if (!segment || end - segment.text.length < start || !text.endsWith(segment.text, end)) break;
    const next = end - segment.text.length;
    trailing.push(publicationRecord({ ...segment, text: slicePublication(masked, next, end) }));
    end = next;
  }
  const replacement = publicationRecord({
    text: slicePublication(masked, start, end),
    tone: 'textDim',
  });
  return [...leading, replacement, ...trailing.reverse()];
}

function unusedLineBreakPlaceholder(text: string): string {
  let index = 0;
  let placeholder = `${LINE_BREAK_PLACEHOLDER_PREFIX}-${index}\ue000`;
  while (text.includes(placeholder)) {
    index += 1;
    placeholder = `${LINE_BREAK_PLACEHOLDER_PREFIX}-${index}\ue000`;
  }
  return placeholder;
}

// A line that already fits has nothing to wrap, and wrap-ansi charges for the answer anyway: it
// measures every space-separated word through string-width and then walks the result grapheme by
// grapheme. That is ~250us a line, so a 10k-line tool output spent seconds laying out before it
// could paint. Sanitizing has already removed every escape sequence, so for printable ASCII within
// the width the wrapper provably returns the string unchanged and can be skipped.
function wrapSanitizedRowTexts(sanitized: string, wrapWidth: number): string[] {
  if (sanitized.length <= wrapWidth && PRINTABLE_ASCII_ROW.test(sanitized)) return [sanitized];
  return wrapHard(sanitized, wrapWidth).split('\n');
}

export function wrappedRowTexts(text: string, width: number): string[] {
  return wrapSanitizedRowTexts(sanitizeRowDisplayText(text), Math.max(MIN_ROW_WIDTH, width));
}

function wrapSanitizedPrefixedRowTexts(
  source: string,
  width: number,
  boundPrefix: string,
  prefix: string,
): string[] {
  const wrapWidth = Math.max(MIN_ROW_WIDTH, width);
  const lines: string[] = [];

  for (const sourceLine of source.split('\n')) {
    let line = '';
    for (let word of sourceLine.split(PATH_WORD)) {
      if (!word.includes('/') || getTerminalCellWidth(word) <= wrapWidth) {
        const wrapped = wrapSanitizedRowTexts(`${line}${word}`, wrapWidth);
        wrapped.forEach((part, index) => {
          if (index < wrapped.length - 1) lines.push(part);
          else line = part;
        });
        continue;
      }

      while (getTerminalCellWidth(`${line}${word}`) > wrapWidth) {
        const room = wrapWidth - getTerminalCellWidth(line);
        if (room <= 0) {
          lines.push(line);
          line = '';
          continue;
        }
        let head = '';
        let cells = 0;
        for (const grapheme of splitTerminalGraphemes(word)) {
          const graphemeCells = getTerminalCellWidth(grapheme);
          if (head !== '' && cells + graphemeCells > room) break;
          head += grapheme;
          cells += graphemeCells;
        }
        const slash = head.lastIndexOf('/');
        const fitting = slash < 0 ? head : head.slice(0, slash + 1);
        if (
          (slash < 0 && line.trim() !== '') ||
          (getTerminalCellWidth(fitting) > room && line !== '')
        ) {
          lines.push(line);
          line = '';
          continue;
        }
        lines.push(`${line}${fitting}`);
        line = '';
        word = word.slice(fitting.length);
      }
      line += word;
    }
    lines.push(line);
  }
  return boundPrefix === prefix ? lines : lines.map((line) => line.replace(boundPrefix, prefix));
}

export function wrappedPrefixedRowTexts(text: string, width: number, prefix: string): string[] {
  const boundPrefix = prefix.replaceAll(' ', '\u00a0');
  return wrapSanitizedPrefixedRowTexts(
    sanitizeRowDisplayText(`${boundPrefix}${text}`),
    width,
    boundPrefix,
    prefix,
  );
}

// The wrapper keeps the space it broke on (`trim: false`): usually it trails the line above, but
// when the word before the break fills the row exactly, the space leads the continuation instead
// and starts it one cell off its row's column. Prose continues from the break, never from the space
// in it, so a continuation drops that one cell.
function wrapSanitizedLineParts(text: string, width: number): { text: string; start: number }[] {
  let offset = 0;
  return wrapSanitizedPrefixedRowTexts(text, width, '', '').map((line, index) => {
    const trim = index > 0 && line.startsWith(' ') ? 1 : 0;
    const part = { text: line.slice(trim), start: offset + trim };
    offset += line.length;
    return part;
  });
}

/** The user's own words wrap as prose with no dot rule, so every character they typed stays. */
export function wrappedUserTexts(text: string, width: number): string[] {
  return sanitizeRowDisplayText(text)
    .split('\n')
    .flatMap((line) => wrapSanitizedLineParts(line, width).map((part) => part.text));
}

export function wrappedProseTexts(text: string, width: number): string[] {
  return wrappedProseSegments([{ text, tone: 'textDim' }], width).map((parts) =>
    parts.map((part) => part.text).join(''),
  );
}

export function wrappedProseSegments(
  segments: readonly ConversationRowSegment[],
  width: number,
  indent = 0,
  continuationIndent = 0,
): ConversationRowSegment[][] {
  const clean = sanitizeProseSegments(segments);
  const text = clean.map((segment) => segment.text).join('');
  const values = clean.map((segment) => fieldPublication(segment, 'text', segment.text));
  const whole = values.every((value) => typeof value === 'string') ? text : publication(...values);
  const firstWidth = Math.max(MIN_ROW_WIDTH, width - indent);
  const continuationWidth = Math.max(MIN_ROW_WIDTH, width - indent - continuationIndent);
  const rows: ConversationRowSegment[][] = [];
  let offset = 0;
  for (const sourceLine of text.split('\n')) {
    const lineSource = slicePublication(whole, offset, offset + sourceLine.length);
    let lineIndex = 0;
    let current: ConversationRowSegment[] = [];
    wrapPathAwareLine(
      lineSource,
      firstWidth,
      (span, start, endsRow) => {
        if (span.length > 0) {
          current.push(...segmentsForRowText(clean, span, offset + start));
        }
        if (!endsRow) return;
        const padding = ' '.repeat(indent + (lineIndex === 0 ? 0 : continuationIndent));
        rows.push([
          ...(padding === '' ? [] : [{ text: padding, tone: 'textDim' as const }]),
          ...current,
        ]);
        current = [];
        lineIndex += 1;
      },
      { continuationWidth, dropSeparator: SOFT_SEP.trim() },
    );
    offset += sourceLine.length + 1;
  }
  return rows;
}

export function separatedSpans(text: string, tone: ConversationRowTone): ConversationRowSegment[] {
  return text
    .split(SOFT_SEP)
    .flatMap((part, index) => [
      ...(index === 0
        ? []
        : [{ text: SOFT_SEP, tone: 'textDim' } satisfies ConversationRowSegment]),
      ...(part === '' ? [] : [{ text: part, tone }]),
    ]);
}
