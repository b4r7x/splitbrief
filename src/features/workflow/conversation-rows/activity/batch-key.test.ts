import { describe, expect, it } from 'vitest';
import { groupEventsIntoSections } from '../../../../core/sections/group.js';
import type { EngineEvent } from '../../../../engine/events/types.js';
import {
  appendTranscriptEvent,
  foldEventLog,
  MAX_EVENTS,
} from '../../../../stores/workflow/events/merge.js';
import type { EventsState } from '../../../../stores/workflow/events/state.js';
import { makeRunnerActivity } from '#testing/helpers/events/workflow-activity.js';
import { buildConversationRowActions } from '../row-actions/build.js';
import { activityBatchKey } from './batch-key.js';

describe('activityBatchKey', () => {
  it('uses the first occurrence and call id as the activity batch identity', () => {
    expect(activityBatchKey(7, 'call-1')).toBe('activity-batch:7:call-1');
  });
});

it('distinguishes separated batches and resumed calls with identical timestamps and sequences', () => {
  const first: EngineEvent = {
    type: 'debug',
    ts: 1,
    phase: 'implementing',
    message: 'evict first',
  };
  const padding: EngineEvent = { ...first, message: 'padding' };
  const history: EngineEvent[] = [
    first,
    ...batch(),
    { type: 'user_message', ts: 1, phase: 'implementing', text: 'Keep going' },
    ...batch(),
    { type: 'workflow_resumed', ts: 1, phase: 'implementing' },
    ...batch(),
  ];
  history.push(...Array<EngineEvent>(MAX_EVENTS - history.length).fill(padding));
  const keys = (events: EngineEvent[]) => {
    const actions = buildConversationRowActions({
      sections: groupEventsIntoSections(events),
      cols: 100,
      viewportHeight: 30,
      streaming: { taskId: null, active: false, lines: [] },
      expandedActivityBatches: new Set(),
      expandedDiffs: new Set(),
    });
    return [...actions.values()].map(({ key }) => key);
  };
  const live = history.reduce<EventsState>(appendTranscriptEvent, {
    events: [],
    openCalls: new Map(),
  });
  const initial = keys(live.events);
  expect(initial).toHaveLength(3);
  expect(new Set(initial).size).toBe(3);
  expect(keys(foldEventLog(history).events)).toEqual(initial);

  for (const { events } of [
    appendTranscriptEvent(live, padding),
    foldEventLog([...history, padding]),
  ]) {
    expect(events).toHaveLength(MAX_EVENTS);
    expect(events).not.toContain(first);
    expect(keys(events)).toEqual(initial);
  }
});

function batch() {
  return Array.from({ length: 4 }, (_, i) =>
    makeRunnerActivity({
      ts: 1,
      sequence: i,
      activityId: `call-1:tool:${i}`,
      label: `running check ${i}`,
      target: `check ${i}`,
    }),
  );
}
