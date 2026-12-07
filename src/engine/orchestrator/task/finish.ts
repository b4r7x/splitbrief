import type { BriefExecution } from '../../../core/schemas/brief-execution.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { SessionRef } from '../../../core/types/session-ref.js';
import { resolveReviewCadence } from '../../../core/config/runtime/resolve.js';
import {
  type ChangedFilesBaseline,
  refreshChangedFilesBaseline,
  serializeChangedFilesBaseline,
  withActiveTaskSnapshot,
} from '../changed-files-baseline.js';
import { commitWorkflowState } from '../state-ops/commit.js';
import { rebaseOnPersistedWorkflowState } from '../state-ops/head.js';
import { stateOpsError } from '../state-ops/errors.js';
import type { WorkflowContext } from '../types.js';
import { runScheduledReview } from '../review/loop/scheduled.js';
import { type TaskBoundaryExit, taskBoundaryExit } from '../run/boundary-park.js';
import { recordCheckoutRunSnapshot } from '../run/snapshots.js';
import { workspaceSnapshotIgnoreDir } from '../run/workspace.js';

export function withBaseline(state: WorkflowState, baseline: ChangedFilesBaseline): WorkflowState {
  return { ...state, changedFilesBaseline: serializeChangedFilesBaseline(baseline) };
}

/**
 * The task loop holds its state across awaits; a head saved meanwhile (a queued message) wins and
 * the loop's own fields go on top of it.
 */
export function commitOnHead(
  ref: SessionRef,
  current: WorkflowState,
  apply: (head: WorkflowState) => WorkflowState,
  setTrackedState: (s: WorkflowState) => void,
): WorkflowState {
  const head = rebaseOnPersistedWorkflowState(ref, current, { keepUnsaved: true });
  const committed = commitWorkflowState({ ref, expected: head, next: apply(head) });
  if (committed.kind === 'conflict') throw stateOpsError.changedOnDisk(ref.sessionId);
  if (committed.kind === 'durability-uncertain') {
    throw stateOpsError.durabilityUncertain(ref.sessionId);
  }
  setTrackedState(committed.state);
  return committed.state;
}

/**
 * The work after a brief: its files go into the changed-files baseline, its files and usage are
 * saved, and its checkout snapshot is recorded. Then a stop, a task review that stops the run, or
 * a pause asked for meanwhile ends the loop.
 */
export async function finishTask(input: {
  wctx: WorkflowContext;
  state: WorkflowState;
  setTrackedState: (s: WorkflowState) => void;
  baseline: ChangedFilesBaseline;
  taskIndex: number;
  taskAcceptedFiles: Set<string>;
  taskBreakdowns: readonly BriefExecution[];
}): Promise<{
  state: WorkflowState;
  baseline: ChangedFilesBaseline;
  exit?: TaskBoundaryExit | undefined;
}> {
  const { wctx, setTrackedState, taskIndex } = input;
  const ref = { projectDir: wctx.projectDir, sessionId: wctx.sessionId };
  let baseline = input.baseline;
  const activeTaskSnapshot = input.state.changedFilesBaseline?.activeTaskSnapshot;
  if (activeTaskSnapshot !== undefined) {
    baseline = withActiveTaskSnapshot(baseline, activeTaskSnapshot);
  }
  const completedTask = input.state.tasks[taskIndex];
  const active = baseline.activeTaskSnapshot;
  baseline = await refreshChangedFilesBaseline({
    projectDir: wctx.workspaceDir,
    baseline,
    absorbedFiles: input.taskAcceptedFiles,
    ignoreProjectDir: workspaceSnapshotIgnoreDir(wctx.projectDir, input.state.workspace),
  });
  if (completedTask?.status === 'in_progress' && active !== undefined) {
    baseline = withActiveTaskSnapshot(baseline, active);
  }
  // A stop at this boundary parks from the persisted head, which would otherwise lack this
  // brief's files and execution record.
  let state = commitOnHead(
    ref,
    input.state,
    (head) => withBaseline({ ...head, taskBreakdowns: [...input.taskBreakdowns] }, baseline),
    setTrackedState,
  );
  await recordCheckoutRunSnapshot({ ...ref, bus: wctx.bus, state });

  if (wctx.signal?.aborted || state.currentTaskIndex <= taskIndex) {
    return { state, baseline, exit: { status: 'stopped' } };
  }

  // A hook can skip a brief inside this loop. It has no validation pass to schedule its review.
  const reviewSkippedBrief =
    completedTask?.status === 'skipped' && resolveReviewCadence(wctx.config) === 'task';
  let status: 'continue' | 'stopped' = 'continue';
  if (state.pendingScheduledReview !== undefined || reviewSkippedBrief) {
    const scheduled = await runScheduledReview({
      wctx,
      state,
      setTrackedState,
      callbacks: wctx.callbacks,
      ...(reviewSkippedBrief && { afterTaskId: completedTask.id }),
    });
    state = scheduled.state;
    status = scheduled.status;
  }

  return { state, baseline, exit: taskBoundaryExit(wctx.sinks, status) };
}
