import { expect, it } from 'vitest';
import { flushEffects } from '#testing/helpers/ink.js';
import { frameMouse, mountFrame, paintedRow } from '#testing/helpers/workflow-frame-parity.js';
import { workflowInputFrame } from '#testing/helpers/workflow-input-frame.js';
import {
  APPLY_RECHECK_NOTICE,
  applyRecheckHistory,
  FIRST_RAIL_BRIEF,
  unevenRailHistory,
} from '#testing/helpers/events/rail-stage-click.js';
import { terminalSizeStore } from '../../../stores/ui/terminal-size.js';
import { eventsStore } from '../../../stores/workflow/events/state.js';
import { handleWorkflowMousePress } from '../hooks/use-mouse-pointer.js';

it('review F2: the pointer fixture exposes only stages painted on the narrow ready rail', async () => {
  const ui = await mountFrame('workflow-ready-to-apply', 60, 18);
  const [rail] = ui.lines();
  expect(rail).toContain('Apply');
  expect(rail).not.toMatch(/(?:●|○) (?:Plan|Build|Review)/u);
  const stages = workflowInputFrame().draft.railZones.map((zone) => zone.stage);
  expect(stages).toEqual(['apply']);
});

it('clicks painted full, short, and single-stage labels to reach their transcript rows', async () => {
  const ui = await mountFrame('workflow-ready-to-apply', 120, 40);
  eventsStore.__testReset({
    events: [
      ...unevenRailHistory('review'),
      ...applyRecheckHistory().slice(-3),
      {
        type: 'planner_text',
        phase: 'complete',
        ts: 1_700_000_002_000,
        text: 'Apply output\n'.repeat(30).trimEnd(),
      },
    ],
  });
  await flushEffects();

  for (const { cols, label, target } of [
    { cols: 120, label: 'Build', target: FIRST_RAIL_BRIEF },
    { cols: 76, label: 'Rvw', target: 'Final review' },
    { cols: 60, label: 'Apply', target: APPLY_RECHECK_NOTICE },
  ]) {
    terminalSizeStore.__testReset({ cols, rows: 18 });
    await flushEffects();
    const [rail = ''] = ui.lines();
    const col = rail.indexOf(label) + 1;
    expect(col, rail).toBeGreaterThan(0);
    const action = handleWorkflowMousePress(frameMouse('press', col, 1));
    expect(action).toBeDefined();
    action?.();
    await flushEffects();
    const lines = ui.lines();
    expect(lines[paintedRow(lines, 'lines above')]).toContain(target);
  }

  expect(workflowInputFrame().draft.railZones.map(({ stage }) => stage)).toEqual(['apply']);
});
