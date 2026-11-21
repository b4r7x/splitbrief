import type { Task } from '../../../../core/schemas/task.js';
import type { WorkflowState } from '../../../../core/schemas/workflow/state.js';
import { gateChangedFiles, type GateChangedFilesDenial } from '../../approval/gate-files.js';
import type { WorkflowContext } from '../../types.js';

export type PreWriteApprovals = {
  approvedFiles: string[];
  stop?: { outcome: 'cancelled' } | { outcome: 'denied'; decision: GateChangedFilesDenial };
};

export async function approveWrite(opts: {
  wctx: Pick<WorkflowContext, 'projectDir' | 'sessionId' | 'bus' | 'callbacks'>;
  state: WorkflowState;
  task: Task;
  approvals: PreWriteApprovals;
  file: string;
  signal: AbortSignal;
}): Promise<{ allow: boolean; reason?: string | undefined }> {
  const { wctx, state, task, approvals, file, signal } = opts;
  const { projectDir, sessionId, callbacks, bus } = wctx;
  const decision = await gateChangedFiles({
    changedFiles: [file],
    state,
    projectDir,
    sessionId,
    taskId: task.id,
    bus,
    callbacks,
    signal,
  });
  if (signal.aborted) return { allow: false };
  if (decision.allow) {
    approvals.approvedFiles.push(...decision.changedFiles);
    return { allow: true };
  }
  if (decision.cancelled) {
    approvals.stop = { outcome: 'cancelled' };
    return { allow: false, reason: decision.reason };
  }
  approvals.stop = { outcome: 'denied', decision };
  return { allow: false, reason: decision.reason ?? 'write denied by approval gate' };
}
