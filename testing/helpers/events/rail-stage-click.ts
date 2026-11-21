import { taskId } from '../../../src/core/schemas/task.js';
import type { EngineEvent } from '../../../src/engine/events/types.js';
import { makePlannerText } from './planner.js';
import { makeTaskComplete, makeTaskStart } from './task.js';

export const FIRST_RAIL_BRIEF = 'Add the greeting validator';
export const APPLY_RECHECK_NOTICE = 'Your checkout changed 1 file this run also changed';

export function applyRecheckHistory(): EngineEvent[] {
  const ts = 1_700_000_001_000;
  return [
    ...unevenRailHistory('review-none'),
    { type: 'apply_started', ts },
    {
      type: 'planner_text',
      ts: ts + 1,
      phase: 'final-review',
      text: `${APPLY_RECHECK_NOTICE} (greeting.txt); the merged result goes through its checks again before Apply.`,
    },
    { type: 'apply_finished', ts: ts + 2 },
  ];
}

export function unevenRailHistory(end: 'build' | 'review' | 'review-none'): EngineEvent[] {
  const events: EngineEvent[] = [
    { type: 'workflow_started', ts: 0, phase: 'planning', feature: 'Validate the greeting' },
    makePlannerText({
      phase: 'planning',
      text: Array.from({ length: 45 }, (_, index) => `Plan item ${index + 1}`).join('\n'),
    }),
    makeTaskStart({ title: FIRST_RAIL_BRIEF }),
    makePlannerText({
      phase: 'implementing',
      role: 'implementer',
      text: Array.from({ length: 80 }, (_, index) => `Build item ${index + 1}`).join('\n'),
    }),
  ];
  if (end !== 'build') events.push(makeTaskComplete({ title: FIRST_RAIL_BRIEF }));
  if (end === 'review') {
    const reviewStart = {
      type: 'review_started',
      phase: 'final-review',
      scope: 'final',
      tool: 'codex',
    } as const;
    const reviewEnd = {
      type: 'review_completed',
      phase: 'final-review',
      scope: 'final',
      tool: 'codex',
      duration: 500,
    } as const;
    const fix = { taskId: taskId('T002'), title: 'Fix the empty greeting' };
    events.push(
      { ...reviewStart, ts: 0 },
      makePlannerText({ phase: 'final-review', text: 'First review found an empty greeting.' }),
      { ...reviewEnd, ts: 0, verdict: 'fail' },
      { type: 'review_fix_started', phase: 'implementing', ts: 0, cycle: 1, taskIds: [fix.taskId] },
      makeTaskStart(fix),
      makeTaskComplete(fix),
      { ...reviewStart, ts: 0 },
      makePlannerText({
        phase: 'final-review',
        text: Array.from({ length: 22 }, (_, index) => `Second review item ${index + 1}`).join(
          '\n',
        ),
      }),
      { ...reviewEnd, ts: 0, verdict: 'pass' },
    );
  }
  if (end === 'review-none') {
    events.push({ type: 'workflow_complete', ts: 0, phase: 'complete', review: 'none' });
  }
  return events.map((event, index) => ({ ...event, ts: 1_700_000_000_000 + 100 * index }));
}
