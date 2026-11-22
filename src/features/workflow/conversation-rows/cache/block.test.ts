import { beforeEach, describe, expect, it } from 'vitest';
import { taskId } from '../../../../core/schemas/task.js';
import type { EngineEvent, EngineEventOf } from '../../../../engine/events/types.js';
import { groupEventsIntoSections } from '../../../../core/sections/group.js';
import {
  appendTranscriptEvent,
  foldEventLog,
  MAX_EVENTS,
} from '../../../../stores/workflow/events/merge.js';
import { buildConversationRows } from '#testing/helpers/event-rows.js';
import { rowText } from '../row-format/rows.js';
import {
  type EventBlockCacheKey,
  getCachedActivityBatchBlock,
  getCachedEventRowBlock,
  rememberActivityBatchBlock,
  rememberEventRowBlock,
  resetEventBlockCache,
} from './block.js';
import type { ConversationRowBlock } from '../types.js';

function plannerText(index: number): EngineEventOf<'planner_text'> {
  return { type: 'planner_text', ts: index, phase: 'planning', text: `event ${index}` };
}

function taskStarted(): EngineEventOf<'task_started'> {
  return {
    type: 'task_started',
    ts: 0,
    phase: 'implementing',
    taskId: taskId('T001'),
    title: 'Route narrow task',
    index: 0,
    total: 1,
    file: 'src/app.ts',
    action: 'modify',
  };
}

function implementerGenerateRunning(): EngineEventOf<'implementer_generate_running'> {
  return {
    type: 'implementer_generate_running',
    ts: 0,
    phase: 'implementing',
    taskId: taskId('T001'),
    file: 'src/app.ts',
  };
}

function activityEvent(sequence: number): EngineEventOf<'runner_call_activity'> {
  return {
    type: 'runner_call_activity',
    ts: 1_000 + sequence,
    phase: 'implementing',
    taskId: taskId('T001'),
    callId: 'call-1',
    role: 'implementer',
    backendKind: 'cli',
    runnerName: 'codex',
    model: 'xhigh',
    attempt: 0,
    sequence,
    activityId: `activity-${sequence}`,
    stage: 'completed',
    kind: 'command',
    label: 'ran command',
    target: 'npm test',
    redacted: false,
  };
}

function rowBlock(key: string): ConversationRowBlock {
  return { key, rowCount: 1, renderableUnits: 1, createRows: () => [] };
}

function eventKey(overrides?: Partial<EventBlockCacheKey>): EventBlockCacheKey {
  return {
    width: 80,
    viewportRows: 20,
    expanded: false,
    keyPrefix: '0',
    dedupTitle: undefined,
    settled: false,
    ...overrides,
  };
}

function batchKey(
  overrides?: Partial<{
    batchKey: string;
    events: readonly EngineEvent[];
    width: number;
    expanded: boolean;
    settled: boolean;
  }>,
): {
  batchKey: string;
  events: readonly EngineEvent[];
  width: number;
  expanded: boolean;
  settled: boolean;
} {
  return {
    batchKey: 'activity-0-call-1',
    events: [],
    width: 80,
    expanded: false,
    settled: false,
    ...overrides,
  };
}

function renderActivity(events: EngineEvent[]) {
  return buildConversationRows({
    sections: groupEventsIntoSections(events),
    cols: 80,
    viewportHeight: 20,
    streaming: { taskId: null, active: false, lines: [] },
    expandedDiffs: new Set(),
    expandedActivityBatches: new Set(),
  }).rows.map(rowText);
}

