import { SOFT_SEP } from '../../src/core/separators.js';
import { findHintRows } from './hint-rows.js';

export interface DeadRowKey {
  readonly row: number;
  readonly segment: string;
  readonly line: string;
}

// The text a list shows in place of its rows when it has none.
const NO_ROWS = /\b(?:[Nn]o matching [a-z]+|No sessions yet)\b/u;
// A key that moves to or acts on a row: `⏎ run` runs the typed text, so it needs no row.
const ROW_KEY = /^(?:↑↓|tab\b|space\b|y copy$|⏎ (?!run$)\S)/u;

/**
 * The rule: a frame whose list shows no row names no key that moves to a row or acts on one.
 * `↑↓`, `tab fill`, `⏎ open` and the like are dead there; `esc`, `type filter` and `⏎ run` stay.
 */
export function findDeadRowKeys(text: string): DeadRowKey[] {
  if (!NO_ROWS.test(text)) return [];
  return findHintRows(text).flatMap(({ row, line }) =>
    line
      .split(SOFT_SEP)
      .map((segment) => segment.trim())
      .filter((segment) => ROW_KEY.test(segment))
      .map((segment) => ({ row, segment, line })),
  );
}

export function formatDeadRowKey(label: string, viewport: string, dead: DeadRowKey): string {
  return `${label} ${viewport} row ${dead.row}: "${dead.segment}" in "${dead.line}" with no row`;
}
