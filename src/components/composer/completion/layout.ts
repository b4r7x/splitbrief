import { availableRows } from '../../pickers/scroll-offset.js';

const SUGGESTION_PANEL_CHROME_ROWS = 4;
const SUGGESTION_PANEL_SAFETY_MARGIN = 8;
const SUGGESTION_PANEL_HARD_CAP = 8;
const SUGGESTION_PANEL_FLOOR = 3;

export function computeCompletionCap(terminalRows: number, inputVisibleRows: number): number {
  return Math.min(
    SUGGESTION_PANEL_HARD_CAP,
    availableRows({
      rows: terminalRows,
      chromeRows: inputVisibleRows + SUGGESTION_PANEL_CHROME_ROWS + SUGGESTION_PANEL_SAFETY_MARGIN,
      floor: SUGGESTION_PANEL_FLOOR,
    }),
  );
}
