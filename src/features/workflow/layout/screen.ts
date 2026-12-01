import type { Phase } from '../../../core/schemas/enums.js';
import { getChromeHeight, getProgressRows, WORKFLOW_CHROME_ROWS } from './chrome-rows.js';
import {
  clampWorkflowPromptRows,
  getWorkflowContentWidth,
  getWorkflowSidebarWidth,
  getWorkflowTranscriptRoom,
} from './rect.js';

export function workflowScreenLayout(input: {
  cols: number;
  rows: number;
  inputRows: number;
  /** The rows the feedback row takes: one, or the rows its message needs (`getFeedbackRows`). */
  feedbackRows: number;
  sidebarVisible: boolean;
  /** The rows the panel above the composer asks for: a menu, a gate, the plan card, a question. */
  requestedPromptRows: number;
  panelBelow?: boolean;
  phase: Phase;
  cancelled: boolean;
  halted: boolean;
  atRest: boolean;
  parked: boolean;
}) {
  const { cols, rows, inputRows, feedbackRows, sidebarVisible, requestedPromptRows } = input;
  const progressRows = getProgressRows({
    phase: input.phase,
    cols,
    cancelled: input.cancelled,
    halted: input.halted,
    promptRows: requestedPromptRows,
    atRest: input.atRest,
    parked: input.parked,
  });
  const promptRows = clampWorkflowPromptRows({
    rows,
    inputRows,
    feedbackRows,
    progressRows,
    promptRows: requestedPromptRows,
  });
  // An open panel keeps a row while the chrome fits; the header gives its row up first. The rule
  // under the transcript is not chrome: it goes with the transcript's last row.
  const promptBoxRows =
    input.panelBelow ||
    rows <
      getChromeHeight(inputRows, feedbackRows, progressRows) - WORKFLOW_CHROME_ROWS.footerDivider
      ? promptRows
      : Math.max(Math.min(1, requestedPromptRows), promptRows);
  return {
    sidebarWidth: getWorkflowSidebarWidth({ cols, sidebarVisible }),
    progressRows,
    promptBoxRows,
    transcriptRoom: getWorkflowTranscriptRoom({
      rows,
      inputRows,
      feedbackRows,
      progressRows,
      promptRows: promptBoxRows,
    }),
    contentWidth: getWorkflowContentWidth({ cols, sidebarVisible }),
  };
}
