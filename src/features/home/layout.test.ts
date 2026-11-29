import { describe, expect, it } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { MARK_SLOT_CELLS } from '../../components/row-leading.js';
import { resolveImplementerProfiles } from '../../core/config/accessors/implementer-profiles.js';
import { formatCollapsedSeatRows } from '../../core/crew/seat-line/collapse.js';
import { collapsedReviewSeat } from '../../core/crew/seats.js';
import { readCrewDisplayNames } from '../../hooks/use-crew-display-names.js';
import { wrapHard } from '../../utils/display-text/wrap.js';
import { minimumHomeSeatRows } from './components/seat-block.js';
import { deriveHomeComposerHint } from './hint.js';
import {
  deriveHomeLayoutState,
  getHomeLayout,
  homeWidth,
  NO_CONFIG_NOTICE,
  RESTING_DOCK_ROWS,
} from './layout.js';
import { getLogoHeight } from './logo.js';

const AT_REST = { dockRows: RESTING_DOCK_ROWS, noConfig: false } as const;

describe('getHomeLayout', () => {
  it('sizes the dock and body to one wide overlay budget on tall terminals', () => {
    const layout = getHomeLayout({ cols: 160, rows: 42, ...AT_REST });
    expect(layout).toMatchObject({
      width: 108,
      heading: 'full',
      inputBottomMargin: 2,
    });
  });

  it('gives the body the same width at each catalogued viewport', () => {
    expect(getHomeLayout({ cols: 120, rows: 40, ...AT_REST }).width).toBe(108);
    expect(getHomeLayout({ cols: 80, rows: 24, ...AT_REST }).width).toBe(76);
    expect(getHomeLayout({ cols: 60, rows: 18, ...AT_REST }).width).toBe(56);
  });

  it('budgets session rows against the seat block at each catalogued viewport', () => {
    expect(getHomeLayout({ cols: 120, rows: 40, ...AT_REST }).recentSessionLimit).toBe(18);
    expect(getHomeLayout({ cols: 80, rows: 24, ...AT_REST }).recentSessionLimit).toBe(5);
    expect(getHomeLayout({ cols: 60, rows: 18, ...AT_REST }).recentSessionLimit).toBe(2);
  });

  it('keeps medium terminals on the full logo', () => {
    expect(getHomeLayout({ cols: 100, rows: 32, ...AT_REST })).toMatchObject({
      width: 90,
      heading: 'full',
      inputBottomMargin: 1,
    });
  });

  it('uses the compact logo on shorter terminals', () => {
    expect(getHomeLayout({ cols: 80, rows: 20, ...AT_REST })).toMatchObject({
      width: 76,
      heading: 'compact',
      inputBottomMargin: 0,
    });
  });

  it('falls back to the compact logo when the full wordmark cannot fit', () => {
    const layout = getHomeLayout({ cols: 50, rows: 30, ...AT_REST });
    expect(layout.heading).toBe('compact');
  });

  it('puts the one-row wordmark in the logo slot when the logo is wider than the body', () => {
    expect(getHomeLayout({ cols: 41, rows: 18, ...AT_REST }).heading).toBe('compact');
    expect(getHomeLayout({ cols: 40, rows: 18, ...AT_REST }).heading).toBe('wordmark');
  });

  it('keeps the full logo over a resting dock at 120x40', () => {
    expect(getHomeLayout({ cols: 120, rows: 40, sessionCount: 8, ...AT_REST }).heading).toBe(
      'full',
    );
  });

  it('gives the heading slot to the wordmark under a long draft at 60x18, with one session and its count', () => {
    expect(
      getHomeLayout({ cols: 60, rows: 18, sessionCount: 8, dockRows: 9, noConfig: true }),
    ).toMatchObject({
      heading: 'wordmark',
      recentSessionLimit: 1,
      showHiddenCount: true,
      sessionCapacity: 2,
    });
  });

  it('gives the heading slot to the wordmark under a long draft at 80x24', () => {
    expect(
      getHomeLayout({ cols: 80, rows: 24, sessionCount: 12, dockRows: 8, noConfig: true }),
    ).toMatchObject({
      heading: 'wordmark',
      recentSessionLimit: 6,
      showHiddenCount: true,
      sessionCapacity: 7,
    });
  });

  it('keeps the wordmark and one session row under a long draft and a message at 60x18', () => {
    expect(
      getHomeLayout({ cols: 60, rows: 18, sessionCount: 8, dockRows: 12, noConfig: false }),
    ).toMatchObject({
      heading: 'wordmark',
      recentSessionLimit: 1,
      showHiddenCount: false,
    });
  });

  it('leaves the heading slot empty only when even the wordmark would cut the crew block', () => {
    expect(getHomeLayout({ cols: 60, rows: 12, dockRows: 9, noConfig: false }).heading).toBe(
      'wordmark',
    );
    expect(getHomeLayout({ cols: 60, rows: 12, dockRows: 10, noConfig: false }).heading).toBeNull();
  });

  it('gives a focused list the wordmark when it then shows more sessions', () => {
    expect(
      getHomeLayout({ cols: 80, rows: 24, sessionCount: 8, sessionsFocused: true, ...AT_REST }),
    ).toMatchObject({ heading: 'wordmark', recentSessionLimit: 7 });
  });

  it('keeps the logo over a focused list that shows every session under it', () => {
    expect(
      getHomeLayout({ cols: 120, rows: 40, sessionCount: 3, sessionsFocused: true, ...AT_REST })
        .heading,
    ).toBe('full');
  });

  it('budgets two body gap rows at narrow and wide layouts', () => {
    const narrow = getHomeLayout({ cols: 80, rows: 18, ...AT_REST });
    const wide = getHomeLayout({ cols: 120, rows: 18, ...AT_REST });
    expect(narrow.recentSessionLimit).toBe(2);
    expect(wide.recentSessionLimit).toBe(1);
  });

  it('does not allocate sessions when the body gaps consume a short terminal', () => {
    const layout = getHomeLayout({
      cols: 80,
      rows: 16,
      sessionCount: 2,
      ...AT_REST,
    });
    expect(layout.recentSessionLimit).toBe(0);
    expect(layout.showHiddenCount).toBe(false);
  });

  it('accounts the focused filter rows before session capacity', () => {
    // At 40 columns the wordmark heads both layouts, so only the filter block differs.
    const baseRows = 18;
    const focusedChromeRows = 4;
    const sessionCount = 2;

    const unfocused = getHomeLayout({
      cols: 40,
      rows: baseRows,
      sessionCount,
      ...AT_REST,
    });
    const focusedAtSameHeight = getHomeLayout({
      cols: 40,
      rows: baseRows,
      sessionCount,
      sessionsFocused: true,
      ...AT_REST,
    });
    const focusedWithChromeRows = getHomeLayout({
      cols: 40,
      rows: baseRows + focusedChromeRows,
      sessionCount,
      sessionsFocused: true,
      ...AT_REST,
    });

    expect(focusedAtSameHeight.recentSessionLimit).toBeLessThan(unfocused.recentSessionLimit);
    expect(focusedWithChromeRows.recentSessionLimit).toBe(unfocused.recentSessionLimit);
    expect(focusedWithChromeRows.showHiddenCount).toBe(false);
  });

  it('reserves a row for +N more when capacity allows more than one session row', () => {
    const layout = getHomeLayout({
      cols: 80,
      rows: 18,
      sessionCount: 25,
      ...AT_REST,
    });
    expect(layout.recentSessionLimit).toBe(1);
    expect(layout.showHiddenCount).toBe(true);
  });

  it('uses all safe vertical space for recent sessions on tall terminals', () => {
    const layout = getHomeLayout({ cols: 120, rows: 60, ...AT_REST });
    expect(layout.recentSessionLimit).toBeGreaterThan(20);
  });

  it('grows the session limit monotonically with terminal height', () => {
    const limits = [14, 18, 24, 30, 42, 60].map(
      (rows) => getHomeLayout({ cols: 120, rows, ...AT_REST }).recentSessionLimit,
    );
    limits.reduce((prev, current) => {
      expect(current).toBeGreaterThanOrEqual(prev);
      return current;
    });
    expect(limits.every((n) => n >= 0)).toBe(true);
  });

  it('clamps recentSessionLimit to exactly 0 on a tiny terminal', () => {
    const layout = getHomeLayout({ cols: 80, rows: 8, ...AT_REST });
    expect(layout.recentSessionLimit).toBe(0);
  });

  it('shifts recentSessionLimit when the sessions header gains a row at equal height', () => {
    const narrow = getHomeLayout({ cols: 100, rows: 36, ...AT_REST }).recentSessionLimit;
    const wide = getHomeLayout({ cols: 120, rows: 36, ...AT_REST }).recentSessionLimit;
    expect(narrow).not.toBe(wide);
    expect(narrow).toBeGreaterThan(wide);
  });

  it('lets a two-row dock growth take the blank tail rows before any content', () => {
    expect(
      getHomeLayout({ cols: 80, rows: 24, sessionCount: 25, dockRows: 6, noConfig: false }),
    ).toEqual(getHomeLayout({ cols: 80, rows: 24, sessionCount: 25, ...AT_REST }));
  });

  it('shrinks the session list before the logo while the list keeps a row and its count', () => {
    const layout = getHomeLayout({
      cols: 80,
      rows: 24,
      sessionCount: 25,
      dockRows: 7,
      noConfig: false,
    });
    expect(layout).toMatchObject({
      heading: 'full',
      recentSessionLimit: 3,
      showHiddenCount: true,
    });
  });

  it('gives the logo rows to the session list under the wordmark when a four-row message moves the logo out', () => {
    const layout = getHomeLayout({
      cols: 60,
      rows: 18,
      sessionCount: 8,
      dockRows: 7,
      noConfig: false,
    });
    expect(layout).toMatchObject({
      heading: 'wordmark',
      recentSessionLimit: 5,
      showHiddenCount: true,
      sessionCapacity: 6,
    });
  });

  it('keeps the logo when a four-row message leaves room for the crew and no sessions exist', () => {
    expect(getHomeLayout({ cols: 60, rows: 18, dockRows: 7, noConfig: false }).heading).toBe(
      'compact',
    );
  });

  it('lets the No config notice take the blank tail rows of a resting home', () => {
    for (const viewport of [
      { cols: 120, rows: 40 },
      { cols: 80, rows: 24 },
      { cols: 60, rows: 18 },
    ]) {
      expect(
        getHomeLayout({
          ...viewport,
          sessionCount: 25,
          dockRows: RESTING_DOCK_ROWS,
          noConfig: true,
        }),
      ).toEqual(
        getHomeLayout({
          ...viewport,
          sessionCount: 25,
          dockRows: RESTING_DOCK_ROWS,
          noConfig: false,
        }),
      );
    }
  });

  it('pins inputBottomMargin tier boundaries at 29/30 and 37/38', () => {
    expect(getHomeLayout({ cols: 120, rows: 29, ...AT_REST }).inputBottomMargin).toBe(0);
    expect(getHomeLayout({ cols: 120, rows: 30, ...AT_REST }).inputBottomMargin).toBe(1);
    expect(getHomeLayout({ cols: 120, rows: 37, ...AT_REST }).inputBottomMargin).toBe(1);
    expect(getHomeLayout({ cols: 120, rows: 38, ...AT_REST }).inputBottomMargin).toBe(2);
  });
});

