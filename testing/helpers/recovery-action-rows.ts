import {
  type ListLine,
  type ListRowModel,
  planListRows,
} from '../../src/components/list-row/plan.js';
import { planSelectedAction } from '../../src/features/workflow/prompt-rows/recovery.js';

/** The lines of the selected recovery action when a panel with these body rows shows it alone. */
export function aloneActionLines(
  actions: readonly ListRowModel[],
  selected: number,
  width: number,
  bodyRows: number,
): ListLine[] {
  const picked = planListRows(actions, { width }).filter((line) => line.row === selected);
  return planSelectedAction(actions, selected, picked, width, bodyRows);
}
