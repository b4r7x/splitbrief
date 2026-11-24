import { describe, expect, it } from 'vitest';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { makeMessage } from '#testing/helpers/queue.js';
import type { Phase, TaskStatus } from '../schemas/enums.js';
import { taskId } from '../schemas/task.js';
import type { WorkflowState } from '../schemas/workflow/state.js';
import {
  isQueuedMessageClearable,
  isQueuedMessagePendingDelivery,
  isQueuedMessagePendingFirstDelivery,
  isQueuedMessagePendingReviewer,
  messageReader,
} from './state.js';

describe('messageReader', () => {
  const saved = (
    phase: Phase,
    statuses: readonly TaskStatus[],
    extra: Partial<WorkflowState> = {},
  ): WorkflowState =>
    makeWorkflowState({
      phase,
      tasks: statuses.map((status, index) => makeTask({ id: `T00${index + 1}`, status })),
      ...extra,
    });
  const DUE = { pendingScheduledReview: { afterTaskId: taskId('T001') } };
  const LEFT = ['in_progress'] as const;
  const NONE_LEFT = ['done'] as const;
  const seat = (
    phase: Phase,
    reviewNone: boolean,
    statuses: readonly TaskStatus[],
    extra: Partial<WorkflowState> = {},
  ) => messageReader(saved(phase, statuses, extra), reviewNone).seat;

  it('names no seat while REVIEW None checks the merged result again: no seat reads a message', () => {
    expect(seat('final-review', true, NONE_LEFT)).toBeNull();
    expect(seat('final-review', false, NONE_LEFT)).toBe('review');
    expect(seat('implementing', true, LEFT)).toBe('build');
  });

  it('names no review seat for a task review that a move to REVIEW None left pending', () => {
    expect(seat('implementing', true, LEFT, DUE)).toBe('build');
    expect(seat('final-review', true, NONE_LEFT, DUE)).toBeNull();
  });

  it('names REVIEW for a due task review of a run with a review seat while a brief is left', () => {
    expect(seat('implementing', false, LEFT, DUE)).toBe('review');
  });

  it.each([{}, DUE])('names no seat under REVIEW None when no brief is left (%o)', (extra) => {
    expect(seat('implementing', true, NONE_LEFT, extra)).toBeNull();
  });

  it('needs no brief left for PLAN, or for a run with a review seat', () => {
    expect(seat('planning', true, NONE_LEFT)).toBe('plan');
    expect(seat('implementing', false, NONE_LEFT)).toBe('build');
    expect(seat('implementing', false, NONE_LEFT, DUE)).toBe('review');
  });

  it('names the first brief not settled from the one the run is on', () => {
    expect(messageReader(saved('implementing', ['done', 'pending']), false)).toEqual({
      seat: 'build',
      taskId: 'T002',
      timing: 'starts',
    });
  });

  it.each([
    { status: 'pending', dispatched: undefined, timing: 'starts' },
    { status: 'in_progress', dispatched: undefined, timing: 'starts' },
    { status: 'in_progress', dispatched: 'T002', timing: 'starts' },
    { status: 'in_progress', dispatched: 'T001', timing: 'ends' },
  ] as const)(
    'reads at the start of the next call unless the brief has a dispatched call: $status, dispatched $dispatched',
    ({ status, dispatched, timing }) => {
      const state = saved('implementing', [status], {
        ...(dispatched !== undefined && { dispatchedTaskId: taskId(dispatched) }),
      });
      expect(messageReader(state, false)).toEqual({ seat: 'build', taskId: 'T001', timing });
    },
  );

  it('reads after the checks while they run, and when the call ends with no brief left', () => {
    const checking = saved('validating-task', LEFT, { dispatchedTaskId: taskId('T001') });
    expect(messageReader(checking, false)).toEqual({
      seat: 'build',
      taskId: 'T001',
      timing: 'checks',
    });
    expect(messageReader(saved('implementing', NONE_LEFT), false)).toEqual({
      seat: 'build',
      timing: 'ends',
    });
  });
});

describe('mid-call queue state', () => {
  it('keeps reviewer-read messages for BUILD without counting or clearing their history', () => {
    const message = makeMessage();
    expect(isQueuedMessagePendingDelivery(message)).toBe(true);
    expect(isQueuedMessagePendingReviewer(message)).toBe(true);
    expect(isQueuedMessageClearable(message)).toBe(true);
    expect(isQueuedMessagePendingFirstDelivery(message)).toBe(true);
    const delivered = {
      ...message,
      deliveredMidCall: true as const,
      deliveredTo: { reviewer: new Date().toISOString() },
    };
    expect(isQueuedMessagePendingDelivery(delivered)).toBe(true);
    expect(isQueuedMessagePendingReviewer(delivered)).toBe(false);
    expect(isQueuedMessageClearable(delivered)).toBe(false);
    expect(isQueuedMessagePendingFirstDelivery(delivered)).toBe(false);
    const built = {
      ...delivered,
      drainedAt: new Date().toISOString(),
      deliveredTo: { ...delivered.deliveredTo, implementer: new Date().toISOString() },
    };
    expect(isQueuedMessagePendingDelivery(built)).toBe(false);
    expect(isQueuedMessageClearable(built)).toBe(false);
  });

  it('counts an unacknowledged native injection until its first delivery', () => {
    const injecting = { ...makeMessage(), nativeDeliveryState: 'injecting' as const };
    expect(isQueuedMessagePendingFirstDelivery(injecting)).toBe(true);
    expect(isQueuedMessageClearable(injecting)).toBe(true);
    expect(
      isQueuedMessagePendingFirstDelivery({ ...injecting, nativeDeliveryState: 'delivered' }),
    ).toBe(false);
  });
});
