import { describe, expect, it } from 'vitest';
import { getChromeHeight, WORKFLOW_GUTTER_X } from './chrome-rows.js';
import {
  clampWorkflowPromptRows,
  getReviewContentLayout,
  getReviewColumnWidth,
  getSidebarStatusColumnCells,
  getSidebarTaskListRows,
  getSidebarTaskTitleWidth,
  getSidebarTaskWindow,
  getWorkflowContentWidth,
  getWorkflowSidebarWidth,
  getWorkflowTranscript,
  getWorkflowTranscriptRoom,
  SIDEBAR_BREAKPOINT_COLS,
  WORKFLOW_SIDEBAR_GAP,
} from './rect.js';

const transcriptHeight = (input: Parameters<typeof getWorkflowTranscriptRoom>[0]) =>
  getWorkflowTranscript(getWorkflowTranscriptRoom(input)).height;

describe('workflow viewport layout', () => {
  it('keeps the sidebar status reservation explicit at the call boundary', () => {
    expect(getSidebarStatusColumnCells({ hasStatusTail: false })).toBe(0);
    expect(getSidebarStatusColumnCells({ hasStatusTail: true })).toBeGreaterThan(0);
  });

  it('splits width between gutters, sidebar, and gap exactly, only when the sidebar is visible above the breakpoint', () => {
    const cols = 121;

    // Without a sidebar the transcript spends the left gutter as its own lead, so the pane keeps
    // only the right one out.
    expect(getWorkflowSidebarWidth({ cols, sidebarVisible: false })).toBe(0);
    expect(getWorkflowContentWidth({ cols, sidebarVisible: false })).toBe(cols - WORKFLOW_GUTTER_X);

    expect(getWorkflowSidebarWidth({ cols: 100, sidebarVisible: true })).toBe(0);
    expect(getWorkflowContentWidth({ cols: 100, sidebarVisible: true })).toBe(
      100 - WORKFLOW_GUTTER_X,
    );

    const sidebar = getWorkflowSidebarWidth({ cols, sidebarVisible: true });
    const content = getWorkflowContentWidth({ cols, sidebarVisible: true });
    expect(sidebar).toBeGreaterThan(0);
    expect(content).toBeGreaterThan(0);
    expect(WORKFLOW_SIDEBAR_GAP).toBe(2);
    expect(sidebar + WORKFLOW_SIDEBAR_GAP + content).toBe(cols - WORKFLOW_GUTTER_X * 2);
  });

  it('hides the sidebar below the workflow breakpoint and clamps its share between a floor and a ceiling above it', () => {
    expect(SIDEBAR_BREAKPOINT_COLS).toBe(120);
    expect(getWorkflowSidebarWidth({ cols: 119, sidebarVisible: true })).toBe(0);
    expect(getWorkflowSidebarWidth({ cols: 120, sidebarVisible: true })).toBe(0);
    expect(getWorkflowSidebarWidth({ cols: 121, sidebarVisible: true })).toBeGreaterThan(0);

    const atBreakpoint = getWorkflowSidebarWidth({ cols: 121, sidebarVisible: true });
    const atMid = getWorkflowSidebarWidth({ cols: 160, sidebarVisible: true });
    const atCap = getWorkflowSidebarWidth({ cols: 200, sidebarVisible: true });
    const atWide = getWorkflowSidebarWidth({ cols: 400, sidebarVisible: true });

    expect(atBreakpoint).toBeGreaterThan(0);
    expect(atMid).toBeGreaterThan(atBreakpoint);
    expect(atCap).toBe(atWide);
    expect(atWide).toBeLessThan(Math.floor(400 * 0.25));
    expect(getWorkflowSidebarWidth({ cols: 400, sidebarVisible: false })).toBe(0);
  });

  it('gives the task title the interior of the box the row paints into, and less when a status tail reserves cells', () => {
    const width = 48;
    expect(getSidebarTaskTitleWidth({ width, reservedTailCells: 0 })).toBe(width - 6);
    const withTail = getSidebarTaskTitleWidth({ width, reservedTailCells: 5 });
    expect(withTail).toBe(width - 6 - 5);
    expect(withTail).toBeLessThan(getSidebarTaskTitleWidth({ width, reservedTailCells: 0 }));
  });

  it('never shrinks the task title below a readable minimum', () => {
    expect(getSidebarTaskTitleWidth({ width: 10, reservedTailCells: 0 })).toBeGreaterThan(0);
    expect(getSidebarTaskTitleWidth({ width: 10, reservedTailCells: 20 })).toBe(
      getSidebarTaskTitleWidth({ width: 10, reservedTailCells: 0 }),
    );
  });

  it('subtracts chrome + input rows from viewport height and clamps at zero', () => {
    expect(transcriptHeight({ rows: 24, inputRows: 2, feedbackRows: 1 })).toBe(17);

    const tall = transcriptHeight({ rows: 30, inputRows: 4, feedbackRows: 1 });
    expect(tall).toBeGreaterThan(0);

    expect(transcriptHeight({ rows: 5, inputRows: 20, feedbackRows: 1 })).toBe(0);

    const base = transcriptHeight({ rows: 30, inputRows: 2, feedbackRows: 1 });
    const withExtraInput = transcriptHeight({ rows: 30, inputRows: 5, feedbackRows: 1 });
    expect(withExtraInput).toBeLessThan(base);
    expect(base - withExtraInput).toBe(3);
  });

  it('reserves the footer divider so the body is not too tall', () => {
    const rows = 24;
    const inputRows = 2;
    const viewport = transcriptHeight({ rows, inputRows, feedbackRows: 1 });

    expect(viewport).toBe(rows - getChromeHeight(inputRows, 1));

    // Legacy bottom chrome was feedback (1) + a one-row footer (1), with no divider. The modern
    // bottom adds the divider; the one-row byline hugs the terminal bottom, so the body is one row
    // shorter than legacy.
    const legacyBottomFixedWithoutDivider = 2;
    const legacyViewport = rows - 2 - legacyBottomFixedWithoutDivider - inputRows;
    expect(viewport).toBe(legacyViewport - 1);
  });

  it('caps prompt rows to the available middle area', () => {
    expect(
      clampWorkflowPromptRows({ rows: 10, inputRows: 3, feedbackRows: 1, promptRows: 999 }),
    ).toBeLessThan(10);
    expect(transcriptHeight({ rows: 10, inputRows: 3, feedbackRows: 1, promptRows: 999 })).toBe(0);
  });

  it('uses one exact sidebar breakpoint across all required widths', () => {
    for (const cols of [400, 160, 121, 120, 119, 80, 50, 40]) {
      const sidebarWidth = getWorkflowSidebarWidth({ cols, sidebarVisible: true });
      const expectedSidebar = cols > SIDEBAR_BREAKPOINT_COLS;

      expect(sidebarWidth > 0).toBe(expectedSidebar);
      expect(getWorkflowContentWidth({ cols, sidebarVisible: true })).toBe(
        expectedSidebar
          ? cols - sidebarWidth - WORKFLOW_SIDEBAR_GAP - WORKFLOW_GUTTER_X * 2
          : cols - WORKFLOW_GUTTER_X,
      );
    }
  });
});

