import { clamp } from '../../../utils/math.js';
import type { InputMode } from '../../../core/navigation/types.js';
import { getChromeHeight, WORKFLOW_CHROME_ROWS, WORKFLOW_GUTTER_X } from './chrome-rows.js';

export const WORKFLOW_SIDEBAR_GAP = 2;

export const SIDEBAR_BREAKPOINT_COLS = 120;
const WORKFLOW_SIDEBAR_SHARE = 0.25;
const WORKFLOW_SIDEBAR_MIN_WIDTH = 34;
const WORKFLOW_SIDEBAR_MAX_WIDTH = 48;
// 2 border cells + the 1-cell right padding + the 3-cell bar/marker/space prefix each row paints;
// the bar sits in the cell the left padding would take.
const SIDEBAR_TASK_ROW_OVERHEAD = 6;
const SIDEBAR_TASK_TITLE_MIN = 10;
// `escalated` is the longest status word, plus the two cells of gap before it.
const SIDEBAR_TASK_TAIL_CELLS = 11;

export interface SidebarWidthInput {
  cols: number;
  sidebarVisible: boolean;
}

export function getWorkflowSidebarWidth(input: SidebarWidthInput): number {
  const { cols, sidebarVisible } = input;
  if (!sidebarVisible || cols <= SIDEBAR_BREAKPOINT_COLS) return 0;
  return clamp(
    Math.floor(cols * WORKFLOW_SIDEBAR_SHARE),
    WORKFLOW_SIDEBAR_MIN_WIDTH,
    WORKFLOW_SIDEBAR_MAX_WIDTH,
  );
}

export function getSidebarTaskTitleWidth(input: {
  width: number;
  reservedTailCells: number;
}): number {
  return Math.max(
    SIDEBAR_TASK_TITLE_MIN,
    input.width - SIDEBAR_TASK_ROW_OVERHEAD - input.reservedTailCells,
  );
}

// Every row in a list that holds a tail-bearing task reserves the status column, filled or not, so
// all titles truncate in the same place instead of ragging against a right-aligned word. A list
// with nothing escalated, failed, or skipped reserves nothing and spends the cells on titles.
export interface SidebarStatusColumnOptions {
  hasStatusTail: boolean;
}

export function getSidebarStatusColumnCells({ hasStatusTail }: SidebarStatusColumnOptions): number {
  return hasStatusTail ? SIDEBAR_TASK_TAIL_CELLS : 0;
}

// The top border with the count, the footer divider, and the bottom border.
const SIDEBAR_LIST_CHROME_ROWS = 3;

// The rows the footer can hold above the bottom border once the list has given up all of its own.
export function getSidebarFooterBudget(input: { height: number }): number {
  return Math.max(0, input.height - SIDEBAR_LIST_CHROME_ROWS);
}

export function getSidebarTaskListRows(input: { height: number; footerRows: number }): number {
  return Math.max(0, getSidebarFooterBudget(input) - Math.max(0, input.footerRows));
}

export interface SidebarTaskWindow {
  start: number;
  end: number;
  hiddenAbove: number;
  hiddenBelow: number;
  showAbove: boolean;
  showBelow: boolean;
  combine: boolean;
}

// Windows the task list around the anchor (the running task) so it stays on screen no matter how
// long the plan is. Overflow markers claim a row each; the two passes settle which of them the
// window needs, because pass one cannot know whether the offsets it produces overflow both edges.
// A task row always outranks a marker row, so a budget too small for both collapses them into one
// `combine` row that still names both edges, and a budget too small even for that reports every
// marker as not shown rather than pushing the list past its rows.
export function getSidebarTaskWindow(input: {
  itemCount: number;
  anchorIndex: number;
  rows: number;
}): SidebarTaskWindow {
  const rows = Math.max(0, Math.floor(input.rows));
  const itemCount = Math.max(0, Math.floor(input.itemCount));
  if (rows === 0 || itemCount === 0) {
    return {
      start: 0,
      end: 0,
      hiddenAbove: 0,
      hiddenBelow: itemCount,
      showAbove: false,
      showBelow: false,
      combine: false,
    };
  }
  if (itemCount <= rows) {
    return {
      start: 0,
      end: itemCount,
      hiddenAbove: 0,
      hiddenBelow: 0,
      showAbove: false,
      showBelow: false,
      combine: false,
    };
  }

  const anchor = clamp(Math.floor(input.anchorIndex), 0, itemCount - 1);
  const markerBudget = rows - 1;
  let capacity = rows;
  let start = 0;
  for (let pass = 0; pass < 2; pass += 1) {
    const wanted = (start > 0 ? 1 : 0) + (start + capacity < itemCount ? 1 : 0);
    capacity = rows - Math.min(wanted, markerBudget);
    start = clamp(anchor - Math.floor((capacity - 1) / 2), 0, itemCount - capacity);
  }

  const end = start + capacity;
  const hiddenAbove = start;
  const hiddenBelow = itemCount - end;
  const spare = rows - capacity;
  const wantAbove = hiddenAbove > 0;
  const wantBelow = hiddenBelow > 0;
  // One spare row cannot host both edges separately. Showing only one of them would hide that the
  // list continues in the other direction, so the single row carries both counts instead.
  const combine = wantAbove && wantBelow && spare === 1;
  const showAbove = wantAbove && spare > 0 && !combine;
  const showBelow = wantBelow && spare > (showAbove ? 1 : 0) && !combine;
  return { start, end, hiddenAbove, hiddenBelow, showAbove, showBelow, combine };
}

