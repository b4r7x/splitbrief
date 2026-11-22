import { planningMutationError } from '../../planners/mutation-error.js';
import { haltForPlanningMutation } from '../planning/halt.js';
import type { Phase } from '../../../core/schemas/enums.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { QueuedMessage } from '../../../core/schemas/workflow/queue.js';
import { seatForRunningCall } from '../../../core/runners/seat-roles.js';
import type { Planner } from '../../planners/types.js';
import type { UserMessageInput } from '../../../core/types/user-input.js';
import { dispatchNativeInjection } from './native-injection.js';
import { warnError } from '../../../lib/warn.js';
import { createWriteSequencer, type WriteSequencer } from '../../../utils/serial-executor.js';
import { messageSeat } from '../../../core/queue/state.js';
import { resolveReviewCadence } from '../../../core/config/runtime/resolve.js';
import type { QueueSubmissionResult, WorkflowContext } from '../types.js';
import { claimQueuedMessage } from './drain.js';
import { deliverMidCall } from './delivery.js';
import { trackMidCallDelivery } from './mid-call.js';
import type { QueueHandlerContext } from './types.js';
import { enqueueUserMessage } from './enqueue.js';

export function createQueueHandler(
  opts: QueueHandlerContext &
    Pick<WorkflowContext, 'config' | 'modelCache'> & {
      planner: Planner;
      workspaceDir?: string | undefined;
      serialize: WriteSequencer;
      signal?: AbortSignal | undefined;
      onPlanningHalted?: ((err: Error) => void) | undefined;
    },
): (message: UserMessageInput, phase: Phase) => Promise<QueueSubmissionResult> {
  const { projectDir, sessionId, getState, setState, bus, planner, serialize, signal, steering } =
    opts;
  const ref = { projectDir, sessionId };
  const serializeNative = createWriteSequencer();
  const reviewNone = resolveReviewCadence(opts.config) === 'none';
  return async (message: UserMessageInput, phase: Phase) => {
    const attached = steering?.current() ?? null;
    const current = getState();
    const seat = messageSeat(
      phase,
      current?.pendingScheduledReview !== undefined,
      reviewNone,
      current?.tasks[current.currentTaskIndex] !== undefined,
    );
    const call =
      attached !== null && seat !== null && seatForRunningCall(attached) === seat ? attached : null;
    const pendingDelivery =
      call === null && seat !== 'plan' ? undefined : Promise.withResolvers<void>();
    try {
      const submitted = await serialize(
        (): {
          result: QueueSubmissionResult;
          message?: QueuedMessage | undefined;
          state?: WorkflowState | undefined;
        } => {
          const state = getState();
          if (!state) {
            return {
              result: {
                status: 'rejected',
                reason: 'phase-unavailable',
                message: 'Cannot queue message: no active workflow.',
              } satisfies QueueSubmissionResult,
            };
          }

          const result = enqueueUserMessage({
            projectDir,
            sessionId,
            state,
            message,
            phase,
            bus,
            reviewNone,
            ...(call !== null && { steerable: true }),
          });
          if (pendingDelivery !== undefined && result.message !== undefined) {
            if (call !== null) claimQueuedMessage(ref, result.message.id, 'mid-call');
            trackMidCallDelivery(ref, result.message.id, pendingDelivery.promise);
          }
          setState(result.state);
          return { result: result.result, message: result.message, state: result.state };
        },
      );
      if (submitted.result.status === 'accepted' && submitted.message && submitted.state) {
        const enqueuedState = submitted.state;
        const enqueuedMessage = submitted.message;
        const inject = () =>
          serializeNative(async () => {
            try {
              await dispatchNativeInjection({
                message: enqueuedMessage,
                planner,
                projectDir,
                workspaceDir: opts.workspaceDir,
                sessionId,
                getState: () => getState() ?? enqueuedState,
                setState,
                bus,
                ...(signal !== undefined && { signal }),
              });
            } catch (err) {
              if (!planningMutationError.isUnexpectedMutations(err)) throw err;
              const halted = await haltForPlanningMutation(opts, getState() ?? enqueuedState, err);
              setState(halted);
              if (halted.closed === undefined) opts.onPlanningHalted?.(err);
            }
          });
        if (call === null) {
          if (pendingDelivery !== undefined)
            void inject().then(pendingDelivery.resolve, pendingDelivery.reject);
        } else if (pendingDelivery !== undefined) {
          void deliverMidCall({
            ref,
            call,
            seat,
            message: enqueuedMessage,
            plannerSupportsImages: planner.capabilities.supportsImages,
            enqueuedState,
            getState,
            setState,
            bus,
            config: opts.config,
            modelCache: opts.modelCache,
            serialize,
            inject,
          }).then(pendingDelivery.resolve, pendingDelivery.reject);
        }
      }
      return submitted.result;
    } catch (err) {
      pendingDelivery?.resolve();
      warnError('Could not queue your message', err);
      return {
        status: 'rejected',
        reason: 'failed',
        message: 'Cannot queue message: workflow queue failed.',
      };
    }
  };
}
