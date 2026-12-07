import { publication, publishedCommand, publishText, type Publication } from './publication.js';
import { stripTerminalControls } from './sanitize.js';
import { ELLIPSIS, truncateByChars } from './truncate.js';

export const DEFAULT_TERMINAL_DIAGNOSTIC_MAX_CHARS = 4000;

export interface TerminalDiagnosticTextOptions {
  maxChars?: number | undefined;
  preserveLineBreaks?: boolean | undefined;
}

type Part = Publication['parts'][number];
type Segment = { readonly prose: string; readonly fixed: readonly Part[] };

function isCommandPart(part: Part): part is Readonly<{ command: string }> {
  return typeof part !== 'string';
}

function partLength(part: Part): number {
  return typeof part === 'string' ? part.length : part.command.length;
}

function splitIntoLines(parts: readonly Part[]): Part[][] {
  let current: Part[] = [];
  const lines: Part[][] = [current];
  for (const part of parts) {
    if (isCommandPart(part)) {
      current.push(part);
      continue;
    }
    const pieces = part.split('\n');
    const first = pieces[0];
    if (first !== undefined && first !== '') current.push(first);
    for (let i = 1; i < pieces.length; i += 1) {
      const piece = pieces[i];
      current = piece !== undefined && piece !== '' ? [piece] : [];
      lines.push(current);
    }
  }
  return lines;
}

function groupSegments(
  lines: readonly (readonly Part[])[],
  preserveLineBreaks: boolean,
): Segment[] {
  const segments: Segment[] = [];
  let proseLines: string[] = [];

  const flushProse = () => {
    if (proseLines.length === 0) return;
    if (preserveLineBreaks) {
      segments.push({ prose: proseLines.join('\n'), fixed: [] });
    } else {
      const text = proseLines.filter((line) => line !== '').join(' ');
      if (text !== '') segments.push({ prose: text, fixed: [] });
    }
    proseLines = [];
  };

  for (const line of lines) {
    if (line.some(isCommandPart)) {
      flushProse();
      const [lead, ...rest] = line;
      // The final clause introduces the command. Earlier details on the same line can be cut.
      const boundary =
        typeof lead === 'string' ? Math.max(lead.lastIndexOf('. '), lead.lastIndexOf('; ')) : -1;
      if (typeof lead === 'string' && boundary >= 0) {
        segments.push({ prose: lead.slice(0, boundary), fixed: [lead.slice(boundary), ...rest] });
      } else {
        segments.push({ prose: '', fixed: line });
      }
    } else {
      proseLines.push(line.map((part) => (typeof part === 'string' ? part : '')).join(''));
    }
  }
  flushProse();
  return segments;
}

function allocateProseBudgets(
  segments: readonly Segment[],
  proseBudget: number,
): Map<number, number> {
  const nonEmptyProse: { index: number; length: number }[] = [];
  for (const [index, segment] of segments.entries()) {
    if (segment.prose.length > 0) {
      nonEmptyProse.push({ index, length: segment.prose.length });
    }
  }
  nonEmptyProse.sort((a, b) => a.length - b.length);

  const allocations = new Map<number, number>();
  let remainingBudget = Math.max(0, proseBudget);
  let remainingCount = nonEmptyProse.length;

  for (const entry of nonEmptyProse) {
    const share = Math.floor(remainingBudget / remainingCount);
    const allocated = Math.min(entry.length, share);
    allocations.set(entry.index, allocated);
    remainingBudget -= allocated;
    remainingCount -= 1;
  }
  return allocations;
}

function truncateProse(text: string, budget: number): string {
  if (text.length <= budget) return text;
  return budget <= 1 ? ELLIPSIS : truncateByChars(text, budget);
}

function budgetPublication(
  value: Publication,
  maxChars: number,
  preserveLineBreaks: boolean,
): Publication {
  const segments = groupSegments(splitIntoLines(value.parts), preserveLineBreaks);
  const separator = preserveLineBreaks ? '\n' : ' ';
  const reservedCommands = segments.reduce(
    (sum, segment) => segment.fixed.reduce((total, part) => total + partLength(part), sum),
    0,
  );
  const separators = Math.max(0, segments.length - 1);
  const proseBudget = maxChars - reservedCommands - separators;
  const allocations = allocateProseBudgets(segments, proseBudget);

  const rendered: (string | Publication)[] = [];
  for (const [index, segment] of segments.entries()) {
    if (index > 0) rendered.push(separator);
    rendered.push(truncateProse(segment.prose, allocations.get(index) ?? 0));
    for (const part of segment.fixed) {
      rendered.push(typeof part === 'string' ? part : publishedCommand(part.command));
    }
  }
  return publication(...rendered);
}

export function publishTerminalDiagnostic(
  text: string | Publication,
  opts: TerminalDiagnosticTextOptions = {},
): string | Publication {
  const sanitized = publishText(text, (part) => stripTerminalControls(part, opts));
  const maxChars = Math.floor(opts.maxChars ?? DEFAULT_TERMINAL_DIAGNOSTIC_MAX_CHARS);
  if (Number.isNaN(maxChars)) return ELLIPSIS;
  if (sanitized.text.length <= maxChars) return sanitized.publication ?? sanitized.text;
  if (sanitized.publication === undefined) return truncateByChars(sanitized.text, maxChars);
  if (!sanitized.publication.parts.some(isCommandPart)) {
    return publication(truncateByChars(sanitized.text, maxChars));
  }
  const preserveLineBreaks = opts.preserveLineBreaks === true;
  const structured = preserveLineBreaks
    ? sanitized.publication
    : (publishText(text, (part) => stripTerminalControls(part, { preserveLineBreaks: true }))
        .publication ?? sanitized.publication);
  return budgetPublication(structured, maxChars, preserveLineBreaks);
}

export function sanitizeTerminalDiagnosticText(
  text: string | Publication,
  opts: TerminalDiagnosticTextOptions = {},
): string {
  return String(publishTerminalDiagnostic(text, opts));
}
