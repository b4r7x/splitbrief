import { expect, it, onTestFinished, vi } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { flushEffects } from '#testing/helpers/ink.js';
import { mountFrame } from '#testing/helpers/workflow-frame-parity.js';
import { adjacentRuleRows, ruleRows } from '#testing/helpers/rule-rows.js';
import { findVisualScenario } from '#testing/visual/catalog.js';
import { viewport } from '#testing/visual/contracts/geometry.js';
import { scenarioId } from '#testing/visual/contracts/identifiers.js';
import { mountGalleryScenario } from '#testing/visual/gallery/mount.js';
import { feedbackStore } from '../../stores/ui/feedback.js';
import { readWorkflowFrame } from '../../features/workflow/layout/frame.js';

// A transcript of at most one row leaves no room for the rule under it.
function expectOneRuleOverShortTranscript(lines: readonly string[], cols: number) {
  const frame = lines.join('\n');
  expect(adjacentRuleRows(lines, cols), frame).toEqual([]);
  expect(ruleRows(lines, cols), frame).toHaveLength(1);
  expect(readWorkflowFrame()?.contentRect.height, frame).toBeLessThanOrEqual(1);
}

it('draws one rule above the editor notice and the Ready to apply panel at 60x18', async () => {
  const ui = await mountFrame('workflow-ready-to-apply', 60, 18);
  feedbackStore.setInfo('run.patch open in open. Quit the editor app to finish viewing.');
  await flushEffects();
  const lines = ui.lines();
  expect(lines.join('\n')).toContain('run.patch open in open.');
  expect(lines.join('\n')).toContain('Ready to apply');
  expectOneRuleOverShortTranscript(lines, 60);
});

it.each([
  { id: 'workflow-ready-to-apply', cols: 60, rows: 12 },
  { id: 'workflow-ready-planner-accept-short', cols: 80, rows: 10 },
  { id: 'workflow-stop-sheet-short', cols: 80, rows: 9 },
  { id: 'workflow-stop-sheet-short', cols: 80, rows: 15 },
  { id: 'workflow-recovery-cannot', cols: 60, rows: 18 },
])(
  'draws one rule over a transcript of at most one row: $id at $cols x $rows',
  async ({ id, cols, rows }) => {
    const ui = await mountFrame(id, cols, rows);
    expectOneRuleOverShortTranscript(ui.lines(), cols);
  },
);

it.each([
  { rows: 7, transcript: 0 },
  { rows: 8, transcript: 1 },
])('carries the closed run label to the header rule at 80x$rows', async ({ rows, transcript }) => {
  const closed = findVisualScenario(scenarioId('workflow-closed-complete'));
  const checkpoint = closed?.checkpoints[0];
  if (closed === undefined || checkpoint === undefined) throw new Error('Missing scenario');
  // The catalog does not render this scenario this short: its checkpoint marker is off screen.
  const size = viewport({ cols: 80, rows });
  const ui = await mountGalleryScenario({
    scenario: { ...closed, viewports: [...closed.viewports, size] },
    checkpoint,
    viewport: size,
  });
  onTestFinished(() => ui.unmount());
  await vi.waitFor(() => expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Run closed'));
  const lines = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
  const rules = ruleRows(lines, 80);
  expect(rules, lines.join('\n')).toHaveLength(1);
  expect(lines[rules[0] ?? -1], lines.join('\n')).toMatch(/lines above · Run closed · /);
  expect(readWorkflowFrame()?.contentRect.height).toBe(transcript);
});
