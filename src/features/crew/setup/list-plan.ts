import { planPresetRows } from '../preset-row.js';
import { getScrollViewportContentWidth } from '../../../components/scrollbar.js';
import type { CrewLabVerdict } from '../../../core/crew/labs.js';
import type { CrewPreset } from '../../../core/crew/presets.js';
import type { CrewRow } from '../../../core/crew/rows.js';
import { assertNever } from '../../../utils/type-guards.js';
import { type SeatBlockLayout, planSeatBlock } from '../format.js';

export const PRESET_SECTION = 'Ready-made crews';
const CREW_SECTION = 'Crew';
export const CONTINUE_SECTION = '';

export type SetupItem =
  | Readonly<{ kind: 'preset'; preset: CrewPreset; key: string }>
  | Readonly<{ kind: 'crew'; row: CrewRow; key: string }>
  | Readonly<{ kind: 'continue'; key: string }>;

/**
 * The panel yields in one order until it fits: the cross-lab verdict first (inside
 * `planSeatBlock`), then the section headers, then the blank rows between blocks and under the
 * sign-in step, then ready-made crew descriptions. The list scrolls when the items exceed the budget;
 * `fits` says it does not, so a standing note above it can keep its rows.
 */
const LADDER = [
  { headers: true, gaps: true },
  { headers: false, gaps: true },
  { headers: false, gaps: false },
  { headers: false, gaps: false, compact: true },
] as const;

type SetupListPlan = Readonly<{
  layout: SeatBlockLayout;
  showHeaders: boolean;
  showGaps: boolean;
}>;

type SetupListInput = Readonly<{
  crewRows: readonly CrewRow[];
  verdict: CrewLabVerdict | undefined;
  presets: readonly CrewPreset[];
  focusedPresetId: string | undefined;
  signIn: boolean;
  innerWidth: number;
  budget: number;
}>;

function planStage(
  input: SetupListInput,
  stage: (typeof LADDER)[number],
  presets: ReturnType<typeof planPresetRows>,
): Readonly<{ plan: SetupListPlan; rows: number }> {
  const presetRows = presets.lines.length + presets.spareRows;
  const blocks = presetRows > 0 ? 2 : 1;
  const gaps = blocks + (input.signIn ? 1 : 0);
  const around = presetRows + (stage.headers ? blocks : 0) + (stage.gaps ? gaps : 0) + 1;
  const layout = planSeatBlock({
    rows: input.crewRows,
    verdict: input.verdict,
    innerWidth: input.innerWidth,
    rowBudget: input.budget - around,
  });
  return {
    plan: {
      layout,
      showHeaders: stage.headers,
      showGaps: stage.gaps,
    },
    rows: layout.rows + around,
  };
}

export function planSetupList(input: SetupListInput) {
  const focusedId = input.focusedPresetId;
  let presetPlan = planPresetRows(input.presets, input.innerWidth, { focusedId });
  let staged = planStage(input, LADDER[0], presetPlan);
  for (const stage of LADDER.slice(1)) {
    if (staged.rows <= input.budget) return { ...staged.plan, presetPlan, fits: true };
    if ('compact' in stage) {
      presetPlan = planPresetRows(input.presets, input.innerWidth, { focusedId, compact: true });
    }
    staged = planStage(input, stage, presetPlan);
  }
  const fits = staged.rows <= input.budget;
  if (!fits) {
    // A full list already sets the panel height. Use its last row for a focused reason only.
    if (staged.rows - presetPlan.spareRows > input.budget) {
      presetPlan = planPresetRows(
        input.presets,
        getScrollViewportContentWidth(input.innerWidth, 'padding'),
        { focusedId, compact: true },
      );
    }
    presetPlan = { ...presetPlan, spareRows: 0 };
  }
  return { ...staged.plan, presetPlan, fits };
}

export function sectionOf(item: SetupItem): string {
  switch (item.kind) {
    case 'preset':
      return PRESET_SECTION;
    case 'crew':
      return CREW_SECTION;
    case 'continue':
      return CONTINUE_SECTION;
    default:
      return assertNever(item);
  }
}

export function crewKeysHint(item: SetupItem | undefined): string {
  if (item === undefined) return '⏎ change seat';
  switch (item.kind) {
    case 'preset':
      return item.preset.notReady.length > 0 ? 'change the seats listed above' : '⏎ use this crew';
    case 'crew':
      return '⏎ change seat';
    case 'continue':
      return '⏎ continue';
    default:
      return assertNever(item);
  }
}
