import { expect, it } from 'vitest';
import { makeTaskComplete, makeTaskStart } from '#testing/helpers/events/task.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { createInitialState, transition } from '../state/machine.js';
import { taskId } from '../schemas/task.js';
import type { WorkflowState } from '../schemas/workflow/state.js';
import { selectRunningBrief } from './briefs.js';
import { EMPTY_RUN_VIEW, reduceRunView } from './reduce.js';
import { settleRunView } from './settle.js';

it('review rev-vs F1: a brief a reject reopened stays pending at rest', () => {
  const first = taskId('T001');
  const second = taskId('T002');
  const dispatched = [first, second].reduce<WorkflowState>(
    (state, id) => transition(state, { type: 'RECORD_DISPATCH', taskId: id }),
    {
      ...createInitialState('feat'),
      phase: 'implementing',
      tasks: [
        makeTask({ id: first, status: 'done' }),
        makeTask({ id: second, status: 'done' }),
        makeTask({ id: 'T003' }),
      ],
      currentTaskIndex: 2,
    },
  );
  const stopped = transition(dispatched, {
    type: 'INTERRUPT_STEP',
    step: { kind: 'brief', taskId: taskId('T003'), attempt: 0 },
    source: 'user',
    cut: 'boundary',
  });
  const rejected = transition(stopped, {
    type: 'RECORD_REJECT',
    removed: ['a.ts'],
    booked: [first],
  });
  const logged = [
    makeTaskStart({ taskId: first, ts: 1, index: 0, total: 3 }),
    makeTaskComplete({ taskId: first, ts: 2 }),
    makeTaskStart({ taskId: second, ts: 3, index: 1, total: 3 }),
    makeTaskComplete({ taskId: second, ts: 4 }),
  ].reduce(reduceRunView, EMPTY_RUN_VIEW);

  const view = settleRunView(logged, rejected, false);

  expect(rejected.interruptedStep?.step).toEqual({ kind: 'brief', taskId: 'T001', attempt: 0 });
  expect(view.briefs.currentTask).toBe(1);
  expect(selectRunningBrief(view.briefs, view.phase)).toEqual({ current: null, next: null });
});