describe('review document layout', () => {
  it('spans the workflow content width past the gutter its frame stands in', () => {
    expect(getReviewColumnWidth(180)).toBe(180 - WORKFLOW_GUTTER_X);
    expect(getReviewColumnWidth(80)).toBe(80 - WORKFLOW_GUTTER_X);
  });
});

describe('getReviewContentLayout', () => {
  it('reserves the title header and the divider+line footer when content overflows', () => {
    const fits = getReviewContentLayout(10, 3);
    expect(fits).toEqual({ contentHeight: 8, showFooter: false });

    const overflows = getReviewContentLayout(10, 12);
    expect(overflows).toEqual({ contentHeight: 6, showFooter: true });
    expect(overflows.contentHeight).toBeLessThan(fits.contentHeight);
    expect(2 + overflows.contentHeight + 2).toBe(10);
  });

  it('does not show a footer when the container only has room for review chrome', () => {
    expect(getReviewContentLayout(2, 20)).toEqual({
      contentHeight: 0,
      showFooter: false,
    });
    expect(getReviewContentLayout(1, 20).contentHeight).toBe(0);
    expect(getReviewContentLayout(0, 0).contentHeight).toBe(0);
  });

  it('keeps the document rows the footer would have counted when they are the only ones', () => {
    expect(getReviewContentLayout(4, 20)).toEqual({ contentHeight: 2, showFooter: false });
    expect(getReviewContentLayout(5, 20)).toEqual({ contentHeight: 1, showFooter: true });
  });
});

