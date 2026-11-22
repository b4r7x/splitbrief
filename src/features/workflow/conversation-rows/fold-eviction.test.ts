import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { groupEventsIntoSections } from '../../../core/sections/group.js';
import { taskId } from '../../../core/schemas/task.js';
import type { EngineEvent } from '../../../engine/events/types.js';
import {
  appendTranscriptEvent,
  foldEventLog,
  MAX_EVENTS,
} from '../../../stores/workflow/events/merge.js';
import {
  AGY_QUOTA_LEAD,
  AGY_QUOTA_MODEL,
  AGY_QUOTA_TASK_ID,
  haltAndSwitch,
} from '#testing/helpers/events/agy-quota.js';
import { buildConversationRows } from '#testing/helpers/event-rows.js';
import { makeImplementerGenerate } from '#testing/helpers/events/implementer.js';
import { makeRunnerActivity } from '#testing/helpers/events/workflow-activity.js';
import { rowText } from './row-format/rows.js';
import {
  buildConversationRowActions,
  findLatestConversationRowAction,
} from './row-actions/build.js';

const firstRow: EngineEvent = {
  type: 'info',
  ts: 1,
  phase: 'implementing',
  message: 'Evict this row first',
};
const padding: EngineEvent = { type: 'debug', ts: 1, phase: 'implementing', message: 'padding' };
const replayMarker: EngineEvent = {
  type: 'replay_started',
  ts: 1,
  phase: 'idle',
  totalEvents: MAX_EVENTS,
};

const cases = [
  {
    name: 'activity',
    actionType: 'toggle-activity-batch',
    content: 'src/retained-0.ts',
    events: Array.from({ length: 4 }, (_, i) =>
      makeRunnerActivity({
        ts: 1,
        sequence: i,
        activityId: `call-1:tool:${i}`,
        target: `src/retained-${i}.ts`,
        label: `reading src/retained-${i}.ts`,
        kind: 'read',
      }),
    ),
  },
  {
    name: 'check',
    actionType: 'toggle-activity-batch',
    content: 'npm test -- retained-0',
    events: Array.from(
      { length: 4 },
      (_, i): EngineEvent => ({
        type: 'full_suite',
        ts: 1,
        phase: 'final-review',
        command: `npm test -- retained-${i}`,
        status: 'done',
        passed: true,
        moment: 'pre-review',
      }),
    ),
  },
  {
    name: 'checkout',
    actionType: 'toggle-activity-batch',
    content: 'Backup saved in the session folder',
    events: [
      {
        type: 'warning',
        ts: 1,
        phase: 'implementing',
        message: 'The run is in checkout mode',
        checkout: { summary: 'One edited file', details: ['Backup saved in the session folder'] },
      } satisfies EngineEvent,
    ],
  },
  {
    name: 'recovery',
    actionType: 'toggle-diff',
    content: AGY_QUOTA_LEAD,
    events: [
      makeRunnerActivity({
        ts: 1,
        taskId: taskId(AGY_QUOTA_TASK_ID),
        phase: 'escalating',
        runnerName: 'antigravity',
        model: AGY_QUOTA_MODEL,
        kind: 'error',
        stage: 'failed',
        label: 'failed',
        diagnosticPartial: AGY_QUOTA_LEAD,
      }),
      ...haltAndSwitch(1),
    ],
  },
  {
    name: 'diff',
    actionType: 'toggle-diff',
    content: '+ retained diff content',
    events: [makeImplementerGenerate({ ts: 1, diff: '+ retained diff content' })],
  },
] as const;

describe.each(cases)('$name fold', ({ name, actionType, content, events }) => {
  it.each(['live append', 'batch replay'] as const)(
    `an open surviving ${name} fold survives eviction before it via %s`,
    (mode) => {
      const history = [
        firstRow,
        ...events,
        ...Array.from({ length: MAX_EVENTS - events.length - 1 }, () => padding),
      ];
      const before = foldEventLog(history);
      const renderInputs = (log: EngineEvent[], key?: string) => ({
        sections: groupEventsIntoSections(log),
        cols: 100,
        viewportHeight: 30,
        streaming: { taskId: null, lines: [], active: false },
        expandedDiffs: new Set(key === undefined ? [] : [key]),
        expandedActivityBatches: new Set(key === undefined ? [] : [key]),
        runRef: { projectDir: '/project', sessionId: 'fold-eviction' },
      });
      const action = findLatestConversationRowAction(
        buildConversationRowActions(renderInputs(before.events)),
        actionType,
      );
      if (action === null) throw new Error('Expected a fold before eviction');
      const open = renderInputs(before.events, action.key);
      const beforeRows = buildConversationRows(open).rows;
      const wanted = beforeRows.find((row) => rowText(row).includes(content));
      if (wanted === undefined) throw new Error(`Expected the open fold to show ${content}`);
      const beforeActionRow = [...buildConversationRowActions(open)].find(
        ([, candidate]) => candidate.key === action.key,
      );

      const log =
        mode === 'live append'
          ? appendTranscriptEvent(before, padding).events
          : foldEventLog([replayMarker, ...history, padding]).events;
      expect(log).toHaveLength(MAX_EVENTS);
      expect(log).not.toContainEqual(firstRow);
      const input = renderInputs(log, action.key);
      const actions = buildConversationRowActions(input);
      expect(findLatestConversationRowAction(actions, actionType)).toEqual(action);
      expect(actions.get(beforeActionRow?.[0] ?? '')).toEqual(action);
      expect(buildConversationRows(input).rows).toContainEqual(wanted);
    },
  );
});

it('documents the pre-eviction occurrence used by the check fold action', () => {
  const checks = cases[1].events;
  const kept = foldEventLog([
    firstRow,
    ...checks,
    ...Array<EngineEvent>(MAX_EVENTS - checks.length).fill(padding),
  ]);
  expect(kept.events[0]).toEqual(checks[0]);
  const action = findLatestConversationRowAction(
    buildConversationRowActions({
      sections: groupEventsIntoSections(kept.events),
      cols: 100,
      viewportHeight: 30,
      streaming: { taskId: null, active: false, lines: [] },
      expandedDiffs: new Set(),
      expandedActivityBatches: new Set(),
    }),
    'toggle-activity-batch',
  );
  expect(action?.key).toBe('checks:1');
  const guide = readFileSync(new URL('../../../../docs/STORES-AND-UI.md', import.meta.url), 'utf8');
  expect(guide.match(/The fold state lives in [^\n]+?\./)?.[0]).toContain(
    'checks:<stable occurrence of the first check event>',
  );
});
