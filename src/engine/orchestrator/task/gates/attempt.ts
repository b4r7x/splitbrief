import { denialReasonText } from '../../../../core/approval/types.js';
import type { Config } from '../../../../core/schemas/config.js';
import type { PreWriteApprovals } from './write.js';
import type { Task } from '../../../../core/schemas/task.js';
import { getRunnerDisplayName } from '../../../../core/config/accessors/runner-config.js';
import { resolveReviewCadence } from '../../../../core/config/runtime/resolve.js';
import { replacedFilesSavedIn } from '../../../../core/runtime/commands/messages.js';
import { nowIso } from '../../../../utils/format/time.js';
import { gateChangedFiles, type GateChangedFilesDenial } from '../../approval/gate-files.js';
import { isResumableWorkspaceStop } from '../../isolation/thrown-call.js';
import { clearPendingCheckoutApproval, pendingCheckoutApproval } from '../../isolation/attempt.js';
import type { ChangedFilesSnapshot } from '../../../../core/schemas/workflow/changed-files.js';
import type { AttemptWorkspace } from '../../isolation/types.js';
import { attemptBrief } from '../../kept-work.js';
import type { WorkflowContext } from '../../types.js';
import type { WorkflowState } from '../../../../core/schemas/workflow/state.js';
import { publishError } from '../../publish/notice.js';
import { buildApprovalDeniedRecoveryIssue } from '../../recovery/builders/approval.js';
import { parkStoppedRun, raisePendingRecovery } from '../../state-ops/halts.js';

import { clearPendingBuildWrites } from './interrupted-write.js';

export type GateDenial = {
  decision: GateChangedFilesDenial;
  /** The writes the denial actually removed; a file changed during the prompt is kept. */
  discardedFiles: string[];
  /** The folder, relative to the project, that holds the bytes the denial replaced in the checkout. */
  savedTo?: string | undefined;
  /** The files a put-back of the brief still acts on after the denial. */
  briefKept?: number | undefined;
};

export type GateAttemptOutcome =
  | { outcome: 'allow'; approvedFiles: string[]; denial?: GateDenial }
  | { outcome: 'denied'; denial: GateDenial }
  | { outcome: 'aborted' | 'cancelled'; denial?: GateDenial };

/**
 * The row a denial shows. A blocked attempt went nowhere; otherwise only the denied files were
 * dropped and the rest went ahead. Either way it names what was actually discarded, and in the
 * checkout the folder that holds the bytes it replaced.
 */
export function denialMessage(input: {
  subject: string;
  denial: GateDenial;
  blocked: boolean;
}): string {
  const { decision, discardedFiles, savedTo } = input.denial;
  const reason = denialReasonText(decision.reason ?? 'denied');
  const lead = input.blocked
    ? `${input.subject} changed files blocked by approval gate: ${reason}.`
    : `Approval gate denied ${decision.deniedFiles.join(', ')}: ${reason}.`;
  const discarded =
    discardedFiles.length === 0
      ? "SPLITBRIEF discarded none of this attempt's writes."
      : `SPLITBRIEF discarded this attempt's writes to ${discardedFiles.join(', ')}.`;
  const saved = savedTo === undefined ? '' : ` ${replacedFilesSavedIn(savedTo)}.`;
  return `${lead} ${discarded}${saved}`;
}