describe('sidebar task list geometry', () => {
  it('leaves the list every row the sidebar chrome and footer do not claim', () => {
    expect(getSidebarTaskListRows({ height: 14, footerRows: 3 })).toBe(8);
    expect(getSidebarTaskListRows({ height: 14, footerRows: 6 })).toBe(5);
    expect(getSidebarTaskListRows({ height: 24, footerRows: 3 })).toBe(18);
    expect(getSidebarTaskListRows({ height: 24, footerRows: 4 })).toBe(17);
    expect(getSidebarTaskListRows({ height: 7, footerRows: 3 })).toBe(1);
    expect(getSidebarTaskListRows({ height: 5, footerRows: 3 })).toBe(0);
    expect(getSidebarTaskListRows({ height: 0, footerRows: 0 })).toBe(0);
  });

  it('shows the whole list when it fits', () => {
    expect(getSidebarTaskWindow({ itemCount: 4, anchorIndex: 2, rows: 8 })).toEqual({
      start: 0,
      end: 4,
      hiddenAbove: 0,
      hiddenBelow: 0,
      showAbove: false,
      showBelow: false,
      combine: false,
    });
  });

  it('keeps the anchor visible and never exceeds the row budget when the list overflows', () => {
    for (const rows of [1, 2, 3, 5, 8, 13]) {
      for (let anchor = 0; anchor < 20; anchor += 1) {
        const window = getSidebarTaskWindow({ itemCount: 20, anchorIndex: anchor, rows });
        const visible = window.end - window.start;
        const used =
          visible +
          (window.showAbove ? 1 : 0) +
          (window.showBelow ? 1 : 0) +
          (window.combine ? 1 : 0);

        expect(used, `rows ${rows} anchor ${anchor}`).toBeLessThanOrEqual(rows);
        expect(visible, `rows ${rows} anchor ${anchor}`).toBeGreaterThan(0);
        expect(window.hiddenAbove + visible + window.hiddenBelow).toBe(20);
        expect(anchor, `anchor ${anchor} outside window at rows ${rows}`).toBeGreaterThanOrEqual(
          window.start,
        );
        expect(anchor).toBeLessThan(window.end);
      }
    }
  });

  it('drops the overflow markers rather than the only task row it can show', () => {
    expect(getSidebarTaskWindow({ itemCount: 20, anchorIndex: 9, rows: 1 })).toEqual({
      start: 9,
      end: 10,
      hiddenAbove: 9,
      hiddenBelow: 10,
      showAbove: false,
      showBelow: false,
      combine: false,
    });
  });

  it('collapses both markers into one row rather than hiding an overflowing edge', () => {
    // Two rows buy one task row and one marker row. Spending that marker on a single edge would
    // leave the other edge silently truncated, so the one row has to name both.
    expect(getSidebarTaskWindow({ itemCount: 20, anchorIndex: 9, rows: 2 })).toEqual({
      start: 9,
      end: 10,
      hiddenAbove: 9,
      hiddenBelow: 10,
      showAbove: false,
      showBelow: false,
      combine: true,
    });
  });

  it('never leaves an overflowing edge unreported once it can afford a marker row', () => {
    for (const rows of [2, 3, 5, 8, 13]) {
      for (let anchor = 0; anchor < 20; anchor += 1) {
        const window = getSidebarTaskWindow({ itemCount: 20, anchorIndex: anchor, rows });
        const reported = window.combine || (window.showAbove && window.showBelow);

        if (window.hiddenAbove > 0 && window.hiddenBelow > 0) {
          expect(reported, `rows ${rows} anchor ${anchor} hides an edge`).toBe(true);
        }
      }
    }
  });

  it('anchors to the top and the bottom without wasting a marker row', () => {
    expect(getSidebarTaskWindow({ itemCount: 10, anchorIndex: 0, rows: 4 })).toEqual({
      start: 0,
      end: 3,
      hiddenAbove: 0,
      hiddenBelow: 7,
      showAbove: false,
      showBelow: true,
      combine: false,
    });
    expect(getSidebarTaskWindow({ itemCount: 10, anchorIndex: 9, rows: 4 })).toEqual({
      start: 7,
      end: 10,
      hiddenAbove: 7,
      hiddenBelow: 0,
      showAbove: true,
      showBelow: false,
      combine: false,
    });
  });

  it('returns an empty window when there is no room or nothing to show', () => {
    expect(getSidebarTaskWindow({ itemCount: 5, anchorIndex: 2, rows: 0 })).toEqual({
      start: 0,
      end: 0,
      hiddenAbove: 0,
      hiddenBelow: 5,
      showAbove: false,
      showBelow: false,
      combine: false,
    });
    expect(getSidebarTaskWindow({ itemCount: 0, anchorIndex: 0, rows: 6 })).toEqual({
      start: 0,
      end: 0,
      hiddenAbove: 0,
      hiddenBelow: 0,
      showAbove: false,
      showBelow: false,
      combine: false,
    });
  });
});

describe('progress rows', () => {
  it('takes its rows from the body', () => {
    const layout = { rows: 40, inputRows: 3, feedbackRows: 1 };
    expect(transcriptHeight({ ...layout, progressRows: 2 })).toBe(transcriptHeight(layout) - 2);
  });
});
