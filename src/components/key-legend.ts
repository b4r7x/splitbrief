import {
  SCROLL_KEYS,
  type ScrollLineKeyMode,
  type ScrollReach,
} from '../core/keybindings/scroll.js';
import { getTerminalCellWidth } from '../utils/display-text/width.js';
import { SOFT_SEP } from '../core/separators.js';
import { ELLIPSIS } from '../utils/display-text/truncate.js';

// The two-cell slot a key legend opens with: the mark, its trailing space, and nothing else, so
// its first key lands on the text column the words around it open on. The guillemet is untiered
// like the `·` it stands beside — both are Latin-1, so a host that cannot draw one cannot draw
// the other.
export const KEY_LEGEND_LEADING = '» ';

export interface LegendSegment {
  text: string;
  short?: string | undefined;
  /** Smaller values leave first. Ties leave from the end of the row. */
  dropOrder?: number;
  /** A short form can take effect before a lower-priority segment leaves. */
  shortOrder?: number;
  separator?: string;
  /** Only for a free-text message before a whole key. */
  shortenMessage?: true;
}

export function legendSegments(text: string): LegendSegment[] {
  return text.split(SOFT_SEP).map((part) => ({ text: part }));
}

/** Keep whole segments in display order, reducing them in priority order. */
export function fitKeyLegend<T extends LegendSegment>(
  input: readonly T[],
  width: number,
  measure = getTerminalCellWidth,
) {
  const entries = input
    .filter((segment) => segment.text !== '')
    .map((segment) => ({ segment, text: segment.text }));
  const row = () => {
    const segments = entries
      .filter((entry) => entry.text !== '')
      .map((entry, index) => ({
        ...entry,
        separator: index === 0 ? '' : (entry.segment.separator ?? SOFT_SEP),
      }));
    return { text: segments.map(({ text, separator }) => separator + text).join(''), segments };
  };
  const fits = () => measure(row().text) <= width;
  if (fits()) return row();

  const reductions = entries
    .toReversed()
    .flatMap((entry) => {
      const { short, shortOrder, dropOrder = 0 } = entry.segment;
      const drop = { entry, kind: 'drop', order: dropOrder } as const;
      return short === undefined && !entry.segment.shortenMessage
        ? [drop]
        : [
            {
              entry,
              kind: 'shorten' as const,
              order: Math.min(shortOrder ?? dropOrder, dropOrder),
            },
            drop,
          ];
    })
    .sort((a, b) => a.order - b.order);
  const shortened = [];
  for (const { entry, kind } of reductions) {
    if (kind === 'drop') {
      entry.text = '';
    } else {
      const { short, shortenMessage } = entry.segment;
      if (shortenMessage) {
        const words = entry.text.trim().split(/\s+/u);
        let first = 1;
        let last = words.length - 1;
        let message = '';
        while (first <= last) {
          const count = Math.floor((first + last) / 2);
          entry.text = words.slice(0, count).join(' ') + ELLIPSIS;
          if (fits()) {
            message = entry.text;
            first = count + 1;
          } else {
            last = count - 1;
          }
        }
        entry.text = message;
      } else if (short !== undefined) {
        entry.text = short;
      }
      shortened.push(entry);
    }
    if (fits()) break;
  }
  for (const entry of shortened.reverse()) {
    if (entry.text === '') continue;
    const short = entry.text;
    entry.text = entry.segment.text;
    if (!fits()) entry.text = short;
  }
  return row();
}

export interface KeyHint {
  key: string;
  verb: string;
}

// One legend grammar everywhere: `<key> <lowercase verb>` tokens joined by the soft separator.
// A legend carries every live key the panel does not already spell out as an option row, and
// nothing else — so a key never appears twice and none is ever left undisclosed. A key that is
// not live is passed as `undefined` and leaves no token.
export function formatKeyHints(hints: ReadonlyArray<KeyHint | undefined>): string {
  return hints.flatMap((hint) => (hint ? [`${hint.key} ${hint.verb}`] : [])).join(SOFT_SEP);
}

/** The scroll keys that move the view from where it stands; none while all of it is in view. */
export function scrollHint(lineKeys: ScrollLineKeyMode, reach: ScrollReach): KeyHint | undefined {
  if (!reach.up && !reach.down) return undefined;
  const keys = SCROLL_KEYS[lineKeys];
  return {
    key: reach.up && reach.down ? keys.both : reach.up ? keys.up : keys.down,
    verb: 'scroll',
  };
}

// Escape does not dismiss a gate, it answers it: every panel resolves an escape as a denial. The
// legend says `deny` so it matches both the `Deny` option beside it and what the engine records.
export const DENY_HINT: KeyHint = { key: 'esc', verb: 'deny' };
export const CONFIRM_HINT: KeyHint = { key: '⏎', verb: 'confirm' };

// One selection grammar for both gate panels: the rows move under `↑↓` and settle on `⏎`. A panel
// that holds the keyboard keeps its letters live as accelerators; the plan card, and a gate that
// opens over a draft, leave the keyboard to the composer, where a letter is text, so their rows
// carry none. Only one gate panel is ever on screen, so this legend is the single place either of
// them teaches the keys.
export const SELECT_HINT: KeyHint = { key: '↑↓', verb: 'select' };

/** `↑↓` moves the selection only while the list has another row to move to. */
export function selectHint(rowCount: number): KeyHint | undefined {
  return rowCount > 1 ? SELECT_HINT : undefined;
}

/** A key that acts on the selected row (`⏎ open`, `tab fill`) is live only while that row is there. */
export function rowActionHint(hasRow: boolean, hint: KeyHint): KeyHint | undefined {
  return hasRow ? hint : undefined;
}

export const CLOSE_HINT: KeyHint = { key: 'esc', verb: 'close' };
export const BACK_HINT: KeyHint = { key: 'esc', verb: 'back' };
export const CANCEL_HINT: KeyHint = { key: 'esc', verb: 'cancel' };
