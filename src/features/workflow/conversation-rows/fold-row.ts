import { fitKeyLegend } from '../../../components/key-legend.js';
import { getShortcutKey } from '../../../core/keybindings/registry.js';
import { SOFT_SEP } from '../../../core/separators.js';
import { segmentedRow } from './row-format/rows.js';
import { rowLeadingCells } from './row-format/markers.js';
import type { ConversationRow } from './types.js';

/** The key of the row that folds the group stored under `foldKey`. */
export function foldRowKey(foldKey: string): string {
  return `${foldKey}-hidden`;
}

/**
 * The row that folds a group of transcript rows. A click on it toggles its own group. `foldKey` is
 * the key the fold state is stored under; `hidden` counts what the fold holds while it is closed,
 * the most telling count first. A row too narrow drops whole counts from the right, and it always
 * keeps room for the key that the lowest fold names (`withFoldHint`).
 */
export function foldRow(input: {
  foldKey: string;
  expanded: boolean;
  hidden: readonly string[];
  width: number;
}): ConversationRow {
  const width = input.width - rowLeadingCells('activity-more');
  const shortcut = { text: getShortcutKey('activity') ?? '', dropOrder: 1 };
  const labels = (input.expanded ? ['collapse'] : input.hidden).map((text) => ({ text }));
  const { segments } = fitKeyLegend([...labels, shortcut], width);
  const text = segments
    .filter(({ segment }) => segment !== shortcut)
    .map(({ text, separator }) => separator + text)
    .join('');
  const hint = segments.find(({ segment }) => segment === shortcut)?.text;
  return {
    ...segmentedRow(
      foldRowKey(input.foldKey),
      text === '' ? [] : [{ text, tone: 'textDim' }],
      'activity-more',
    ),
    ...(hint !== undefined && { foldHint: hint }),
  };
}

/** The activity key toggles the lowest fold of the transcript, so that row alone names the key. */
export function withFoldHint(row: ConversationRow): ConversationRow {
  if (row.foldHint === undefined) return row;
  const hint = (row.segments.length === 0 ? '' : SOFT_SEP) + row.foldHint;
  return { ...row, segments: [...row.segments, { text: hint, tone: 'textDim' }] };
}
