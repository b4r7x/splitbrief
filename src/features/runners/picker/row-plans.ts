import { planListRows } from '../../../components/list-row/plan.js';
import { type ModelRowPlan, planModelRows } from '../model-catalog/row-plan.js';
import type { RouteAuthContext } from '../right-column/policy.js';
import { modelRowMarks, toolRowModel } from '../tool-row.js';
import type { PickerCatalog } from './use-catalog.js';

/**
 * The width plans of the two columns, made again on each render. Every row of a column is drawn
 * at one width and each plan answers for the whole list, so a plan is made once, at the width the
 * first row asks for. The tool column plans its status words over every tool, not the filtered few.
 * The model rows are planned with the chevrons and the check they draw, read against `auth`.
 */
export function rowPlansFor(
  catalog: Pick<PickerCatalog, 'items' | 'rightRows' | 'currentItem' | 'currentModel'>,
  auth: RouteAuthContext,
) {
  // Versions can yield to the name. A split must have room for the name and readiness status.
  const toolRows = catalog.items.map((item) =>
    toolRowModel({
      item: { ...item, version: undefined },
      isCursor: false,
      isContext: false,
      showStatus: true,
    }),
  );
  const fullRows = planListRows(toolRows, {
    width: Number.POSITIVE_INFINITY,
    end: false,
  });
  const statusRows = toolRows.filter((row) => row.metadata !== undefined);
  let rowPlan: ModelRowPlan | undefined;
  let statusPlan: { width: number; fits: boolean } | undefined;
  return {
    toolRowWidth: Math.max(0, ...fullRows.map((line) => line.cells)),
    rowPlanAt: (width: number): ModelRowPlan => {
      if (rowPlan?.width !== width)
        rowPlan = planModelRows({
          rows: catalog.rightRows,
          width,
          providerId: catalog.currentItem?.id,
          marks: (row) => modelRowMarks(row, auth, catalog.currentModel),
        });
      return rowPlan;
    },
    statusesFitAt: (width: number): boolean => {
      if (statusPlan?.width !== width) {
        // Show statuses only when each one fits beside a name.
        const fits = planListRows(statusRows, { width, end: false }).every(
          (line) =>
            line.name !== '' && line.trailingParts?.[0]?.text === statusRows[line.row]?.metadata,
        );
        statusPlan = { width, fits };
      }
      return statusPlan.fits;
    },
  };
}
