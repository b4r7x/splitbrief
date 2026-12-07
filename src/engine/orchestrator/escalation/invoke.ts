import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { withContinuationLoop } from '../continuation/loop.js';
import { recordedApiCreatedPaths } from '../evidence/target-writes.js';
import { settleThrownCall } from '../isolation/thrown-call.js';
import type { AttemptWorkspace } from '../isolation/types.js';
import { briefContinuation, changedDeclaredFiles } from '../kept-work.js';
import { recordSteerCorrection } from '../queue/build-corrections.js';
import { approveWrite, type PreWriteApprovals } from '../task/gates/write.js';
import { rebaseOnPersistedWorkflowState } from '../state-ops/head.js';
import { withBuildWriteScope } from '../task/gates/interrupted-write.js';
import { runSeatCall, implementerSeatAttempt } from './seat/call.js';
import type { RetryInvokeResult, RetryStepOpts } from './types.js';

/**
 * The call of one retry attempt in its workspace. A stop of this call parks the attempt; the steer
 * continues it on the edits it already made. A call that throws settles its workspace first.
 */
export async function invokeRetryAttempt(
  opts: RetryStepOpts,
  workspace: AttemptWorkspace,
): Promise<{ state: WorkflowState; value: RetryInvokeResult; approvals: PreWriteApprovals }> {
  const { ctx, task, lastError, invokeRetry } = opts;
  let state = opts.state;
  let recordedSteerId: string | undefined;
  const approvals: PreWriteApprovals = { approvedFiles: [] };
  try {
    const loop = await withContinuationLoop<RetryInvokeResult>({
      ctx: {
        projectDir: workspace.projectDir,
        sessionId: ctx.sessionId,
        persistRef: { projectDir: ctx.projectDir, sessionId: ctx.sessionId },
        callbacks: ctx.callbacks,
        bus: ctx.bus,
        signal: ctx.signal,
        sinks: ctx.sinks,
      },
      state,
      step: { kind: 'brief', taskId: task.id, attempt: state.attempt },
      onStateChange: (next) => {
        state = next;
      },
      body: async ({ signal, partial, steerInput, steerId, recordOutput }) => {
        delete approvals.stop;
        if (steerInput !== undefined && steerId !== recordedSteerId) {
          state = recordSteerCorrection({ ...ctx, state, taskId: task.id, message: steerInput });
          recordedSteerId = steerId;
        }
        const changed = await changedDeclaredFiles(
          workspace.projectDir,
          task,
          ctx.taskStartSnapshot,
          ctx,
        );
        const continuation = briefContinuation({ changed, partial });
        const invoke = (attemptSignal: AbortSignal) =>
          invokeRetry({
            task,
            lastError,
            attempts: state.attempt,
            projectDir: workspace.projectDir,
            config: ctx.config,
            implementer: ctx.implementer,
            ...(ctx.implementerProfile !== undefined && {
              implementerProfile: ctx.implementerProfile,
            }),
            signal: attemptSignal,
            sandboxEnv: workspace.sandboxEnv,
            fileIgnoreProjectDir: ctx.projectDir,
            changeDetection: workspace.changeDetection,
            keptAtStart: workspace.keptAtStart,
            createdByThisTask: recordedApiCreatedPaths(ctx, task, workspace.projectDir),
            deliversAnswer: opts.deliversAnswer,
            ...(continuation !== undefined && { continuation }),
            recordOutput,
            writeGate: {
              approvals,
              approveWrite: (file) =>
                approveWrite({
                  wctx: ctx,
                  task,
                  state: rebaseOnPersistedWorkflowState(ctx, state),
                  approvals,
                  file,
                  signal: attemptSignal,
                }),
            },
            seat: { ref: ctx, state },
          });
        const attempt = await runSeatCall(
          {
            ref: ctx,
            state,
            seat: 'build',
            runner: ctx.config.implementer,
            config: ctx.config,
            profile: ctx.implementerProfile,
            signal,
            onStateChange: (next) => {
              state = next;
            },
          },
          async (attemptSignal) => {
            const value = await withBuildWriteScope({
              wctx: ctx,
              state,
              task,
              workspace,
              taskStartSnapshot: ctx.taskStartSnapshot,
              signal: attemptSignal,
              approvedFiles: approvals.approvedFiles,
              run: () => invoke(attemptSignal),
            });
            return approvals.stop === undefined
              ? implementerSeatAttempt(value, opts.retryFailureFallback)
              : { ok: true, value };
          },
        );
        return attempt.value;
      },
    });
    return { ...loop, approvals };
  } catch (err) {
    await settleThrownCall(workspace, ctx.signal, err);
    throw err;
  }
}