describe('deriveHomeLayoutState', () => {
  const SCREEN = {
    sessionCount: 0,
    listedSessions: 0,
    sessionsFocused: false,
    toolCheck: null,
    ...AT_REST,
  } as const;
  const sessions = (count: number) => ({ sessionCount: count, listedSessions: count });

  it('lets the recent sessions take focus only where the focused list keeps a row and a run is listed', () => {
    // A long draft and a message leave the list one row, and the filter block needs four.
    const noFocusedRow = deriveHomeLayoutState({
      ...SCREEN,
      cols: 60,
      rows: 18,
      dockRows: 12,
      ...sessions(3),
    });
    expect(noFocusedRow).toMatchObject({ listShown: true, canFocus: false });
    const noRun = deriveHomeLayoutState({ ...SCREEN, cols: 80, rows: 24 });
    expect(noRun).toMatchObject({ listShown: false, canFocus: false });
    const focusable = deriveHomeLayoutState({ ...SCREEN, cols: 80, rows: 24, ...sessions(3) });
    expect(focusable).toMatchObject({ listShown: true, canFocus: true });
  });

  it('uses the focused layout only while the focus holds', () => {
    const focused = deriveHomeLayoutState({
      ...SCREEN,
      cols: 80,
      rows: 24,
      ...sessions(3),
      sessionsFocused: true,
    });
    expect(focused.sessionsActive).toBe(true);
    expect(focused.layout).toEqual(
      getHomeLayout({ cols: 80, rows: 24, sessionCount: 3, sessionsFocused: true, ...AT_REST }),
    );
    const noFocusedRow = deriveHomeLayoutState({
      ...SCREEN,
      cols: 60,
      rows: 18,
      dockRows: 12,
      ...sessions(3),
      sessionsFocused: true,
    });
    expect(noFocusedRow.sessionsActive).toBe(false);
    expect(noFocusedRow.layout).toEqual(
      getHomeLayout({ cols: 60, rows: 18, sessionCount: 3, dockRows: 12, noConfig: false }),
    );
  });

  it('fits the tool check box only on a terminal of 24 rows or more', () => {
    expect(deriveHomeLayoutState({ ...SCREEN, cols: 80, rows: 23 }).discoveryPanelFits).toBe(false);
    expect(deriveHomeLayoutState({ ...SCREEN, cols: 80, rows: 24 }).discoveryPanelFits).toBe(true);
  });

  it('gives the box up when the shown session rows leave it fewer than four rows', () => {
    // The box is its three rows and one breathing row.
    const oneRun = deriveHomeLayoutState({ ...SCREEN, cols: 80, rows: 24, ...sessions(1) });
    expect(oneRun.discoveryPanelFits).toBe(true);
    const twoRuns = deriveHomeLayoutState({ ...SCREEN, cols: 80, rows: 24, ...sessions(2) });
    expect(twoRuns.discoveryPanelFits).toBe(false);
    const resting = deriveHomeLayoutState({ ...SCREEN, cols: 120, rows: 40, ...sessions(13) });
    expect(resting.discoveryPanelFits).toBe(true);
    const focused = deriveHomeLayoutState({
      ...SCREEN,
      cols: 120,
      rows: 40,
      ...sessions(13),
      sessionsFocused: true,
    });
    expect(focused.discoveryPanelFits).toBe(false);
  });

  it('fits the box by the rows under the crew when no session list shows', () => {
    // A five-line draft leaves five rows under the crew of a project with no runs.
    const fiveLines = { ...SCREEN, cols: 80, rows: 24, dockRows: 8, toolCheck: 'cold' } as const;
    expect(deriveHomeLayoutState(fiveLines)).toMatchObject({
      discoveryPanelFits: true,
      hintNotice: false,
    });
    // A message over the draft leaves three: the hint line carries the check.
    expect(deriveHomeLayoutState({ ...fiveLines, dockRows: 10 })).toMatchObject({
      discoveryPanelFits: false,
      hintNotice: true,
    });
  });

  it('puts a warm check, or a running check whose box does not fit, on the hint line', () => {
    const fits = { ...SCREEN, cols: 80, rows: 24 };
    expect(deriveHomeLayoutState({ ...fits, toolCheck: 'warm' }).hintNotice).toBe(true);
    expect(deriveHomeLayoutState({ ...fits, toolCheck: 'cold' }).hintNotice).toBe(false);
    expect(deriveHomeLayoutState({ ...fits, toolCheck: 'failed' }).hintNotice).toBe(false);
    expect(deriveHomeLayoutState(fits).hintNotice).toBe(false);
    const noFit = { ...SCREEN, cols: 80, rows: 23 };
    expect(deriveHomeLayoutState({ ...noFit, toolCheck: 'cold' }).hintNotice).toBe(true);
    // A settled check is a notice above the composer at every size, never the hint line.
    expect(deriveHomeLayoutState({ ...noFit, toolCheck: 'failed' }).hintNotice).toBe(false);
    expect(deriveHomeLayoutState({ ...noFit, toolCheck: 'not-run' }).hintNotice).toBe(false);
    expect(deriveHomeLayoutState(noFit).hintNotice).toBe(false);
  });

  it('gives the collapsed seat line the session rows nothing fills, up to one row per seat', () => {
    expect(deriveHomeLayoutState({ ...SCREEN, cols: 60, rows: 18 }).seatLineRows).toBe(3);
    expect(
      deriveHomeLayoutState({ ...SCREEN, cols: 60, rows: 18, ...sessions(8) }).seatLineRows,
    ).toBe(1);
  });

  it('gives the collapsed seat line the session heading rows when no session list shows', () => {
    // A two-row notice and a two-line draft, then a six-line draft, over a project with no runs.
    expect(deriveHomeLayoutState({ ...SCREEN, cols: 60, rows: 18, dockRows: 8 }).seatLineRows).toBe(
      3,
    );
    expect(deriveHomeLayoutState({ ...SCREEN, cols: 60, rows: 18, dockRows: 9 }).seatLineRows).toBe(
      2,
    );
    // The same draft over eight runs: the list's heading and its row take those rows.
    expect(
      deriveHomeLayoutState({ ...SCREEN, cols: 60, rows: 18, dockRows: 9, ...sessions(8) })
        .seatLineRows,
    ).toBe(1);
  });
});

