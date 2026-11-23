import { REPLACED_FILES_SAVED_LEAD } from '../../../core/runtime/commands/messages.js';
import { ELLIPSIS } from '../../../utils/display-text/truncate.js';
import { segmentsForRowText } from '../../../utils/display-text/width.js';
import { sanitizeTerminalDisplayText } from '../../../utils/display-text/sanitize.js';
import { countNoun } from '../../../utils/pluralize.js';
import { assertNever } from '../../../utils/type-guards.js';
import { wrapHard } from '../../../utils/display-text/wrap.js';
import type { ConversationRowSegment } from '../conversation-rows/types.js';
import {
  FACT_INDENT,
  FAILED_REVIEW_MARKER,
  passHeadlinePrefix,
  type PromptRow,
  promptRowsToString,
} from '../recovery/prompt-text.js';

const MIN_PROMPT_WIDTH = 1;
const GRID_MIN_WIDTH = 52;

export type PromptBodyLine =
  | { kind: 'blank' }
  | {
      kind: 'message-line';
      text: string;
      parts?: readonly ConversationRowSegment[];
      /** The cut mark this first row carries when the panel has no row for it. */
      mark?: string;
    }
  | { kind: 'headline'; row: Extract<PromptRow, { kind: 'headline' }>; mark?: string }
  | { kind: 'facts-line'; text: string; continuation?: boolean }
  | { kind: 'facts-grid-pair'; left: string; right: string };

const BLANK_ROW: PromptBodyLine = { kind: 'blank' };

function clean(text: string, multiline = false): string {
  return sanitizeTerminalDisplayText(text, { preserveLineBreaks: multiline });
}

function normalizeFactLines(items: readonly string[]): string[] {
  return items
    .flatMap((text) => clean(text, true).split('\n'))
    .filter((line) => line.trim().length > 0);
}

// Prompts cross the question-mode UI channel as flat strings (the channel is typed
// `hint: string`), so the structured rows the builders produce are serialized via
// promptRowsToString and reconstructed here. tone and grid are recovered from the
// shared headline markers so the renderer reproduces the builders' intent exactly.
function parseHeadline(headline: string): Extract<PromptRow, { kind: 'headline' }> {
  const passPrefix = passHeadlinePrefix();
  if (headline.startsWith(passPrefix)) {
    return { kind: 'headline', tone: 'pass', text: headline.slice(passPrefix.length) };
  }
  const marker = headline.indexOf(FAILED_REVIEW_MARKER);
  if (marker !== -1) {
    return {
      kind: 'headline',
      tone: 'failed',
      text: headline.slice(0, marker),
      detail: headline.slice(marker + FAILED_REVIEW_MARKER.length),
    };
  }
  return { kind: 'headline', tone: 'text', text: headline };
}

function parsePromptRows(masked: string): PromptRow[] {
  const lines = masked.split('\n');
  const headline = parseHeadline(lines[0] ?? '');
  const factLines = normalizeFactLines(lines.slice(1));

  if (factLines.length === 0) {
    return headline.tone === 'text' ? [{ kind: 'message', text: headline.text }] : [headline];
  }

  return [
    headline,
    { kind: 'blank' },
    { kind: 'facts', items: factLines, grid: headline.tone === 'pass' },
  ];
}

function wrappedMessageLines(text: string, width: number): { text: string; start: number }[] {
  let end = 0;
  return wrapHard(clean(text, true), width)
    .split('\n')
    .map((line, index) => {
      end += line.length;
      const content = index === 0 ? line : line.trimStart();
      return { text: content, start: end - content.length };
    });
}

// A fact that outruns its width keeps its own column: the continuation hangs under the first
// line rather than starting at the border, so a wrapped fact still reads as one fact.
// A break that lands on a space leaves that space at the head of the next line, so a wrapped
// continuation drops it; a line the fact itself starts keeps its own indentation.
function wrappedFactLines(item: string, width: number): PromptBodyLine[] {
  return wrapHard(item, Math.max(1, width - FACT_INDENT.length))
    .split('\n')
    .map((line, index) => (index === 0 ? line : line.trimStart()))
    .map((line, index) => ({
      kind: 'facts-line',
      text: `${FACT_INDENT}${line}`,
      ...(index > 0 ? { continuation: true } : {}),
    }));
}

function factRows(row: Extract<PromptRow, { kind: 'facts' }>, width: number): PromptBodyLine[] {
  const rows: PromptBodyLine[] = [];
  if (row.grid && width >= GRID_MIN_WIDTH) {
    for (let index = 0; index < row.items.length; index += 2) {
      const left = row.items[index] ?? '';
      const right = row.items[index + 1];
      if (right === undefined) {
        rows.push(...wrappedFactLines(left, width));
        continue;
      }
      rows.push({
        kind: 'facts-grid-pair',
        left: clean(left),
        right: clean(right),
      });
    }
    return rows;
  }

  for (const item of row.items) {
    rows.push(...wrappedFactLines(item, width));
  }
  return rows;
}

