import { describe, expect, it } from 'vitest';
import { taskId } from '../../../core/schemas/task.js';
import { groupEventsIntoSections } from '../../../core/sections/group.js';
import type { RailStage } from '../../../core/phases/rail.js';
import type { EngineEvent, EngineEventOf } from '../../../engine/events/types.js';
import { streamingOutputStore } from '../../../stores/workflow/streaming-output.js';
import { makePlannerText } from '#testing/helpers/events/planner.js';
import { makeRunnerCallActivity } from '#testing/helpers/events/runner-call.js';
import {
  APPLY_RECHECK_NOTICE,
  applyRecheckHistory,
  unevenRailHistory,
} from '#testing/helpers/events/rail-stage-click.js';
import { buildConversationRowsProjection } from './build.js';
import { computeConversationRowsWindowFromProjection } from './scroll.js';
import { activityBatchKey } from './activity/batch-key.js';
import { rowText } from '#testing/helpers/event-rows.js';

const applyConfirmation: EngineEventOf<'warning'> = {
  type: 'warning',
  phase: 'complete',
  ts: 1_700_000_002_000,
  message: 'No review checked them; Apply needs one confirmation (/run accept confirm).',
  category: 'recovery',
  code: 'apply_override_unconfirmed',
};

function project(events: EngineEvent[], cols: number, expandedActivityBatches = new Set<string>()) {
  return buildConversationRowsProjection({
    sections: groupEventsIntoSections(events),
    expandedDiffs: new Set(),
    expandedActivityBatches,
    streaming: streamingOutputStore.get(),
    cols,
    viewportHeight: 10,
  });
}

function windowAt(projection: ReturnType<typeof project>, rawScrollOffset = 0) {
  return computeConversationRowsWindowFromProjection({
    projection,
    viewportHeight: 10,
    rawScrollOffset,
    renderableCountAtScroll: projection.renderableCount,
    heightAtScroll: projection.totalRows,
  });
}

function stageWindow(projection: ReturnType<typeof project>, stage: RailStage) {
  const offset = windowAt(projection).stageOffsets?.[stage];
  expect(offset).toBeDefined();
  return windowAt(projection, offset);
}

