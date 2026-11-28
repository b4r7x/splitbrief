import type { Task } from '../../../../core/schemas/task.js';
import type { WorkflowState } from '../../../../core/schemas/workflow/state.js';
import type { ChangedFilesSnapshot } from '../../../../core/schemas/workflow/changed-files.js';
import type { WorkflowContext } from '../../types.js';
import type { HookPayload } from '../../../hooks/types.js';
import { runPreHooks } from '../../../hooks/run-pre.js';
import { publishWarning } from '../../publish/notice.js';
import { rebaseOnPersistedWorkflowState } from '../../state-ops/head.js';
import {
  briefRestoreTarget,
  type BriefRestoreTarget,
  withAttemptRestoreScope,
} from '../restore-scope.js';
import { skipBrief } from '../skip-brief.js';

/** `taskStartSnapshot` is null when no attempt ran: there is nothing to roll back. */
export async function runPreValidationGate(
  opts: {
    wctx: Pick<
      WorkflowContext,
      'projectDir' | 'workspaceDir' | 'sessionId' | 'bus' | 'config' | 'signal'
    >;
    task: Task;
    state: WorkflowState;
    attemptSnapshot?: ChangedFilesSnapshot | undefined;
    setTrackedState: (s: WorkflowState) => void;
  } & BriefRestoreTarget,
): Promise<{ proceed: boolean; state: WorkflowState }> {
  const { wctx, task, taskStartSnapshot, setTrackedState } = opts;
  const { projectDir, workspaceDir, sessionId } = wctx;
  let state = opts.state;

  if (!wctx.config.hooks) return { proceed: true, state };

  const preValidationPayload: HookPayload = {
    type: 'validate',
    ts: Date.now(),
    phase: state.phase,
    taskId: task.id,
    status: 'running',
    passed: false,
  };
  const preVal = await withAttemptRestoreScope({
    ref: wctx,
    dir: workspaceDir,
    ...briefRestoreTarget(opts),
    attemptSnapshot: opts.attemptSnapshot,
    run: () =>
      runPreHooks(wctx.config.hooks, 'pre_validation', preValidationPayload, {
        projectDir,
        workspaceDir,
        sessionId,
        signal: wctx.signal,
      }),
  });
  state = rebaseOnPersistedWorkflowState(wctx, state, { keepUnsaved: true });
  if (preVal.allow) return { proceed: true, state };

  publishWarning({
    bus: wctx.bus,
    phase: state.phase,
    message: `pre_validation blocked: ${preVal.reason ?? 'hook denied'}`,
  });
  state = await skipBrief({
    wctx,
    state,
    task,
    reason: preVal.reason ?? 'pre_validation hook denied',
    skippedBy: 'pre_validation',
    taskStartSnapshot: taskStartSnapshot ?? undefined,
  });
  setTrackedState(state);
  return { proceed: false, state };
}