// A focused list needs a run to focus.
const SESSION_STATES = [
  [0, false],
  [1, false],
  [1, true],
  [3, false],
  [3, true],
  [8, false],
  [8, true],
] as const;

// The cols, the runs and the rows the No config notice and its gap take.
type Screen = { cols: number; runs: number; noticeRows: number };
type HomeLayoutState = ReturnType<typeof deriveHomeLayoutState>;

// The rows Home draws above its dock, counted from its render tree: the heading, the crew block,
// the No config notice and the session list, each item after the first under a one-row gap. The
// list's bottom margin is not counted: it is one of the body's two blank rows of slack.
function drawnRows(screen: Screen, state: HomeLayoutState, crewRows: number): number {
  const { layout } = state;
  const heading =
    layout.heading === null
      ? 0
      : layout.heading === 'wordmark'
        ? 1
        : getLogoHeight(layout.heading) + 1;
  const notice = screen.noticeRows;
  if (!state.listShown) return heading + crewRows + notice;
  const shown = Math.min(screen.runs, layout.recentSessionLimit);
  const listHeading = screen.cols >= 120 ? 2 : 1;
  const list = state.sessionsActive
    ? 4 + shown
    : shown + (layout.showHiddenCount && screen.runs > shown ? 1 : 0);
  return heading + crewRows + notice + 1 + listHeading + list;
}

