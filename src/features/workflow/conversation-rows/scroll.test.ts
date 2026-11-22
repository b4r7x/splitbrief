import { describe, expect, it, vi } from 'vitest';
import { makeImplementerGenerate } from '#testing/helpers/events/implementer.js';
import { groupEventsIntoSections } from '../../../core/sections/group.js';
import { taskId } from '../../../core/schemas/task.js';
import type { EngineEvent } from '../../../engine/events/types.js';
import { getConversationRowsProjection } from './cache/projection.js';
import {
  buildConversationRowActions,
  findLatestConversationRowAction,
} from './row-actions/build.js';
import { rowText } from '#testing/helpers/event-rows.js';
import type { ConversationRowsProjection } from './types.js';
import {
  computeConversationRowScroll,
  computeConversationRowsWindowFromProjection,
} from './scroll.js';

const diagnostic = 'Provider quota exhausted';
const recoveryIssue = { issueId: 'quota', reason: 'runner-usage-limit' } as const;
const recoveryEvents: EngineEvent[] = [
  makeImplementerGenerate({ status: 'failed', ts: 42, model: 'old', error: diagnostic }),
  {
    ...recoveryIssue,
    type: 'recovery_prompted',
    ts: 43,
    phase: 'implementing',
    taskId: taskId('T001'),
    headline: 'Switch to a fallback seat',
    files: [],
    affectedTaskIds: [taskId('T001')],
    availableActions: ['switch-seat'],
    recommendedAction: 'switch-seat',
    resumeCommand: 'splitbrief continue',
  },
  {
    ...recoveryIssue,
    type: 'recovery_action_selected',
    ts: 44,
    phase: 'implementing',
    action: 'switch-seat',
    seat: 'build',
  },
  {
    type: 'seat_switched',
    ts: 45,
    phase: 'implementing',
    seat: 'build',
    from: { tool: 'opencode', model: 'old' },
    to: { tool: 'opencode', model: 'new' },
    cause: 'runner-usage-limit',
    auto: true,
    configRevision: 'quota',
  },
  {
    ...recoveryIssue,
    type: 'recovery_resolved',
    ts: 46,
    phase: 'implementing',
    action: 'switch-seat',
    seat: 'build',
    outcome: 'retry-current-task',
  },
];

function scrollInputs(events: EngineEvent[]) {
  return {
    runRef: { projectDir: '/projects/one', sessionId: 'run-a' },
    sections: groupEventsIntoSections(events),
    expandedDiffs: new Set<string>(),
    expandedActivityBatches: new Set<string>(),
    cols: 88,
    viewportHeight: 30,
    streaming: { active: false, taskId: null, lines: [] },
    rawScrollOffset: 0,
    renderableCountAtScroll: 0,
    heightAtScroll: 0,
  };
}

function renderedText(input: ReturnType<typeof scrollInputs>) {
  return computeConversationRowScroll(input).rows.map(rowText).join('\n');
}

it.each([
  {
    label: 'diff',
    events: [makeImplementerGenerate({ ts: 42, diff: '+ Added greeting' })],
    detail: 'Added greeting',
  },
  { label: 'recovery', events: recoveryEvents, detail: diagnostic },
])('render and click share a run-scoped diff key ($label)', ({ events, detail }) => {
  const a = scrollInputs(events);
  const rows = computeConversationRowScroll(a).rows;
  const actions = buildConversationRowActions(a);
  const click = rows
    .map((row) => actions.get(row.key))
    .find((action) => action?.type === 'toggle-diff');
  if (click === undefined) throw new Error('Expected a clickable details row');
  expect(getConversationRowsProjection(a).latestDiffKey).toBe(click.key);
  expect(renderedText(a)).not.toContain(detail);

  const open = { ...a, expandedDiffs: new Set([click.key]) };
  expect(renderedText(open)).toContain(detail);
  for (const runRef of [
    { ...a.runRef, sessionId: 'run-b' },
    { ...a.runRef, projectDir: '/projects/two' },
  ]) {
    const b = { ...open, runRef };
    const other = findLatestConversationRowAction(buildConversationRowActions(b), 'toggle-diff');
    expect.soft(other?.key).not.toBe(click.key);
    expect.soft(getConversationRowsProjection(b).latestDiffKey).toBe(other?.key);
    expect.soft(renderedText(b)).not.toContain(detail);
  }
});

it('expands only the clicked diff when two diffs share a timestamp', () => {
  const inputs = scrollInputs([
    makeImplementerGenerate({ ts: 42, diff: '+ First details' }),
    makeImplementerGenerate({ ts: 42, diff: '+ Second details' }),
  ]);
  const latest = findLatestConversationRowAction(
    buildConversationRowActions(inputs),
    'toggle-diff',
  );
  if (latest === null) throw new Error('Expected a clickable details row');

  const text = renderedText({ ...inputs, expandedDiffs: new Set([latest.key]) });

  expect(text).toContain('Second details');
  expect(text).not.toContain('First details');
});

describe('computeConversationRowsWindowFromProjection', () => {
  it('finds the active row from block metadata without materializing off-screen blocks', () => {
    const createActiveRows = vi.fn(() => []);
    const createTailRows = vi.fn(() => []);
    const projection: ConversationRowsProjection = {
      activeTaskHeaderKey: 'brief-header',
      latestDiffKey: null,
      renderableCount: 2,
      totalRows: 50_001,
      stageAnchors: {},
      blocks: [
        {
          key: 'activity',
          rowCount: 1,
          renderableUnits: 1,
          activeRowKey: 'activity-header',
          createRows: createActiveRows,
        },
        {
          key: 'large-tail',
          rowCount: 50_000,
          renderableUnits: 1,
          createRows: createTailRows,
        },
      ],
    };

    const result = computeConversationRowsWindowFromProjection({
      projection,
      viewportHeight: 10,
      rawScrollOffset: 0,
      renderableCountAtScroll: 0,
      heightAtScroll: 0,
    });

    expect(result.activeRowKey).toBe('activity-header');
    expect(result.activeTaskHeaderKey).toBe('brief-header');
    expect(createActiveRows).not.toHaveBeenCalled();
    expect(createTailRows).toHaveBeenCalledTimes(1);
    expect(createTailRows).toHaveBeenCalledWith(49_990, 50_000);
  });
});