export async function gateAttemptChanges(opts: {
  wctx: WorkflowContext;
  task: Task;
  state: WorkflowState;
  workspace: AttemptWorkspace;
  preApprovedFiles: string[];
}): Promise<GateAttemptOutcome> {
  const { wctx, task, state, workspace } = opts;
  const changedFiles = await workspace.changedFiles();
  const preApproved = new Set(opts.preApprovedFiles);
  const decision = await gateChangedFiles({
    changedFiles: changedFiles.filter((file) => !preApproved.has(file)),
    state,
    projectDir: wctx.projectDir,
    sessionId: wctx.sessionId,
    taskId: task.id,
    bus: wctx.bus,
    callbacks: wctx.callbacks,
    signal: wctx.signal,
  });
  const rejected = decision.allow ? undefined : decision.cancelled ? decision.denial : decision;
  let approvedFiles = changedFiles;
  let denial: GateDenial | undefined;
  if (rejected !== undefined) {
    const { restoredFiles, savedTo, briefKept } = await workspace
      .discard(rejected.deniedFiles)
      .catch((err: unknown) => {
        workspace.cleanup();
        throw err;
      });
    denial = { decision: rejected, discardedFiles: restoredFiles, savedTo, briefKept };
    approvedFiles = changedFiles.filter((file) => !rejected.deniedFiles.includes(file));
  }
  const completed = denial === undefined ? {} : { denial };
  if (wctx.signal?.aborted) {
    if (isResumableWorkspaceStop(wctx.signal)) await workspace.retain?.();
    else workspace.cleanup();
    return { outcome: 'aborted', ...completed };
  }
  // A cancelled confirmation is the user's stop, so the attempt's writes are kept as a stop keeps them.
  if (!decision.allow && decision.cancelled) {
    await workspace.retain?.();
    return { outcome: 'cancelled', ...completed };
  }
  if (denial !== undefined && approvedFiles.length === 0) return { outcome: 'denied', denial };
  return { outcome: 'allow', approvedFiles, ...completed };
}

/** Handles the write gate for a first attempt or retry. */
export async function gateTaskAttempt(opts: {
  wctx: WorkflowContext;
  task: Task;
  state: WorkflowState;
  workspace: AttemptWorkspace;
  approvals: PreWriteApprovals;
  runner?: Config['implementer'] | undefined;
}): Promise<WorkflowState | undefined> {
  const { wctx, task, state, workspace, approvals } = opts;
  const stop = approvals.stop;
  const gate: GateAttemptOutcome =
    stop?.outcome === 'denied'
      ? { outcome: 'denied', denial: { decision: stop.decision, discardedFiles: [] } }
      : stop?.outcome === 'cancelled'
        ? stop
        : await gateAttemptChanges({
            wctx,
            task,
            state,
            workspace,
            preApprovedFiles: approvals.approvedFiles,
          });
  if (gate.outcome === 'allow' || gate.outcome === 'denied') await clearPendingBuildWrites(wctx);
  if (gate.denial !== undefined) {
    publishError({
      bus: wctx.bus,
      phase: state.phase,
      message: denialMessage({
        subject: 'Task',
        denial: gate.denial,
        blocked: gate.outcome === 'denied',
      }),
      briefKept: gate.denial.briefKept,
    });
  }
  if (gate.outcome === 'aborted') return state;
  if (gate.outcome === 'cancelled') {
    if (stop !== undefined) await workspace.retain?.();
    return parkStoppedRun(
      { projectDir: wctx.projectDir, sessionId: wctx.sessionId, bus: wctx.bus },
      state,
      resolveReviewCadence(wctx.config) === 'none',
    );
  }
  if (gate.outcome === 'denied') {
    const { decision } = gate.denial;
    const issue = buildApprovalDeniedRecoveryIssue({
      task,
      phase: state.phase,
      deniedFiles: decision.deniedFiles,
      ...(decision.reason !== undefined && { denialReason: decision.reason }),
      tool: getRunnerDisplayName(opts.runner ?? wctx.config.implementer),
      createdAt: nowIso(),
    });
    return raisePendingRecovery(wctx, state, issue);
  }
  return undefined;
}

/** Settles a parked checkout's protected writes before the next BUILD takes a fresh snapshot. */
export async function gatePendingCheckoutApproval(opts: {
  wctx: WorkflowContext;
  task: Task;
  state: WorkflowState;
  taskStartSnapshot: ChangedFilesSnapshot;
}): Promise<WorkflowState | undefined> {
  const { wctx, task, state, taskStartSnapshot } = opts;
  if (state.workspace !== undefined && state.workspace.kind !== 'checkout') return undefined;
  if ((await pendingCheckoutApproval(wctx, task)) === undefined) return undefined;
  const workspace = await wctx.isolation.acquire({
    role: 'implementer',
    config: wctx.config,
    resume: true,
    brief: attemptBrief(state, task, taskStartSnapshot),
  });
  const stopped = await gateTaskAttempt({
    wctx,
    task,
    state,
    workspace,
    approvals: { approvedFiles: [] },
  });
  if (stopped === undefined || stopped.pendingRecovery?.reason === 'approval-denied')
    await clearPendingCheckoutApproval(wctx);
  return stopped;
}
