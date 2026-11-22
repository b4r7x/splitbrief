import { expect, it } from 'vitest';
import { flushEffects } from '#testing/helpers/ink.js';
import { addEvent } from '../../../stores/workflow/actions/event.js';
import { readWorkflowFrame } from './frame.js';
import { mountFrame, paintedRow } from '#testing/helpers/workflow-frame-parity.js';

it.each([
  ['workflow-implementation', 160, 45],
  ['workflow-implementation-queued', 80, 24],
  ['workflow-draft-not-saved', 80, 24],
  ['workflow-review-task-cadence-settled', 60, 18],
  ['workflow-replayed-history', 80, 24],
] as const)('matches the painted transcript for %s at %ix%i', async (id, cols, rows) => {
  const ui = await mountFrame(id, cols, rows);
  addEvent({
    type: 'planner_text',
    phase: 'implementing',
    ts: 1_700_000_100_000,
    text: 'Frame parity row\n'.repeat(45).trimEnd(),
  });
  await flushEffects();

  const frame = readWorkflowFrame();
  if (frame?.viewport.kind !== 'conversation') throw new Error('Expected a committed transcript');
  const lines = ui.lines();
  const divider = paintedRow(lines, 'lines above');
  expect(frame.contentRect.top).toBe(divider + 1);
  expect(
    lines
      .slice(divider, divider + frame.viewport.viewportHeight)
      .filter((line) => line.includes('Frame parity row')).length,
  ).toBeGreaterThan(0);
  expect(frame.viewport.maxOffset).toBeGreaterThan(0);
});

it.each([
  ['workflow-implementation', 160, 45, ['Plan', 'Build', 'Review']],
  ['workflow-ready-to-apply', 60, 18, ['Apply']],
  ['workflow-ready-to-apply', 120, 40, ['Plan', 'Build', 'Review', 'Apply']],
] as const)('matches the painted rail for %s at %ix%i', async (id, cols, rows, labels) => {
  const ui = await mountFrame(id, cols, rows);
  const [rail = ''] = ui.lines();
  const frame = readWorkflowFrame();
  if (frame === null) throw new Error('Expected a committed rail');
  const { railZones: zones } = frame;
  expect(zones).toHaveLength(labels.length);
  for (const [index, label] of labels.entries()) {
    const zone = zones[index];
    expect(zone?.stage).toBe(label.toLowerCase());
    expect(zone?.top).toBe(1);
    expect(zone && rail.slice(zone.left - 1, zone.right)).toContain(label);
  }
});
