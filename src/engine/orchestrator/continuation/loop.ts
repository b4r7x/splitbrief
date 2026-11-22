import { randomUUID } from 'node:crypto';
import type { StepRef } from '../../../core/schemas/run-step.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { UserMessageInput } from '../../../core/types/user-input.js';
import { processError } from '../../../lib/process/errors.js';
import { throwIfAborted } from '../../../utils/abort.js';
import type { EventBus } from '../../events/types.js';
import { workflowCancelledReasonFromSignal } from '../../events/workflow-cancel.js';
import { withPerCallAbort } from '../cancellable-call.js';
import { formatMessageInput } from '../queue/prompt.js';
import { parkStep } from '../state-ops/halts.js';
import { rebaseOnPersistedWorkflowState } from '../state-ops/head.js';
import { transitionAndSave } from '../state-ops/transition.js';
import { recordUserMessage } from '../transcript/user-message.js';
import type { OrchestratorCallbacks, WorkflowSinks } from '../types.js';
import type { ContinuationSeed } from './holder.js';

export interface ContinuationLoopCtx {
  projectDir: string;
  sessionId: string;
  /** When execution cwd differs from the real session tree, persist transitions here. */
  persistRef?: { projectDir: string; sessionId: string } | undefined;
  callbacks: OrchestratorCallbacks;
  bus: EventBus;
  signal?: AbortSignal | undefined;
  sinks: WorkflowSinks;
}

export interface ContinuationLoopBodyArgs {
  signal: AbortSignal;
  /** Output the interrupted attempt produced; absent on a first, uninterrupted attempt. */
  partial: string | undefined;
  /** The latest instruction the operator supplied for this step. */
  steer: string | undefined;
  steerInput: UserMessageInput | undefined;
  /** The transcript entry for a steer recorded by this loop. */
  steerId?: string | undefined;
  recordOutput: (text: string) => void;
}

export interface WithContinuationLoopOpts<T> {
  ctx: ContinuationLoopCtx;
  state: WorkflowState;
  /** The step this loop is running, recorded on the state while the call is parked. */
  step: StepRef;
  /**
   * A continuation this loop inherits rather than produces: the partial a killed
   * process left on disk, the steer that restarted the run, and whether a cut brief
   * continues in its kept workspace. Supplies context for the first attempt.
   */
  seed?: ContinuationSeed | undefined;
  onStateChange?: ((s: WorkflowState) => void) | undefined;
  body: (args: ContinuationLoopBodyArgs) => Promise<T>;
}

/**
 * The words the operator sent into a cut call are the user turn they are:
 * recorded once in the transcript and the session log. They still travel on as
 * the steer the retried call composes into its own prompt.
 */
export function recordSteer(
  ctx: Pick<ContinuationLoopCtx, 'projectDir' | 'sessionId' | 'persistRef' | 'bus'>,
  phase: WorkflowState['phase'],
  message: UserMessageInput | undefined,
  id?: string,
): string | undefined {
  if (message === undefined || message.text.trim() === '') return undefined;
  const messageId = id ?? randomUUID();
  recordUserMessage({ ...(ctx.persistRef ?? ctx), bus: ctx.bus, phase }, message, { messageId });
  return messageId;
}

export async function withContinuationLoop<T>(
  opts: WithContinuationLoopOpts<T>,
): Promise<{ state: WorkflowState; value: T }> {
  const { ctx, step, onStateChange, body } = opts;
  const { projectDir, sessionId, callbacks, sinks, bus } = ctx;
  const persistRef = ctx.persistRef ?? { projectDir, sessionId };
  let state = opts.state;
  // A kept workspace names a cut attempt even when it printed nothing, with or without a steer.
  let partial = opts.seed?.partial ?? (opts.seed?.keepWorkspace === true ? '' : undefined);
  let steer =
    opts.seed?.steer === undefined
      ? undefined
      : { message: opts.seed.steer, id: opts.seed.steerId };
  let partialOutput = '';

  const applyState = (next: WorkflowState) => {
    state = next;
    onStateChange?.(next);
  };

  const recordOutput = (text: string) => {
    partialOutput += text;
  };

  const parkCall = async (current: WorkflowState, source: 'user' | 'watchdog') => {
    const parked = await parkStep({ ...persistRef, codeDir: projectDir, bus }, current, {
      step,
      source,
      cut: 'mid-step',
      steer,
    });
    applyState(parked.state);
    return parked.kept;
  };

  const continueAfterAbort = async (
    onContinuationNeeded: NonNullable<OrchestratorCallbacks['onContinuationNeeded']>,
    source: 'user' | 'watchdog',
  ): Promise<void> => {
    const kept = await parkCall(rebaseOnPersistedWorkflowState(persistRef, state), source);
    const userText = await onContinuationNeeded(partialOutput, 'mid-step', kept);
    throwIfAborted(ctx.signal);
    applyState(transitionAndSave(persistRef, state, { type: 'CONTINUE_STEP' }));
    const nextSteerId = recordSteer(ctx, state.phase, userText);
    if (userText !== undefined && nextSteerId !== undefined) {
      steer = { message: userText, id: nextSteerId };
    }
    applyState(rebaseOnPersistedWorkflowState(persistRef, state));
  };

  while (true) {
    if (sinks.consumeBoundaryInterrupt?.()) {
      if (!callbacks.onContinuationNeeded) continue;
      await continueAfterAbort(callbacks.onContinuationNeeded, 'user');
    }
    partialOutput = '';

    let bodySignal: AbortSignal | undefined;
    const interruptedThisCall = () => bodySignal?.aborted === true && ctx.signal?.aborted !== true;

    let attempt: T;
    try {
      attempt = await withPerCallAbort({
        sinks,
        signal: ctx.signal,
        run: (signal) => {
          bodySignal = signal;
          return body({
            signal,
            partial,
            steer: steer === undefined ? undefined : formatMessageInput(steer.message),
            steerInput: steer?.message,
            steerId: steer?.id,
            recordOutput,
          });
        },
      });
    } catch (err) {
      if (
        (interruptedThisCall() || processError.isIdleTimeout(err)) &&
        !ctx.signal?.aborted &&
        callbacks.onContinuationNeeded
      ) {
        await continueAfterAbort(
          callbacks.onContinuationNeeded,
          interruptedThisCall() ? 'user' : 'watchdog',
        );
        partial = partialOutput;
        continue;
      }

      throw err;
    } finally {
      if (
        steer !== undefined &&
        ctx.signal?.aborted &&
        workflowCancelledReasonFromSignal(ctx.signal) === undefined
      ) {
        const current = rebaseOnPersistedWorkflowState(persistRef, state);
        if (
          current.interruptedStep === undefined &&
          current.closed === undefined &&
          current.pendingRecovery === undefined
        ) {
          await parkCall(current, 'user');
        }
      }
    }

    if (interruptedThisCall() && callbacks.onContinuationNeeded) {
      await continueAfterAbort(callbacks.onContinuationNeeded, 'user');
      partial = partialOutput;
      continue;
    }

    return { state, value: attempt };
  }
}