describe('event row block cache', () => {
  beforeEach(() => {
    resetEventBlockCache();
  });

  it('reuses blocks by event identity', () => {
    const event = plannerText(1);
    const block = rowBlock('event-1');
    rememberEventRowBlock(event, eventKey(), block);

    // A rebuild constructs a fresh key object; equal fields must still hit.
    expect(getCachedEventRowBlock(event, eventKey())).toBe(block);
  });

  it('misses for a re-allocated event with identical content', () => {
    const event = plannerText(1);
    rememberEventRowBlock(event, eventKey(), rowBlock('event-1'));

    expect(getCachedEventRowBlock({ ...event }, eventKey())).toBeUndefined();
  });

  it.each([
    ['width', eventKey({ width: 60 })],
    ['viewportRows', eventKey({ viewportRows: 30 })],
    ['expanded', eventKey({ expanded: true })],
    ['keyPrefix', eventKey({ keyPrefix: '7' })],
    ['dedupTitle', eventKey({ dedupTitle: 'add markdown links' })],
    ['settled', eventKey({ settled: true })],
  ] as const)('misses when %s changes for the same event object', (_field, changedKey) => {
    const event = plannerText(1);
    rememberEventRowBlock(event, eventKey(), rowBlock('event-1'));

    expect(getCachedEventRowBlock(event, changedKey)).toBeUndefined();
  });

  it.each([false, true])('never caches task_started blocks with settled=%s', (settled) => {
    const event = taskStarted();
    const block = rowBlock('task-metadata');
    rememberEventRowBlock(event, eventKey({ settled }), block);

    expect(getCachedEventRowBlock(event, eventKey({ settled }))).toBeUndefined();
  });

  it('never caches implementer_generate_running blocks', () => {
    const event = implementerGenerateRunning();
    rememberEventRowBlock(event, eventKey(), rowBlock('running-preview'));

    expect(getCachedEventRowBlock(event, eventKey())).toBeUndefined();
  });

  it('remembers null as a cached "no block", distinct from a miss', () => {
    const event = plannerText(1);
    rememberEventRowBlock(event, eventKey(), null);

    expect(getCachedEventRowBlock(event, eventKey())).toBeNull();
  });

  it('drops event and batch entries on reset', () => {
    const event = plannerText(1);
    rememberEventRowBlock(event, eventKey(), rowBlock('event-1'));
    rememberActivityBatchBlock(batchKey(), rowBlock('batch'));

    resetEventBlockCache();

    expect(getCachedEventRowBlock(event, eventKey())).toBeUndefined();
    expect(getCachedActivityBatchBlock(batchKey())).toBeUndefined();
  });
});

describe('activity batch block cache', () => {
  beforeEach(() => {
    resetEventBlockCache();
  });

  it('reuses a batch block when the event identities stay the same', () => {
    const event = activityEvent(3);
    const block = rowBlock('batch');
    rememberActivityBatchBlock(batchKey({ events: [event] }), block);

    expect(getCachedActivityBatchBlock(batchKey({ events: [event] }))).toBe(block);
  });

  it.each([
    ['batchKey', batchKey({ batchKey: 'activity-9-call-2' })],
    ['events', batchKey({ events: [activityEvent(2)] })],
    ['width', batchKey({ width: 60 })],
    ['expanded', batchKey({ expanded: true })],
    ['settled', batchKey({ settled: true })],
  ] as const)('misses when the batch %s changes', (_field, changedKey) => {
    rememberActivityBatchBlock(batchKey(), rowBlock('batch'));

    expect(getCachedActivityBatchBlock(changedKey)).toBeUndefined();
  });

  it('remembers null batch blocks, distinct from a miss', () => {
    rememberActivityBatchBlock(batchKey(), null);

    expect(getCachedActivityBatchBlock(batchKey())).toBeNull();
  });

  it('keeps only the latest rendered prefix until the live batch is evicted', () => {
    const padding: EngineEvent = {
      type: 'debug',
      ts: 1,
      phase: 'implementing',
      message: 'padding',
    };
    const start = activityEvent(1);
    const end = activityEvent(2);
    const first = foldEventLog([start]);
    const last = appendTranscriptEvent(first, end);
    const keyFor = (events: EngineEvent[]) =>
      batchKey({ batchKey: 'activity-batch:0:call-1', events });

    renderActivity(first.events);
    expect(getCachedActivityBatchBlock(keyFor(first.events))).toBeDefined();
    renderActivity(last.events);
    expect(getCachedActivityBatchBlock(keyFor(first.events))).toBeUndefined();
    expect(getCachedActivityBatchBlock(keyFor(last.events))).toBeDefined();

    const evicted = foldEventLog([start, end, ...Array<EngineEvent>(MAX_EVENTS).fill(padding)]);
    expect(evicted.events).toHaveLength(MAX_EVENTS);
    expect(evicted.events).not.toContainEqual(end);
    renderActivity(evicted.events);
    expect(getCachedActivityBatchBlock(keyFor(last.events))).toBeUndefined();
  });

  it('rebuilds a same-length batch when only an earlier event changes', () => {
    const earlier = { ...activityEvent(1), target: 'npm run old-target' };
    const replaced = { ...earlier, target: 'npm run new-target' };
    const last = { ...activityEvent(2), target: 'npm run unchanged' };

    expect(renderActivity([earlier, last]).join('\n')).toContain('npm run old-target');
    const refreshed = renderActivity([replaced, last]).join('\n');
    expect(refreshed).toContain('npm run new-target');
    expect(refreshed).not.toContain('npm run old-target');
  });
});