describe('transcript stage anchors', () => {
  it('anchors Apply at the recheck notice as it arrives during Apply', () => {
    const live = applyRecheckHistory().slice(0, -1);
    const apply = stageWindow(project(live, 120), 'apply');

    expect(apply.rows.map(rowText).join(' ')).toContain(APPLY_RECHECK_NOTICE);
  });

  it('anchors Apply at the confirmation before Apply starts', () => {
    const events = [...unevenRailHistory('review-none'), applyConfirmation];
    const apply = stageWindow(project(events, 120), 'apply');

    expect(apply.rows.map(rowText).join(' ')).toContain('Apply needs one confirmation');
  });

  it('anchors Apply at its notice and Review at the genuine seat review that follows', () => {
    const ts = 1_700_000_002_000;
    const events: EngineEvent[] = [
      ...unevenRailHistory('review'),
      ...applyRecheckHistory().slice(-3),
      { type: 'workflow_resumed', ts, phase: 'final-review', inProcess: true },
      { type: 'review_started', ts: ts + 1, phase: 'final-review', scope: 'final', tool: 'codex' },
      makePlannerText({
        ts: ts + 2,
        phase: 'final-review',
        text: Array.from({ length: 16 }, (_, index) => `Seat review line ${index + 1}`).join('\n'),
      }),
    ];
    const projection = project(events, 120);
    const review = stageWindow(projection, 'review');
    const apply = stageWindow(projection, 'apply');

    expect(review.rows.map(rowText).join(' ')).toContain('First review found');
    expect(apply.rows[0] && rowText(apply.rows[0])).toContain(APPLY_RECHECK_NOTICE);
  });

  it('leaves a rowless Apply without an anchor until a visible Apply event arrives', () => {
    const ts = 1_700_000_001_000;
    const events: EngineEvent[] = [
      ...unevenRailHistory('review-none'),
      { type: 'apply_started', ts },
      { type: 'apply_finished', ts: ts + 1 },
    ];
    expect(windowAt(project(events, 120)).stageOffsets.apply).toBeUndefined();

    const apply = stageWindow(project([...events, applyConfirmation], 120), 'apply');
    expect(apply.rows.map(rowText).join(' ')).toContain('Apply needs one confirmation');
  });

  it('uses the first rendered Build event in a section with mixed phases and a rowless Build event', () => {
    const events: EngineEvent[] = [
      makePlannerText({
        phase: 'planning',
        text: 'A concrete note about the plan. '.repeat(85),
        ts: 1,
      }),
      { type: 'task_validating', phase: 'validating-task', taskId: taskId('T001'), ts: 2 },
      makePlannerText({ phase: 'implementing', text: 'First visible Build note', ts: 3 }),
      makePlannerText({
        phase: 'implementing',
        text: 'More implementation details. '.repeat(85),
        ts: 4,
      }),
    ];

    const wide = stageWindow(project(events, 100), 'build');
    const narrow = stageWindow(project(events, 36), 'build');

    expect(wide.rows.map(rowText)[0]).toBe('First visible Build note');
    expect(narrow.rows.map(rowText)[0]).toBe('First visible Build note');
    expect(narrow.windowStart).toBeGreaterThan(wide.windowStart);
  });

  it('includes the height of an expanded activity fold before the first Review section', () => {
    const events = unevenRailHistory('review');
    const callId = 'build-call';
    const activityIndex = 4;
    const activity = Array.from({ length: 8 }, (_, index) =>
      makeRunnerCallActivity('planner-read', {
        callId,
        role: 'implementer',
        phase: 'implementing',
        ts: 1_700_000_000_350 + index,
        sequence: index + 1,
        activityId: `activity-${index + 1}`,
        label: `Read implementation file ${index + 1}`,
        target: `src/implementation-${index + 1}.ts`,
      }),
    );
    events.splice(activityIndex, 0, ...activity);
    const key = activityBatchKey(activityIndex, callId);

    const collapsed = stageWindow(project(events, 100), 'review');
    const expanded = stageWindow(project(events, 100, new Set([key])), 'review');

    expect(collapsed.rows[0]?.kind).toBe('section');
    expect(expanded.rows[0]?.key).toBe(collapsed.rows[0]?.key);
    expect(expanded.rows.map(rowText).join(' ')).toContain('First review found');
    expect(expanded.windowStart).toBeGreaterThan(collapsed.windowStart);
  });

  it('clamps the first Plan row to the top and a short trailing Review to the bottom', () => {
    const events = unevenRailHistory('review-none');
    const projection = project(events, 100);

    const plan = stageWindow(projection, 'plan');
    expect(plan.windowStart).toBe(0);
    expect(plan.scrollOffset).toBe(plan.maxOffset);
    const review = stageWindow(projection, 'review');
    expect(review.scrollOffset).toBe(0);
    expect(review.rows.map(rowText).join(' ')).toContain('no seat reviewed');
    expect(windowAt(projection).stageOffsets.apply).toBeUndefined();
  });

  it('uses a settled Review result if its attempt had no visible body', () => {
    const events: EngineEvent[] = [
      { type: 'review_started', phase: 'final-review', ts: 1, scope: 'final', tool: 'codex' },
      {
        type: 'review_completed',
        phase: 'final-review',
        ts: 2,
        scope: 'final',
        tool: 'codex',
        verdict: 'pass',
        duration: 1,
      },
      makePlannerText({ phase: 'complete', ts: 3, text: 'After the verdict '.repeat(150) }),
    ];
    const review = stageWindow(project(events, 80), 'review');

    expect(review.rows[0]?.kind).toBe('summary');
  });
});
