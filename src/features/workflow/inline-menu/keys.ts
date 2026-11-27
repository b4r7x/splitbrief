import type { Key } from 'ink';
import {
  CONFIRM_HINT,
  type LegendSegment,
  scrollHint,
  SELECT_HINT,
  selectHint,
} from '../../../components/key-legend.js';
import {
  resolveScrollKey,
  type ScrollKeyAction,
  type ScrollLineKeyMode,
  stepForScrollAction,
} from '../../../core/keybindings/scroll.js';

export const BACK_TO_ACTIONS = 'tab back to the actions';
const LINE_KEYS: ScrollLineKeyMode = 'none';

type MenuPager =
  | { kind: 'inline'; start: number; pageSize: number; last: number; wrapAtEnd?: boolean }
  | { kind: 'separate'; start: number | null; pageSize: number; last: number };

export function inlineMenuPageKeys(pager: MenuPager | undefined, focused: boolean) {
  if (pager === undefined) return undefined;
  const target = (action: ScrollKeyAction): number | null => {
    if (pager.kind === 'separate') {
      if (action === 'page-up') return null;
      if (pager.start === null) return action === 'page-down' ? 0 : null;
    } else if (pager.wrapAtEnd && action === 'page-down' && pager.start === pager.last) {
      return 0;
    }
    return stepForScrollAction({
      action,
      position: pager.start ?? 0,
      page: pager.pageSize,
      last: pager.last,
    });
  };
  const up = target('page-up') !== pager.start;
  const down = target('page-down') !== pager.start;
  const hint = scrollHint(LINE_KEYS, { up, down });
  if (hint === undefined) return undefined;
  return {
    up,
    down,
    label: hint.key,
    read(input: string, key: Key) {
      if (!focused && !key.pageUp && !key.pageDown) return undefined;
      const action = resolveScrollKey({ input, key, lineKeys: LINE_KEYS });
      if (action === null) return undefined;
      const next = target(action);
      return next === pager.start ? undefined : next;
    },
  };
}

export function inlineMenuKeys({
  focused,
  rowCount,
  listRows,
  tabToComposer,
  composerAvailable = true,
  composerHint,
  page,
}: {
  focused: boolean;
  rowCount: number;
  listRows: number;
  tabToComposer?: string | undefined;
  composerAvailable?: boolean | undefined;
  composerHint?: LegendSegment | undefined;
  page?: ReturnType<typeof inlineMenuPageKeys>;
}) {
  const confirm = focused && rowCount > 0 && listRows > 0;
  return {
    select: { live: confirm && selectHint(rowCount) !== undefined, hint: SELECT_HINT },
    confirm: { live: confirm, hint: CONFIRM_HINT },
    tab: {
      owner: focused ? 'menu' : composerAvailable ? 'composer' : undefined,
      hint: focused ? tabToComposer : composerAvailable ? BACK_TO_ACTIONS : undefined,
    },
    composerHint: !focused && composerAvailable ? composerHint : undefined,
    page,
  } as const;
}

export function inlineMenuLegend(keys: ReturnType<typeof inlineMenuKeys>): LegendSegment[] {
  return [
    ...[keys.select, keys.confirm]
      .filter(({ live }) => live)
      .map(({ hint }) => ({ text: `${hint.key} ${hint.verb}` })),
    ...(keys.composerHint === undefined ? [] : [keys.composerHint]),
    ...(keys.tab.hint === undefined
      ? []
      : [{ text: keys.tab.hint, dropOrder: keys.tab.owner === 'composer' ? 1 : 0 }]),
  ];
}