describe('the recent sessions that ctrl+r opens on Home', () => {
  const LEGEND_FOR_ROWS = [
    'esc back',
    '⏎ open · y copy · esc back',
    '↑↓ select · ⏎ open · y copy · esc back',
  ] as const;

  function homeHint(state: ReturnType<typeof deriveHomeLayoutState>, recentRows: number): string {
    const { canFocus, sessionsActive, hintNotice } = state;
    const input = { canFocus, sessionsActive, hintNotice, recentRows, refreshFrame: '' };
    return (
      deriveHomeComposerHint({ ...input, interactionBlocked: false, toolCheck: null }).homeHint ??
      ''
    );
  }

  it('shows a session row and names only the keys that act on it wherever Home offers ctrl+r', () => {
    const failures: string[] = [];
    let offered = 0;
    for (const noConfig of [false, true]) {
      for (const minimumSeatRows of [1, 2, 3]) {
        for (let draftRows = 0; draftRows <= 6; draftRows++) {
          for (const runs of [1, 2, 3, 5]) {
            for (let cols = 40; cols <= 200; cols += 10) {
              for (let rows = 10; rows <= 40; rows++) {
                const screen = {
                  cols,
                  rows,
                  noConfig,
                  minimumSeatRows,
                  dockRows: RESTING_DOCK_ROWS + draftRows,
                  sessionCount: runs,
                  listedSessions: runs,
                  toolCheck: null,
                };
                const resting = deriveHomeLayoutState({ ...screen, sessionsFocused: false });
                if (!homeHint(resting, runs).includes('ctrl+r recent')) continue;
                offered++;
                const focused = deriveHomeLayoutState({ ...screen, sessionsFocused: true });
                // Only a list that draws holds rows and takes esc. It opens unfiltered, and the
                // legend counts every listed run until the list reports.
                const listRows = focused.listShown ? runs : 0;
                const shownRows = Math.min(listRows, focused.layout.recentSessionLimit);
                const legend = homeHint(focused, runs);
                const problems = [
                  shownRows > 0 ? '' : 'no session row draws, so nothing takes esc',
                  legend === LEGEND_FOR_ROWS[Math.min(listRows, 2)] ? '' : `legend "${legend}"`,
                  homeHint(focused, 0) === 'esc back' ? '' : 'a filter with no row keeps row keys',
                ].filter(Boolean);
                if (problems.length > 0) {
                  const where = `${cols}x${rows} crew ${minimumSeatRows} draft +${draftRows} ${runs} runs${noConfig ? ' no config' : ''}`;
                  failures.push(`${where}: ${problems.join('; ')}`);
                }
              }
            }
          }
        }
      }
    }
    expect(offered).toBeGreaterThan(0);
    expect(failures.length === 0 ? [] : [failures.length, ...failures.slice(0, 20)]).toEqual([]);
  });
});