// The cells in front of the content pane. A visible sidebar stands on the gutter line with its gap
// after it; without one the pane starts at column 0, because the transcript spends the gutter as
// its own lead ahead of every row. A hidden sidebar costs neither the gutter nor the gap.
function getWorkflowContentLeft(input: SidebarWidthInput): number {
  const sidebarWidth = getWorkflowSidebarWidth(input);
  return sidebarWidth > 0 ? WORKFLOW_GUTTER_X + sidebarWidth + WORKFLOW_SIDEBAR_GAP : 0;
}

// The pane stops one gutter short of the right edge, the gap the left edge keeps.
export function getWorkflowContentWidth(input: SidebarWidthInput): number {
  return Math.max(0, input.cols - getWorkflowContentLeft(input) - WORKFLOW_GUTTER_X);
}

// The review frame is a box, so its border stands on the transcript's mark column: one gutter in
// from the pane's own left edge.
export function getReviewColumnWidth(contentWidth: number): number {
  return Math.max(0, contentWidth - WORKFLOW_GUTTER_X);
}

export interface WorkflowContentRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

const REVIEW_HEADER_ROWS = 2;
const REVIEW_FOOTER_ROWS = 2;
// FramePanel's top and bottom border rows around the review document. Every
// consumer measuring the visible review height must subtract these, or keyboard
// and wheel maxOffset drift from the rendered bottom by exactly this amount.
export const REVIEW_FRAME_ROWS = 2;
// The frame's two border rows, its title and divider, and one row of the document. A region
// shorter than this seats no document row, so the frame would paint a box that names nothing and
// shows nothing: below it the review body yields the region instead of rendering.
export const REVIEW_MIN_ROWS = REVIEW_FRAME_ROWS + REVIEW_HEADER_ROWS + 1;

export function showsReviewDocument(
  inputMode: InputMode,
  reviewFilePath: string | null | undefined,
  contentHeight: number,
): boolean {
  return (
    inputMode === 'review' && (reviewFilePath ?? '') !== '' && contentHeight >= REVIEW_MIN_ROWS
  );
}

// The rows a plan card's frame and key legend must leave the document past REVIEW_MIN_ROWS: five
// more plan rows and the "N more" footer under them. Short of that the plan takes their rows.
export const REVIEW_DECORATION_ROWS = 5 + REVIEW_FOOTER_ROWS;

// The rows between the header rule and the feedback row. The panel, the transcript and the rule
// under the transcript share them, so the rule's row is spent with the transcript's.
function getWorkflowMiddleRows(
  rows: number,
  inputRows: number,
  feedbackRows: number,
  progressRows: number,
): number {
  return Math.max(
    0,
    rows -
      getChromeHeight(inputRows, feedbackRows, progressRows) +
      WORKFLOW_CHROME_ROWS.footerDivider,
  );
}

// The rows the plan card's panel may take and still leave its document REVIEW_MIN_ROWS and the rule
// under it. No build block paints while a gate is open, so the panel and the document share the
// whole middle.
export function getReviewPanelBudget(input: {
  rows: number;
  inputRows: number;
  feedbackRows: number;
}): number {
  return Math.max(
    0,
    getWorkflowMiddleRows(input.rows, input.inputRows, input.feedbackRows, 0) -
      WORKFLOW_CHROME_ROWS.footerDivider -
      REVIEW_MIN_ROWS,
  );
}

export function clampWorkflowPromptRows(input: {
  rows: number;
  inputRows: number;
  feedbackRows: number;
  promptRows: number;
  progressRows?: number;
}): number {
  const { rows, inputRows, feedbackRows, promptRows, progressRows = 0 } = input;
  return clamp(promptRows, 0, getWorkflowMiddleRows(rows, inputRows, feedbackRows, progressRows));
}

// The rows the transcript and the rule under it share once the panel takes `promptRows`.
export function getWorkflowTranscriptRoom(input: {
  rows: number;
  inputRows: number;
  feedbackRows: number;
  promptRows?: number;
  progressRows?: number;
}): number {
  const { rows, inputRows, feedbackRows, promptRows = 0, progressRows = 0 } = input;
  return (
    getWorkflowMiddleRows(rows, inputRows, feedbackRows, progressRows) -
    clampWorkflowPromptRows({ rows, inputRows, feedbackRows, promptRows, progressRows })
  );
}

// The rule under the transcript draws only over a transcript row, so the screen never stacks it
// on the header rule. A room of one row is the transcript's: the panel was given every row it
// asked for before the room was left.
export function getWorkflowTranscript(room: number): { height: number; footerRule: boolean } {
  const footerRule = room > WORKFLOW_CHROME_ROWS.footerDivider;
  return { height: footerRule ? room - WORKFLOW_CHROME_ROWS.footerDivider : room, footerRule };
}

export interface ReviewContentLayout {
  contentHeight: number;
  showFooter: boolean;
}

export function getReviewContentLayout(
  containerHeight: number,
  renderedLineCount: number,
): ReviewContentLayout {
  const availableRows = Math.max(0, containerHeight - REVIEW_HEADER_ROWS);
  // The footer counts the rows the document does not show, so it never takes the last of them:
  // a frame reporting "N more" above nothing states the document twice and shows it never.
  const showFooter = renderedLineCount > availableRows && availableRows > REVIEW_FOOTER_ROWS;
  return {
    contentHeight: Math.max(0, availableRows - (showFooter ? REVIEW_FOOTER_ROWS : 0)),
    showFooter,
  };
}
