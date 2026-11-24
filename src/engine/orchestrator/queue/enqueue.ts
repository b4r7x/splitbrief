import { isQueuePhase, isLivePhase } from '../../../core/phases/roles.js';
import { formatQueuedMessagePreview } from '../../../core/queue/preview.js';
import {
  isQueuedMessagePendingFirstDelivery,
  type MessageReader,
  messageReader,
  messageReaderFields,
  queuedUserMessage,
} from '../../../core/queue/state.js';
import { seatForRunningCall } from '../../../core/runners/seat-roles.js';
import { noWordsRefusal } from '../../../core/recovery/typed-words.js';
import type { QueuedMessage } from '../../../core/schemas/workflow/queue.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { resumeStep } from '../../../core/sessions/run/status.js';
import { transitionAndSave } from '../state-ops/transition.js';
import { readStateHead, rebaseOnSavedState } from '../state-ops/head.js';
import type { RunningCall } from '../../calls/steering.js';
import { recordUserMessage } from '../transcript/user-message.js';
import type { QueueSubmissionResult } from '../types.js';
import { type EnqueueUserMessageOptions, MAX_QUEUE_SIZE } from './types.js';

export function enqueueUserMessage({
  projectDir,
  sessionId,
  state,
  message: input,
  phase,
  bus,
  reviewNone,
  enforcePhasePolicy = true,
  attached = null,
}: EnqueueUserMessageOptions):
  | { state: WorkflowState; result: QueueSubmissionResult; message?: undefined }
  | {
      state: WorkflowState;
      result: QueueSubmissionResult;
      message: QueuedMessage;
      /** Who reads the accepted message. */
      reader: MessageReader;
      /** The running call that reads the accepted message mid-call. */
      call: RunningCall | null;
    } {
  const saved = readStateHead({ projectDir, sessionId })?.state;
  const base = rebaseOnSavedState(saved, state, { keepUnsaved: true });
  if (enforcePhasePolicy && !isQueuePhase(phase)) {
    return {
      state: base,
      result: {
        status: 'rejected',
        reason: 'phase-unavailable',
        message: 'The queue takes a message only while a run is live.',
      },
    };
  }

  // A refusal answers what the composer shows: the reader that the saved state names.
  if (
    enforcePhasePolicy &&
    messageReader(saved ?? base, reviewNone).seat === null &&
    isLivePhase(phase)
  ) {
    return {
      state: base,
      result: {
        status: 'rejected',
        reason: 'phase-unavailable',
        message: noWordsRefusal(resumeStep(base, reviewNone)),
      },
    };
  }

  const pending = base.messageQueue.filter(isQueuedMessagePendingFirstDelivery);
  if (pending.length >= MAX_QUEUE_SIZE) {
    return {
      state: base,
      result: {
        status: 'rejected',
        reason: 'queue-full',
        message: `Queue full (${MAX_QUEUE_SIZE} messages). Wait for the current phase to complete.`,
      },
    };
  }

  const message = queuedUserMessage(input, phase);
  const next = transitionAndSave({ projectDir, sessionId }, base, {
    type: 'ENQUEUE_USER_MSG',
    message,
  });
  // This save can carry a change the run had not saved yet: the row names the reader that the
  // state holding the message decides, as `queue_reader` publishes it for this save.
  const reader = messageReader(next, reviewNone);
  const { seat } = reader;
  const call =
    attached !== null && seat !== null && seatForRunningCall(attached) === seat ? attached : null;
  recordUserMessage({ projectDir, sessionId, bus, phase }, input, { queuedMessage: message });
  const preview = formatQueuedMessagePreview(message);
  bus.publish({
    type: 'message_queued',
    ts: Date.now(),
    phase: next.phase,
    id: message.id,
    ...messageReaderFields(reader),
    ...(call !== null && { steerable: true }),
    ...(preview.length > 0 && { preview }),
  });
  return {
    state: next,
    result: { status: 'accepted', messageId: message.id, ...(preview.length > 0 && { preview }) },
    message,
    reader,
    call,
  };
}