function promptBodyLinesForRow(row: PromptRow, width: number, lone: boolean): PromptBodyLine[] {
  switch (row.kind) {
    case 'blank':
      return [{ kind: 'blank' }];
    case 'message':
      return wrappedMessageLines(row.text, width).map(({ text }) => ({
        kind: 'message-line',
        text,
      }));
    case 'headline': {
      if (row.tone !== 'attention' || (!lone && !row.wrapWithFacts)) {
        return [{ kind: 'headline', row }];
      }
      return wrappedMessageLines(row.text, width).map(({ text, start }) => {
        const content = lone ? text : text.trimEnd();
        const parts = segmentsForRowText(row.parts, content, start);
        return lone
          ? { kind: 'message-line', text, parts }
          : { kind: 'headline', row: { ...row, text: content, parts } };
      });
    }
    case 'facts':
      return factRows(row, width);
    default:
      return assertNever(row);
  }
}

export function promptBodyRows(
  prompt: string | readonly PromptRow[],
  width: number,
): PromptBodyLine[] {
  const promptWidth = Math.max(MIN_PROMPT_WIDTH, width);
  const sourceRows = typeof prompt === 'string' ? undefined : prompt;
  // Rows are masked one by one, so that a quote in one row cannot pair with a quote in another.
  const rows = parsePromptRows(
    typeof prompt === 'string'
      ? clean(prompt, true)
      : promptRowsToString(prompt, (row) => clean(row, true)),
  );
  // A summary whose cut asked row spent the blank row starts its facts under the headline. The
  // serialized form cannot say that, so the parsed body takes the source's own leading blank.
  if (rows[1]?.kind === 'blank' && sourceRows?.[1]?.kind === 'facts') rows.splice(1, 1);
  const headline = rows[0];
  const sourceHeadline = typeof prompt === 'string' ? undefined : prompt[0];
  if (
    sourceHeadline?.kind === 'headline' &&
    (headline?.kind === 'headline' || headline?.kind === 'message')
  ) {
    const text = headline.text;
    const parts = sourceHeadline.parts?.map((part) => ({ ...part, text: clean(part.text, true) }));
    rows[0] = {
      ...sourceHeadline,
      text,
      ...(headline.kind === 'headline' &&
        headline.detail !== undefined && { detail: headline.detail }),
      ...(parts !== undefined && { parts: segmentsForRowText(parts, text) }),
    };
  }
  return rows.flatMap((row) => promptBodyLinesForRow(row, promptWidth, rows.length === 1));
}

const SAVED_FOLDER_WORDS = 'saved folder';

function factGroups(rows: readonly PromptBodyLine[]): PromptBodyLine[][] {
  const groups: PromptBodyLine[][] = [];
  for (const row of rows) {
    const group = groups.at(-1);
    if (group !== undefined && row.kind === 'facts-line' && row.continuation === true) {
      group.push(row);
      continue;
    }
    groups.push([row]);
  }
  return groups;
}

function hiddenFoldWords(rows: readonly PromptBodyLine[]): string {
  const saved = factGroups(rows).find((group) =>
    group
      .map((row) => (row.kind === 'facts-line' ? row.text : ''))
      .join(' ')
      .replace(/\s+/gu, ' ')
      .includes(REPLACED_FILES_SAVED_LEAD),
  );
  if (saved === undefined) return countNoun(rows.length, 'more line');
  const otherHidden = rows.length - saved.length;
  return otherHidden === 0
    ? SAVED_FOLDER_WORDS
    : `${SAVED_FOLDER_WORDS} and ${countNoun(otherHidden, 'more line')}`;
}

/**
 * A short panel keeps the headline rows first. Blank rows give way before facts.
 * The cut mark names omitted lines and any saved folder among them. When there is
 * no room for a fact row, the last visible headline row carries that mark.
 */
export function clipPromptBodyRows(
  rows: readonly PromptBodyLine[],
  height: number,
): PromptBodyLine[] {
  if (height <= 0) return [];
  if (rows.length <= height) return [...rows];
  let headlineRows = 1;
  while (headlineRows < height && rows[headlineRows]?.kind === 'headline') headlineRows++;
  const head = rows.slice(0, headlineRows);
  const facts = rows.slice(headlineRows).filter((row) => row.kind !== 'blank');
  const room = height - head.length;
  if (facts.length <= room) return [...head, ...facts];
  const kept = facts.slice(0, Math.max(0, room - 1));
  const initialKeptLength = kept.length;
  const isContinuation = (row: PromptBodyLine | undefined): boolean =>
    row?.kind === 'facts-line' && row.continuation === true;
  if (isContinuation(facts[kept.length])) {
    while (kept.length > 0 && isContinuation(kept[kept.length - 1])) {
      kept.pop();
    }
    if (kept.length > 0) {
      kept.pop();
    }
  }
  const freed = initialKeptLength - kept.length;
  const mark = `${ELLIPSIS} ${hiddenFoldWords(facts.slice(kept.length))}`;
  if (room > 0) {
    const padding = Array.from({ length: freed }, () => BLANK_ROW);
    return [...head, ...kept, { kind: 'facts-line', text: `${FACT_INDENT}${mark}` }, ...padding];
  }
  const last = head.at(-1);
  return last?.kind === 'headline' || last?.kind === 'message-line'
    ? [...head.slice(0, -1), { ...last, mark }]
    : head;
}

export function countPromptBodyRows(prompt: string | readonly PromptRow[], width: number): number {
  return promptBodyRows(prompt, width).length;
}
