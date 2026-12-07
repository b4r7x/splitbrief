import { opensPlanGate } from '../../pipeline-spec/steps.js';
import type { Phase } from '../../schemas/enums.js';
import type { RecoveryIssue } from '../../schemas/recovery/schemas.js';
import type { GateName, StepCut, StepRef } from '../../schemas/run-step.js';
import { interruptionCut, type WorkflowState } from '../../schemas/workflow/state.js';
import { fixCyclesOf } from '../../state/selectors.js';

/** What a run waiting for you waits on: the planner's question, a gate, or a halt. */
export type WaitingOn =
  | { kind: 'question' }
  | { kind: 'gate'; gate: GateName }
  | { kind: 'halt'; issue: RecoveryIssue };

/** How a stopped run came to rest: a stop it was asked for, an error, or a process that went away. */
export type StoppedOn =
  | { kind: 'paused'; at: StepCut }
  | { kind: 'failed' }
  | { kind: 'interrupted' };

/**
 * An open run at rest is in one of two states. *Waiting for you*: it cannot go on without an
 * answer, a gate decision or a halt decision. *Stopped*: it can go on as it stands.
 */
export type StopReason =
  | { kind: 'waiting-for-you'; on: WaitingOn }
  | { kind: 'stopped'; on: StoppedOn };

export type RunStatus =
  | { kind: 'running' }
  | {
      kind: 'open';
      stop: StopReason;
      resumeAt: StepRef;
      /** REVIEW None is on: no seat reviews this run, and a pass at its review step runs none. */
      reviewNone?: true;
    }
  | { kind: 'ready-to-apply'; override: boolean; acceptedBy?: 'user' }
  | {
      kind: 'closed';
      as: 'complete' | 'ended' | 'applied' | 'undone' | 'discarded';
      acceptedBy?: 'user';
    };

/** An open run whose process went away mid-step, so nothing recorded where or why it stopped. */
export function processWentAway(status: RunStatus): boolean {
  return (
    status.kind === 'open' &&
    status.stop.kind === 'stopped' &&
    status.stop.on.kind === 'interrupted'
  );
}

const PHASE_GATE: Partial<Record<Phase, GateName>> = {
  'reviewing-spec': 'spec',
  'reviewing-plan': 'plan',
  'reviewing-briefs': 'briefs',
};

/**
 * The gate a saved phase waits at. The briefs of a run whose steps open no plan gate once waited in
 * `reviewing-plan` too, so a state that records such a run there is at its briefs call. A state that
 * records neither its mode nor its approve level stays at the gate it names, and so does a planning
 * session's plan, which enters `reviewing-plan` only when its approval opens.
 */
function parkedGate(state: WorkflowState): GateName | undefined {
  if (state.phase === 'reviewing-plan' && state.plan === undefined && recordsNoPlanGate(state)) {
    return undefined;
  }
  return PHASE_GATE[state.phase];
}

/**
 * Only a run parked at a typed plan's card reopens it. A run parked at a spec, plan or briefs gate
 * without one stopped inside the old multi-step chain, and continues as one planning session.
 */
export function reopensPlanCard(state: WorkflowState): boolean {
  return state.phase === 'reviewing-plan' && state.plan !== undefined;
}

function recordsNoPlanGate(state: WorkflowState): boolean {
  if (state.mode === 'quick') return true;
  return state.approve !== undefined && !opensPlanGate(state.mode ?? 'standard', state.approve);
}

/** The one step a planning session runs, whatever planner phase an older run saved. */
const PLANNING_STEP: StepRef = { kind: 'planner', call: 'plan' };

/**
 * Where a run picks up. First match wins: its planning session's questions, a
 * finished workspace waiting for Apply, the gate it is parked at, its pending task review,
 * the brief it was building, the step after its last brief, else its planning session.
 * `reviewNone` is REVIEW None in the config the next pass runs on.
 */
export function resumeStep(state: WorkflowState, reviewNone: boolean): StepRef {
  if (state.pendingPlannerConversation !== undefined) return PLANNING_STEP;
  if (awaitsApply(state)) return { kind: 'apply' };
  const gate = parkedGate(state);
  if (gate !== undefined) return { kind: 'gate', gate };

  switch (state.phase) {
    case 'implementing':
    case 'validating-task':
    case 'escalating':
      return nextBuildStep(
        state,
        reviewNone,
        state.interruptedStep !== undefined && interruptionCut(state.interruptedStep) === 'boundary'
          ? 'boundary'
          : 'active',
      );
    case 'final-review':
    case 'complete':
      return afterLastBrief(state, reviewNone, fixCyclesOf(state).used);
    default:
      return PLANNING_STEP;
  }
}

export function nextBuildStep(
  state: WorkflowState,
  reviewNone: boolean,
  position: 'active' | 'boundary',
): StepRef {
  if (!reviewNone && state.pendingScheduledReview !== undefined) {
    return { kind: 'review', cycle: fixCyclesOf(state).used };
  }
  const task = state.tasks[state.currentTaskIndex];
  if (task === undefined) {
    return afterLastBrief(state, reviewNone, position === 'boundary' ? fixCyclesOf(state).used : 0);
  }
  return { kind: 'brief', taskId: task.id, attempt: position === 'boundary' ? 0 : state.attempt };
}

/**
 * After its last brief a run goes to review. With REVIEW None an isolated run goes to Apply
 * and a checkout run finishes.
 */
