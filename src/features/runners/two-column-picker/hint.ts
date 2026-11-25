import { fitKeyLegend, legendSegments } from '../../../components/key-legend.js';
import { ELLIPSIS } from '../../../utils/display-text/truncate.js';
import { getTerminalCellWidth } from '../../../utils/display-text/width.js';
import { BYLINE_ROWS, wrapPickerByline } from '../picker/byline.js';
import type { EscapeAction } from './types.js';

/**
 * A byline broken on words into its rows. Each line of the message starts a row, and a line with no
 * row left is dropped; words left over of a line end its last row in an ellipsis.
 */
export function bylineLines(message: string, cells: number): string[] {
  const lines: string[] = [];
  let cut = false;
  for (const paragraph of message.split('\n')) {
    if (lines.length === BYLINE_ROWS) break;
    const wrapped = wrapPickerByline(paragraph, cells, BYLINE_ROWS - lines.length);
    lines.push(...wrapped.lines);
    cut = wrapped.cut;
    if (cut) break;
  }
  if (!cut) return lines;
  const words = (lines.at(-1) ?? '').split(' ');
  while (words.length > 1 && getTerminalCellWidth(`${words.join(' ')}${ELLIPSIS}`) > cells) {
    words.pop();
  }
  return [...lines.slice(0, -1), `${words.join(' ')}${ELLIPSIS}`];
}

export type PickerHintKind = 'terminal' | 'expanded' | 'default';

const ESCAPE_HINTS: Record<EscapeAction, string> = {
  collapse: 'esc collapse',
  'clear-left': 'esc clear',
  'clear-right': 'esc clear',
  back: 'esc tools',
  cancel: 'esc cancel',
};

export function getHint(input: {
  kind: PickerHintKind;
  terminalVerb: string | undefined;
  nav: {
    activeColumn: 'left' | 'right';
    isDisabled: boolean;
    isOnCustomItem: boolean;
    currentRightIsCustom: boolean;
    escape: EscapeAction;
  };
  hasRefresh: boolean;
  maxVisible: number;
  width: number;
  columnHint: string;
  enterHint?: string | undefined;
}): string {
  const { kind, nav, hasRefresh, maxVisible } = input;
  const escapeHint = ESCAPE_HINTS[nav.escape];
  if (maxVisible <= 0) {
    return fitKeyLegend(
      [{ text: 'Terminal too short' }, { text: escapeHint, dropOrder: 1 }],
      input.width,
    ).text;
  }
  const hintFor = (action: string, columns: boolean): string =>
    fitKeyLegend(
      [
        ...(columns
          ? legendSegments(input.columnHint).map((part) => ({ ...part, dropOrder: 1 }))
          : []),
        { text: '↑↓ select' },
        { text: action, dropOrder: 2 },
        { text: escapeHint, dropOrder: 3 },
        { text: nav.currentRightIsCustom ? 'ctrl+d delete' : '', dropOrder: -1 },
        { text: hasRefresh ? 'ctrl+r refresh' : '', dropOrder: -1 },
      ],
      input.width,
    ).text;
  if (kind === 'terminal') {
    if (input.terminalVerb === undefined) return hintFor('', false);
    return hintFor(`⏎ ${input.terminalVerb}`, false);
  }
  if (kind === 'expanded') {
    // The launcher is pinned above the expansion and answers for itself, so the
    // expansion's verb never speaks for it.
    const lead = nav.isOnCustomItem ? '⏎ add custom' : (input.enterHint ?? '⏎ choose route');
    // An empty lead is a row with no verb of its own; it drops its slot rather
    // than opening the line with a separator that reads as a missing key.
    return hintFor(lead, true);
  }
  if (nav.isOnCustomItem) {
    return hintFor('⏎ add custom', true);
  }
  // A disabled tool row takes neither → nor ⏎, so the hint offers only the keys that act on it.
  if (nav.activeColumn === 'left' && nav.isDisabled) {
    return hintFor('', false);
  }
  return hintFor(input.enterHint ?? '⏎ confirm', true);
}
