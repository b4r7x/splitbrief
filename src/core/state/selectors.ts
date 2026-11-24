import type { WorkflowState } from '../schemas/workflow/state.js';
import type { Task, TaskId } from '../schemas/task.js';
import type { TaskStatus } from '../schemas/enums.js';
import type { FixCycles } from '../schemas/workflow/review-record.js';

export function isStopped(state: WorkflowState): boolean {
  return (
    state.interruptedStep !== undefined || state.awaitingContinue || state.lastFailure !== undefined
  );
}

function getTaskIdsByStatus(state: Pick<WorkflowState, 'tasks'>, status: TaskStatus): TaskId[] {
  return state.tasks.filter((t) => t.status === status).map((t) => t.id);
}

/** The brief a run that has not completed is inside: the current one, while it is in progress. */
export function briefInFlight(
  state: Pick<WorkflowState, 'phase' | 'tasks' | 'currentTaskIndex'>,
): Task | undefined {
  if (state.phase === 'complete') return undefined;
  const current = state.tasks[state.currentTaskIndex];
  return current?.status === 'in_progress' ? current : undefined;
}

/**
 * The brief a run names as its position, counted from 1. The cursor points one past the last
 * brief once every brief has settled, so the position never names a brief the run does not have.
 * A run with no briefs yet has no position.
 */
export function briefPosition(
  state: Pick<WorkflowState, 'tasks' | 'currentTaskIndex'>,
): { position: number; total: number } | undefined {
  const total = state.tasks.length;
  if (total === 0) return undefined;
  return { position: Math.min(state.currentTaskIndex + 1, total), total };
}

export function getCompletedTaskIds(state: Pick<WorkflowState, 'tasks'>): TaskId[] {
  return getTaskIdsByStatus(state, 'done');
}

export function getFailedTaskIds(state: Pick<WorkflowState, 'tasks'>): TaskId[] {
  return getTaskIdsByStatus(state, 'failed');
}

export function getSkippedTaskIds(state: Pick<WorkflowState, 'tasks'>): TaskId[] {
  return getTaskIdsByStatus(state, 'skipped');
}

export function getEscalatedTaskIds(state: Pick<WorkflowState, 'tasks'>): TaskId[] {
  return getTaskIdsByStatus(state, 'escalated');
}

export function fixCyclesOf(
  state: Pick<WorkflowState, 'fixCycles' | 'reviewFixes'>,
): FixCycles & { briefed: number } {
  const fixCycles: FixCycles = state.fixCycles ?? {
    used: state.reviewFixes?.cycle ?? 0,
    notes: [],
  };
  return { ...fixCycles, briefed: fixCycles.briefed ?? fixCycles.used };
}
