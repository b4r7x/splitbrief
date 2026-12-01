import { describe, expect, it } from 'vitest';
import {
  buildProgressRowCount,
  getChromeContentWidth,
  getChromeHeight,
  WORKFLOW_CHROME_ROWS,
} from './chrome-rows.js';
import { getWorkflowTranscript, getWorkflowTranscriptRoom } from './rect.js';
import { workflowScreenLayout } from './screen.js';

const screen = (input: Parameters<typeof workflowScreenLayout>[0]) => {
  const layout = workflowScreenLayout(input);
  return { ...layout, transcript: getWorkflowTranscript(layout.transcriptRoom) };
};

const atRest = {
  cols: 100,
  rows: 30,
  inputRows: 1,
  feedbackRows: 1,
  sidebarVisible: true,
  requestedPromptRows: 0,
  phase: 'planning' as const,
  cancelled: false,
  halted: false,
  atRest: true,
  parked: false,
};

describe('workflowScreenLayout', () => {
  it('gives the panel the rows it asks for and the transcript the rest of the middle', () => {
    const middle = atRest.rows - getChromeHeight(atRest.inputRows, atRest.feedbackRows, 0);
    expect(screen({ ...atRest, requestedPromptRows: 4 })).toMatchObject({
      progressRows: 0,
      promptBoxRows: 4,
      transcript: { height: middle - 4, footerRule: true },
    });
  });

  it('keeps one row for an open panel while the chrome fits, and none once the chrome overflows', () => {
    // A transcript with no row draws no rule under it, so that rule is not chrome here.
    const chrome =
      getChromeHeight(atRest.inputRows, atRest.feedbackRows, 0) -
      WORKFLOW_CHROME_ROWS.footerDivider;
    const fits = workflowScreenLayout({ ...atRest, rows: chrome, requestedPromptRows: 4 });
    const overflows = workflowScreenLayout({ ...atRest, rows: chrome - 1, requestedPromptRows: 4 });
    expect(fits.promptBoxRows).toBe(1);
    expect(overflows.promptBoxRows).toBe(0);
    expect(getWorkflowTranscript(fits.transcriptRoom)).toEqual({ height: 0, footerRule: false });
    expect(getWorkflowTranscript(overflows.transcriptRoom)).toEqual({
      height: 0,
      footerRule: false,
    });
  });

  describe('the rule under the transcript', () => {
    const chrome = getChromeHeight(atRest.inputRows, atRest.feedbackRows, 0);
    // Both rules leave this middle between them.
    const middle = 9;
    const short = { ...atRest, cols: 60, rows: chrome + middle };

    it('goes when the panel leaves the transcript no row, and the panel takes its row', () => {
      const clipped = workflowScreenLayout({ ...short, requestedPromptRows: middle + 3 });
      const below = workflowScreenLayout({
        ...short,
        requestedPromptRows: short.rows,
        panelBelow: true,
      });
      expect(clipped.promptBoxRows).toBe(middle + 1);
      expect(below.promptBoxRows).toBe(middle + 1);
      expect(getWorkflowTranscript(clipped.transcriptRoom)).toEqual({
        height: 0,
        footerRule: false,
      });
    });

    it('goes when the panel fills the middle whole, and the transcript takes its row', () => {
      expect(
        getWorkflowTranscript(
          getWorkflowTranscriptRoom({
            rows: short.rows,
            inputRows: short.inputRows,
            feedbackRows: short.feedbackRows,
            promptRows: middle,
          }),
        ).height,
      ).toBe(1);
      expect(screen({ ...short, requestedPromptRows: middle })).toMatchObject({
        promptBoxRows: middle,
        transcript: { height: 1, footerRule: false },
      });
    });

    it('stays while the transcript keeps a row above it', () => {
      expect(screen({ ...short, requestedPromptRows: middle - 1 })).toMatchObject({
        promptBoxRows: middle - 1,
        transcript: { height: 1, footerRule: true },
      });
    });
  });

  it('gives the panel one row less when the feedback row takes two rows for its message', () => {
    const tight = { ...atRest, cols: 80, rows: 24, requestedPromptRows: 99 };
    const oneRow = screen(tight);
    const twoRows = screen({ ...tight, feedbackRows: 2 });
    expect(twoRows.promptBoxRows).toBe(oneRow.promptBoxRows - 1);
    expect(twoRows.transcript).toEqual(oneRow.transcript);
  });

  it('paints the build block only while a brief builds and no panel asks for rows', () => {
    const building = { ...atRest, phase: 'implementing' as const, atRest: false };
    const blockRows = buildProgressRowCount(getChromeContentWidth(building.cols));
    const middle =
      building.rows - getChromeHeight(building.inputRows, building.feedbackRows, blockRows);
    expect(screen(building)).toMatchObject({
      progressRows: blockRows,
      promptBoxRows: 0,
      transcript: { height: middle, footerRule: true },
    });
    expect(workflowScreenLayout({ ...building, requestedPromptRows: 2 }).progressRows).toBe(0);
    expect(workflowScreenLayout({ ...building, halted: true }).progressRows).toBe(0);
    expect(workflowScreenLayout({ ...building, parked: true }).progressRows).toBe(0);
    expect(workflowScreenLayout({ ...building, cancelled: true }).progressRows).toBe(0);
  });

  it('opens the sidebar only when it is shown on a terminal past the breakpoint, and narrows the transcript by it', () => {
    const narrow = workflowScreenLayout({ ...atRest, cols: 100 });
    const wide = workflowScreenLayout({ ...atRest, cols: 160 });
    const hidden = workflowScreenLayout({ ...atRest, cols: 160, sidebarVisible: false });
    expect(narrow.sidebarWidth).toBe(0);
    expect(hidden.sidebarWidth).toBe(0);
    expect(wide.sidebarWidth).toBeGreaterThan(0);
    expect(hidden.contentWidth - wide.contentWidth).toBeGreaterThan(wide.sidebarWidth);
  });
});