describe('the collapsed crew line on Home', () => {
  const CREWS = {
    default: makeConfig(),
    'three routes': makeConfig({
      planner: { kind: 'cli', tool: 'codex', model: 'gpt-5.2-codex' },
      implementer: { kind: 'cli', tool: 'opencode', model: 'anthropic/claude-haiku-4-5' },
      reviewer: { kind: 'cli', tool: 'cursor', model: 'gpt-5' },
    }),
    'short names': makeConfig({
      planner: { kind: 'cli', tool: 'claude-code', model: 'opus' },
      implementer: { kind: 'shell', command: './build.sh', model: 'haiku' },
      reviewer: { kind: 'shell', command: './review.sh', model: 'sonnet' },
    }),
  };

  it('shows every crew by its model names wherever the blank rows under it hold them', () => {
    const crews = Object.entries(CREWS).map(([name, config]) => {
      const displayNames = readCrewDisplayNames(config);
      const seats = {
        planner: config.planner,
        build: resolveImplementerProfiles(config).defaultProfile.config,
        reviewer: collapsedReviewSeat(config),
      };
      return { name, config, displayNames, seats };
    });
    const failures: string[] = [];
    for (let cols = 40; cols <= 120; cols++) {
      const width = homeWidth(cols);
      const budget = width - MARK_SLOT_CELLS;
      const configNoticeRows = 1 + wrapHard(NO_CONFIG_NOTICE, budget).split('\n').length;
      const lines = crews.map(({ name, config, displayNames, seats }) => {
        const lineRows = [1, 2, 3].map(
          (rows) => formatCollapsedSeatRows({ ...seats, budget, rows, displayNames }).length,
        );
        const namesNeed =
          [1, 2, 3].find(
            (rows) =>
              formatCollapsedSeatRows({ ...seats, budget, rows, displayNames, line: 'model' })
                .length > 0,
          ) ?? Number.POSITIVE_INFINITY;
        return { name, config, lineRows, namesNeed };
      });
      // Below 24 rows the crew block collapses to the seat line.
      for (let rows = 12; rows < 24; rows++) {
        const minimums = lines.map((crew) => minimumHomeSeatRows(crew.config, width, rows));
        for (let dockRows = RESTING_DOCK_ROWS; dockRows <= 12; dockRows++) {
          const bodyRows = (state: HomeLayoutState) =>
            rows - state.layout.inputBottomMargin - dockRows;
          for (const noConfig of [false, true]) {
            const screen = { cols, noticeRows: noConfig ? configNoticeRows : 0 };
            const slack = Math.max(0, 2 - (dockRows - RESTING_DOCK_ROWS) - screen.noticeRows);
            for (const [runs, sessionsFocused] of SESSION_STATES) {
              // The layout reads a crew only through its fewest rows.
              const states = new Map<number, HomeLayoutState>();
              lines.forEach((crew, index) => {
                const minimumSeatRows = minimums[index] ?? 1;
                const state =
                  states.get(minimumSeatRows) ??
                  deriveHomeLayoutState({
                    cols,
                    rows,
                    dockRows,
                    noConfig,
                    sessionCount: runs,
                    listedSessions: runs,
                    minimumSeatRows,
                    sessionsFocused,
                    toolCheck: null,
                  });
                states.set(minimumSeatRows, state);
                const crewLine = (seatRows: number) => crew.lineRows[seatRows - 1] ?? 0;
                const seatRows = crewLine(state.seatLineRows);
                const drawn = drawnRows({ ...screen, runs }, state, seatRows + 1);
                const blank = Math.max(0, bodyRows(state) - drawn - slack);
                const where = `${crew.name} ${cols}x${rows} dock ${dockRows}${noConfig ? ' no config' : ''} ${runs} runs${sessionsFocused ? ' focused' : ''}`;
                if (state.seatLineRows < crew.namesNeed && crew.namesNeed <= seatRows + blank) {
                  failures.push(`${where}: tool words over ${blank} blank rows`);
                }
                const floorDrawn = drawnRows(
                  { ...screen, runs },
                  state,
                  crewLine(minimumSeatRows) + 1,
                );
                if (floorDrawn <= bodyRows(state) && drawn > bodyRows(state)) {
                  failures.push(
                    `${where}: the crew line pushes ${drawn - bodyRows(state)} rows out`,
                  );
                }
              });
            }
          }
        }
      }
    }
    expect(failures.length === 0 ? [] : [failures.length, ...failures.slice(0, 20)]).toEqual([]);
  });
});