export function afterLastBrief(state: WorkflowState, reviewNone: boolean, cycle: number): StepRef {
  if (!reviewNone) return { kind: 'review', cycle };
  return state.workspace?.kind === 'worktree' || state.workspace?.kind === 'staged-copy'
    ? { kind: 'apply' }
    : { kind: 'completion' };
}

export function runReviewStatus(state: WorkflowState): WorkflowState['reviewStatus'] {
  // Before the accepted outcome existed, a user acceptance kept the failed review status.
  if (
    state.phase === 'complete' &&
    state.reviewStatus === 'failed' &&
    state.pendingRecovery === undefined &&
    state.acceptedAsIs !== undefined &&
    state.acceptedAsIs.by !== 'planner'
  ) {
    return 'accepted';
  }
  return state.reviewStatus;
}

/** The review of a finished run needs no more answers: it passed, was accepted as is, or REVIEW is None. */
function reviewSettled(state: WorkflowState): boolean {
  return (
    state.reviewStatus === 'passed' ||
    state.reviewStatus === 'accepted' ||
    state.reviewStatus === 'none' ||
    state.acceptedAsIs !== undefined
  );
}

/** A run whose workspace holds a finished result the checkout has not received yet. */
export function awaitsApply(state: WorkflowState): boolean {
  return (
    (state.workspace?.kind === 'worktree' || state.workspace?.kind === 'staged-copy') &&
    state.phase === 'complete' &&
    reviewSettled(state) &&
    state.applied === undefined &&
    state.closed === undefined
  );
}

/** A workspace run whose completed Apply its backup can still undo. */
export function canUndoApply(state: WorkflowState): boolean {
  return (
    (state.workspace?.kind === 'worktree' || state.workspace?.kind === 'staged-copy') &&
    state.applied !== undefined &&
    state.applied.undone === undefined
  );
}

/** An Apply that started and did not finish: only Restore or a retried Apply settles it, never End run. */
export function applyUnfinished(state: WorkflowState): boolean {
  return state.applying !== undefined;
}

export function isAnsweredApplyRecovery(issue: RecoveryIssue): issue is RecoveryIssue & {
  reason: 'apply-partial';
  status: 'applying';
  selectedAction: 'retry-same-worker' | 'restore-backup';
} {
  return (
    issue.reason === 'apply-partial' &&
    issue.status === 'applying' &&
    (issue.selectedAction === 'retry-same-worker' || issue.selectedAction === 'restore-backup')
  );
}

/**
 * How a run stands, from the state it saved and whether a process still holds it.
 * A passing review, a failed one accepted as is, or a run under REVIEW None closes a run without a
 * workspace or on the checkout; a run with a worktree or staged copy becomes ready to apply once no process holds it
 * (a process that holds it is applying it), and Apply, Discard or End close it. An Apply undone later leaves the run closed as undone. A halt still waiting for an
 * answer keeps either open.
 */
export function deriveRunStatus(
  input: Readonly<{
    state: WorkflowState;
    liveness: 'alive' | 'not-alive';
    /** REVIEW None in the config the next pass runs on: it decides where an open run picks up. */
    reviewNone: boolean;
  }>,
): RunStatus {
  const { state } = input;
  const accepted = runReviewStatus(state) === 'accepted';
  const decision = accepted ? { acceptedBy: 'user' as const } : {};
  if (state.closed !== undefined) {
    const undone = state.closed.as === 'applied' && state.applied?.undone !== undefined;
    return { kind: 'closed', as: undone ? 'undone' : state.closed.as, ...decision };
  }
  if (
    state.phase === 'complete' &&
    reviewSettled(state) &&
    state.pendingRecovery === undefined &&
    (state.workspace === undefined || state.workspace.kind === 'checkout')
  ) {
    return { kind: 'closed', as: 'complete', ...decision };
  }
  if (input.liveness === 'alive') return { kind: 'running' };
  if (
    awaitsApply(state) &&
    state.pendingRecovery === undefined &&
    state.interruptedStep === undefined &&
    !applyUnfinished(state)
  ) {
    return {
      kind: 'ready-to-apply',
      override: accepted || state.reviewStatus === 'failed',
      ...decision,
    };
  }

  const open = (stop: StopReason): RunStatus => {
    const resumeAt = resumeStep(state, input.reviewNone);
    return {
      kind: 'open',
      stop,
      resumeAt,
      ...(input.reviewNone && { reviewNone: true as const }),
    };
  };
  const waiting = (on: WaitingOn): RunStatus => open({ kind: 'waiting-for-you', on });
  const stopped = (on: StoppedOn): RunStatus => open({ kind: 'stopped', on });

  if (state.pendingRecovery !== undefined) {
    return waiting({ kind: 'halt', issue: state.pendingRecovery });
  }
  if (
    state.pendingPlannerConversation !== undefined &&
    !state.pendingPlannerConversation.answered
  ) {
    return waiting({ kind: 'question' });
  }
  if (state.interruptedStep !== undefined) {
    const { at } = state.interruptedStep;
    // A failed resume keeps the earlier park so the next attempt can recover its context.
    if (state.lastFailure !== undefined && Date.parse(state.lastFailure.at) > Date.parse(at)) {
      return stopped({ kind: 'failed' });
    }
    return stopped({
      kind: 'paused',
      at: interruptionCut(state.interruptedStep),
    });
  }
  if (state.awaitingContinue) return stopped({ kind: 'paused', at: 'mid-step' });

  const gate = parkedGate(state);
  if (gate !== undefined) {
    return waiting({ kind: 'gate', gate });
  }
  if (state.lastFailure !== undefined) {
    return stopped({ kind: 'failed' });
  }
  return stopped({ kind: 'interrupted' });
}
