import { describe, expect, it } from 'vitest';
import { deriveModelCatalogCapability } from '../model-catalog/posture.js';
import {
  assemblePickerDescriptors,
  buildPickerOptions,
  type PickerOption,
} from '../model-catalog/options.js';
import { planModelRows } from '../model-catalog/row-plan.js';
import type { RightRow } from '../model-catalog/types.js';
import { planListRows } from '../../../components/list-row/plan.js';
import { getScrollViewportContentWidth } from '../../../components/scrollbar.js';
import { NON_READY_CLI_READINESS_STATES } from '../../../core/discovery/detection/tool.js';
import { SEAT_PICKER_ROLES } from '../../../core/runners/seat-roles.js';
import { getTerminalCellWidth } from '../../../utils/display-text/width.js';
import { formatPickerStatusLabel } from '../../../core/readiness/cli-remediation.js';
import { modelRowMarks, toolRowModel } from '../tool-row.js';
import { pickerLayout } from '../two-column-picker/layout.js';
import { rowPlansFor } from './row-plans.js';

function tool(id: string, displayName: string, status: PickerOption['status']): PickerOption {
  return {
    id,
    displayName,
    kind: 'cli',
    roles: ['planner', 'implementer'],
    modelPolicy: 'optional',
    modelCapability: deriveModelCatalogCapability('optional'),

    permissions: {
      directWrite: false,
      network: true,
      shell: false,
      automaticApproval: false,
      sandbox: 'none',
    },
    status,
    available: status.state === 'ready',
    version: '1.2.0',
  };
}

const unavailable = { state: 'unavailable', remediation: 'Install it.' } as const;
const items = [
  tool('command-code', 'Command Code CLI', unavailable),
  tool('kilo-code', 'Kilo Code CLI', unavailable),
  tool('codex', 'OpenAI Codex CLI', { state: 'ready', remediation: null }),
];
const rightRows: RightRow[] = [
  {
    kind: 'model',
    model: { id: 'openai/gpt-5.6', displayName: 'GPT-5.6' },
    provenance: 'Detected',
    section: '',
    expanded: false,
  },
  {
    kind: 'model',
    model: { id: 'openai/gpt-5.6-mini', displayName: 'GPT-5.6 Mini' },
    provenance: 'Known',
    section: '',
    expanded: false,
  },
];
const catalog = { items, rightRows, currentItem: items[2], currentModel: undefined };
const AUTH = { tool: undefined, providerAuth: undefined, catalog: undefined };
const marks = (row: Extract<RightRow, { kind: 'model' }>) => modelRowMarks(row, AUTH, undefined);

describe('rowPlansFor', () => {
  it.each(['ready', ...NON_READY_CLI_READINESS_STATES, 'checking', 'unchecked'] as const)(
    'keeps every tool name whole at candidate split widths 28 through 40 (%s)',
    (state) => {
      const descriptors = assemblePickerDescriptors();
      const snapshot = { cliTools: [], providers: [] };
      const tools = new Map(
        SEAT_PICKER_ROLES.flatMap((role) =>
          buildPickerOptions(role, descriptors, snapshot, undefined),
        ).map((item) => [item.id, item]),
      );
      const status: PickerOption['status'] =
        state === 'ready' ? { state, remediation: null } : { state, remediation: 'Check it.' };
      const viewports = new Map<number, Parameters<typeof pickerLayout>[0]>();
      for (let cols = 76; cols <= 110; cols++) {
        const viewport = { cols, rows: 24, title: 'PLAN', stepLabel: undefined, minRowWidth: 0 };
        const width = getScrollViewportContentWidth(pickerLayout(viewport).leftContentWidth);
        if (width >= 28 && width <= 40) viewports.set(width, viewport);
      }
      expect(viewports.size).toBe(13);

      for (const item of tools.values()) {
        const option = { ...item, status, available: state === 'ready', isCurrent: true };
        const plans = rowPlansFor(
          { items: [option], rightRows: [], currentItem: option, currentModel: undefined },
          AUTH,
        );
        for (const [splitWidth, viewport] of viewports) {
          const layout = pickerLayout({ ...viewport, minRowWidth: plans.toolRowWidth });
          const width = getScrollViewportContentWidth(layout.leftContentWidth);
          const row = toolRowModel({
            item: option,
            isCursor: true,
            isContext: false,
            showStatus: plans.statusesFitAt(width),
          });
          expect(
            planListRows([row], { width, end: false })[0]?.name,
            `${item.id}, split width ${splitWidth}`,
          ).toBe(row.name);
        }
      }
    },
  );

  it('plans the model rows once for each width the rows ask at', () => {
    const plans = rowPlansFor(catalog, AUTH);
    const at31 = plans.rowPlanAt(31);
    expect(at31).toEqual(planModelRows({ rows: rightRows, width: 31, providerId: 'codex', marks }));
    expect(plans.rowPlanAt(31)).toBe(at31);
    const at47 = plans.rowPlanAt(47);
    expect(at47).not.toBe(at31);
    expect(at47).toEqual(planModelRows({ rows: rightRows, width: 47, providerId: 'codex', marks }));
  });

  it('plans again on the next render, for the rows that render has', () => {
    const first = rowPlansFor(catalog, AUTH).rowPlanAt(31);
    const fewer = rowPlansFor({ ...catalog, rightRows: rightRows.slice(0, 1) }, AUTH).rowPlanAt(31);
    expect(fewer).not.toBe(first);
    expect(fewer.rows.size).toBe(1);
    expect(first.rows.size).toBe(2);
  });

  it('names the rows for the tool on the cursor', () => {
    const claude = tool('claude-code', 'Claude Code', { state: 'ready', remediation: null });
    const legacy: RightRow[] = [
      {
        kind: 'model',
        model: { id: 'default' },
        provenance: 'Known',
        section: '',
        expanded: false,
      },
    ];
    const plan = rowPlansFor(
      { items, rightRows: legacy, currentItem: claude, currentModel: undefined },
      AUTH,
    ).rowPlanAt(31);
    expect(plan).toEqual(
      planModelRows({ rows: legacy, width: 31, providerId: 'claude-code', marks }),
    );
    expect(plan).not.toEqual(
      planModelRows({ rows: legacy, width: 31, providerId: undefined, marks }),
    );
  });

  // 20 cells is the tool column's row at a 60x18 terminal, 32 at 80x24.
  it('fits the status words of every tool or of none, at each width it is asked', () => {
    const plans = rowPlansFor(catalog, AUTH);
    expect(plans.statusesFitAt(20)).toBe(false);
    expect(plans.statusesFitAt(32)).toBe(true);
    expect(plans.statusesFitAt(20)).toBe(false);
    expect(rowPlansFor({ ...catalog, items: items.slice(2) }, AUTH).statusesFitAt(20)).toBe(true);
  });

  it('fits a status beside the first word of its tool, not only beside its whole name', () => {
    const [longest] = items;
    if (longest === undefined) throw new Error('Expected a tool');
    const status = formatPickerStatusLabel(longest.status) ?? '';
    // One cell short of the whole name, its status and the four cells of row chrome.
    const width = getTerminalCellWidth(`${longest.displayName} ${status}`) + 4 - 1;
    expect(rowPlansFor(catalog, AUTH).statusesFitAt(width)).toBe(true);
  });
});
