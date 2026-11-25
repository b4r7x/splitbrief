import { SOFT_SEP } from '../../src/core/separators.js';
import { KEY_LEGEND_LEADING } from '../../src/components/key-legend.js';

/** One capture of a scenario checkpoint, as plain text rows. */
export interface HintFrame {
  readonly viewport: Readonly<{ cols: number; rows: number }>;
  readonly text: string;
}

export interface CutHintSegment {
  readonly viewport: string;
  readonly row: number;
  readonly role: 'byline' | 'legend' | 'key row';
  readonly segment: string;
  readonly line: string;
}

// A key the TUI names in a hint: a named key, a chord, an arrow pair or a slash command.
const KEY_TOKEN =
  /(?:^|[\s(])(?:esc|⏎|tab(?:\/⏎)?|space|(?:[Cc]trl|[Ss]hift|[Aa]lt)\+\S+|↑↓|←→|pgup\/pgdn|\/[a-z][a-z-]*)(?=$|[\s)…,])/u;
const PANE_EDGE = /\s*[│▌▐]\s*/u;
const COMPOSER_PROMPT = /^\s*│\s*›/u;
const BOX_BOTTOM = /^\s*╰─+╯\s*$/u;
const SPINNER = /[⠀-⣿]/gu;
const ELLIPSIS = '…';

function textRuns(row: string): string[] {
  return row
    .split(PANE_EDGE)
    .map((run) => run.trim())
    .filter((run) => run !== '');
}

function segmentsOf(run: string): string[] {
  return run.split(SOFT_SEP).map((segment) => segment.trim());
}

function normalize(segment: string): string {
  return segment.replace(SPINNER, '⠿');
}

function bylineRow(rows: readonly string[]): number {
  const prompt = rows.findLastIndex((row) => COMPOSER_PROMPT.test(row));
  if (prompt < 0) return -1;
  const bottom = rows.findIndex((row, index) => index > prompt && BOX_BOTTOM.test(row));
  return bottom < 0 ? -1 : bottom + 1;
}

/**
 * The rule: a hint line, a key legend or a byline that is wider than its row drops whole
 * segments. It never shows part of a segment, so no segment of it ends in a cut mark.
 *
 * An ellipsis is a cut mark unless the widest capture of the same checkpoint shows the same
 * segment with it (an ongoing state such as `Implementing…`). On a key row outside the byline, a
 * message segment may end cut in front of the key that follows it: the message is a tool's or a
 * notice's text, shortened on a word, and the key stays whole.
 */
export function findCutHintSegments(frames: readonly HintFrame[]): CutHintSegment[] {
  const reference = frames.reduce<HintFrame | undefined>(
    (widest, frame) =>
      widest === undefined ||
      frame.viewport.cols > widest.viewport.cols ||
      (frame.viewport.cols === widest.viewport.cols && frame.viewport.rows > widest.viewport.rows)
        ? frame
        : widest,
    undefined,
  );
  const authored = new Set(
    (reference?.text.split('\n') ?? [])
      .flatMap(textRuns)
      .flatMap(segmentsOf)
      .filter((segment) => segment.endsWith(ELLIPSIS))
      .map(normalize),
  );
  const cuts: CutHintSegment[] = [];
  for (const frame of frames) {
    for (const { row, role, line } of findHintRows(frame.text)) {
      const segments = segmentsOf(line);
      segments.forEach((segment, position) => {
        if (!segment.endsWith(ELLIPSIS)) return;
        const namesKey = KEY_TOKEN.test(segment);
        const message = role === 'key row' && position < segments.length - 1;
        const cut =
          namesKey || (!message && frame !== reference && !authored.has(normalize(segment)));
        if (!cut) return;
        cuts.push({
          viewport: `${frame.viewport.cols}x${frame.viewport.rows}`,
          row,
          role,
          segment,
          line,
        });
      });
    }
  }
  return cuts;
}

/** The hint lines, key legends and bylines of one frame, one entry per text run. */
export function findHintRows(text: string): Pick<CutHintSegment, 'row' | 'role' | 'line'>[] {
  const rows = text.split('\n');
  const byline = bylineRow(rows);
  return rows.flatMap((row, index) =>
    textRuns(row).flatMap((run) => {
      if (run.startsWith('›')) return [];
      const role =
        index === byline
          ? 'byline'
          : run.startsWith(KEY_LEGEND_LEADING.trim())
            ? 'legend'
            : KEY_TOKEN.test(run)
              ? 'key row'
              : null;
      return role === null ? [] : [{ row: index + 1, role, line: run }];
    }),
  );
}

export function formatCutHintSegment(label: string, cut: CutHintSegment): string {
  return `${label} ${cut.viewport} row ${cut.row} (${cut.role}): "${cut.segment}" in "${cut.line}"`;
}