describe('the tool check box on Home', () => {
  // The box is its three rows and one breathing row, on a terminal of 24 rows or more.
  const BOX_ROWS = 4;
  const BOX_MIN_ROWS = 24;
  // From 24 rows the crew block is its three seat rows and its status row.
  const CREW_ROWS = 4;
  // The tallest dock: a five-row message, the hint line, six draft rows and the box's two borders.
  const MAX_DOCK_ROWS = 14;

  it('shows the box wherever its rows fit under the drawn rows, and the check on the hint line elsewhere', () => {
    const failures: string[] = [];
    // From 120 cols the body is 108 wide and the list heading two rows, and past 44 rows no
    // heading or margin changes: the wider and taller screens repeat these layouts.
    for (let cols = 40; cols <= 120; cols++) {
      const budget = homeWidth(cols) - MARK_SLOT_CELLS;
      const configNoticeRows = 1 + wrapHard(NO_CONFIG_NOTICE, budget).split('\n').length;
      for (let rows = BOX_MIN_ROWS - 1; rows <= 44; rows++) {
        for (let dockRows = RESTING_DOCK_ROWS; dockRows <= MAX_DOCK_ROWS; dockRows++) {
          for (const noConfig of [false, true]) {
            const noticeRows = noConfig ? configNoticeRows : 0;
            const slack = Math.max(0, 2 - (dockRows - RESTING_DOCK_ROWS) - noticeRows);
            for (const [runs, sessionsFocused] of SESSION_STATES) {
              const state = deriveHomeLayoutState({
                cols,
                rows,
                dockRows,
                noConfig,
                sessionCount: runs,
                listedSessions: runs,
                sessionsFocused,
                toolCheck: 'cold',
              });
              const drawn = drawnRows({ cols, runs, noticeRows }, state, CREW_ROWS);
              const blank = rows - state.layout.inputBottomMargin - dockRows - drawn - slack;
              const fits = rows >= BOX_MIN_ROWS && blank >= BOX_ROWS;
              if (state.discoveryPanelFits !== fits || state.hintNotice === fits) {
                const where = `${cols}x${rows} dock ${dockRows}${noConfig ? ' no config' : ''} ${runs} runs${sessionsFocused ? ' focused' : ''}`;
                const shown = state.discoveryPanelFits ? 'shown' : 'hidden';
                failures.push(`${where}: box ${shown} over ${blank} blank rows`);
              }
            }
          }
        }
      }
    }
    expect(failures.length === 0 ? [] : [failures.length, ...failures.slice(0, 20)]).toEqual([]);
  });
});
