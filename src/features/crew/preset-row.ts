import { listRowLead } from '../../components/list-row/lead.js';
import { planListRows, type ListRowModel } from '../../components/list-row/plan.js';
import type { CrewPreset } from '../../core/crew/presets.js';
import { formatPickerStatusLabel } from '../../core/readiness/cli-remediation.js';
import { CLI_TOOL_CATALOG } from '../../core/runners/cli-tool/catalog.js';
import { SOFT_SEP } from '../../core/separators.js';
import { getTerminalCellWidth } from '../../utils/display-text/width.js';

const UNAVAILABLE = 'Unavailable';

type ReasonGroup = Readonly<{
  state: CrewPreset['notReady'][number]['state'];
  names: readonly string[];
}>;

/**
 * The tools of each state, then the state; an unavailable state reads `needs <tools>`. Past the
 * first `shown` tools in reading order, each state counts the tools it leaves out as `+N more`.
 */
function reasonText(groups: readonly ReasonGroup[], shown = Number.POSITIVE_INFINITY): string {
  let left = shown;
  return groups
    .map(({ state, names }) => {
      const listed = names.slice(0, Math.max(0, left));
      left -= names.length;
      const more = names.length - listed.length;
      const list = [...listed, ...(more > 0 ? [`+${more} more`] : [])].join(', ');
      return state === 'unavailable'
        ? `needs ${list}`
        : list + SOFT_SEP + formatPickerStatusLabel({ state });
    })
    .join(SOFT_SEP);
}

/**
 * One row: the whole reason, else the most tools that fit (at least one), else the most states
 * that fit with the rest counted as `+N more`, else that count alone. A state word is never cut.
 */
function fitReason(groups: readonly ReasonGroup[], room: number): string {
  const total = groups.reduce((sum, { names }) => sum + names.length, 0);
  for (let shown = total; shown > 0; shown--) {
    const text = reasonText(groups, shown);
    if (getTerminalCellWidth(text) <= room) return text;
  }
  const states = groups.map(({ state }) => formatPickerStatusLabel({ state }));
  const statesText = (shown: number) =>
    [
      ...states.slice(0, shown),
      ...(shown < states.length ? [`+${states.length - shown} more`] : []),
    ].join(SOFT_SEP);
  for (let shown = states.length; shown > 0; shown--) {
    const text = statesText(shown);
    if (getTerminalCellWidth(text) <= room) return text;
  }
  return statesText(0);
}

export function planPresetRows(
  presets: readonly CrewPreset[],
  width: number,
  options: { focusedId: string | undefined; compact?: boolean },
) {
  const reasons = presets.map(({ notReady }) => {
    const groups = [...Map.groupBy(notReady, ({ state }) => state)].map(
      ([state, blocked]): ReasonGroup => ({
        state,
        names: blocked.map(({ tool }) => CLI_TOOL_CATALOG[tool].displayName),
      }),
    );
    return groups.length === 0 ? undefined : groups;
  });
  const plan = (inline: boolean) =>
    planListRows(
      presets.map((preset, index): ListRowModel => {
        const reason = reasons[index];
        return {
          name: preset.label,
          keepWhole: 'label',
          nameParts: [{ text: preset.label, tone: reason === undefined ? 'text' : 'textDim' }],
          description:
            reason === undefined
              ? options.compact
                ? undefined
                : preset.description
              : inline
                ? UNAVAILABLE + SOFT_SEP + reasonText(reason)
                : UNAVAILABLE,
        };
      }),
      { width, nameColumnLimit: width },
    );

  const inline = plan(true);
  if (!inline.some((line) => line.part > 0 && reasons[line.row] !== undefined)) {
    return { lines: inline, spareRows: 0 };
  }

  const lines = plan(false);
  const focused = presets.findIndex((preset) => preset.id === options.focusedId);
  const reason = reasons[focused];
  if (reason === undefined) return { lines, spareRows: 1 };

  const text = fitReason(reason, width - getTerminalCellWidth(listRowLead('default')));
  const detail = planListRows([{ name: text, nameParts: [{ text, tone: 'textDim' }] }], {
    width,
  });
  return {
    lines: lines.flatMap((line, index) =>
      line.row === focused && lines[index + 1]?.row !== focused
        ? [line, ...detail.map((row) => ({ ...row, row: focused, part: line.part + 1 }))]
        : [line],
    ),
    spareRows: 0,
  };
}
