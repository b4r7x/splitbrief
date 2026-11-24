import { expect, it } from 'vitest';
import { EMPTY_RUN_VIEW, reduceRunView } from '../../../core/run-view/reduce.js';
import { phaseTimesOf, type RunMark } from './active-time.js';

// A run with no workspace recorded before planning, such as one started on 0.2.0, takes its
// workspace snapshots after plan approval, in phase implementing, before the brief list.
const OLDER_RUN: RunMark[] = [
  { type: 'workflow_started', ts: 0, phase: 'planning' },
  { type: 'planner_status', ts: 1_000, phase: 'reviewing-plan' },
  { type: 'plan_approved', ts: 2_000, phase: 'reviewing-plan' },
  { type: 'snapshot_created', ts: 3_000, phase: 'implementing' },
  { type: 'snapshot_created', ts: 3_500, phase: 'implementing' },
  { type: 'tasks_planned', ts: 7_000, phase: 'implementing' },
  { type: 'task_started', ts: 7_100, phase: 'implementing' },
  { type: 'workflow_complete', ts: 10_000, phase: 'complete' },
];

it('review F1: counts BUILD from the first implementing mark, where the run view enters BUILD', () => {
  const beforeBriefList = OLDER_RUN.filter((mark) => mark.ts < 7_000);
  const view = beforeBriefList.reduce(reduceRunView, EMPTY_RUN_VIEW);
  expect(view.phase).toBe('implementing');
  expect(view.phaseFirstSeen.implementing).toBe(3_000);

  expect(phaseTimesOf(OLDER_RUN)).toEqual({ planning: 3_000, implementing: 7_000 });
});
