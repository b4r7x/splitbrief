import { randomUUID } from 'node:crypto';
import type { CrewSeatId } from '../crew/identity.js';
import { selectBuildMessageBrief } from '../run-view/briefs.js';
import type { Phase } from '../schemas/enums.js';
import type { QueuedMessage } from '../schemas/workflow/queue.js';
import type { WorkflowState } from '../schemas/workflow/state.js';
import type { UserMessageInput } from '../types/user-input.js';
import { nowIso } from '../../utils/format/time.js';
import { phaseStage } from '../phases/rail.js';
import { isStopped } from '../state/selectors.js';

/** When BUILD reads a message: as its brief's next call starts, as the dispatched call ends, or after the brief's checks. */
export const MESSAGE_TIMINGS = ['starts', 'ends', 'checks'] as const;
export type MessageTiming = (typeof MESSAGE_TIMINGS)[number];

/** Who reads a message typed now. The engine publishes it as `queue_reader` and writes it on `message_queued`. */
export interface MessageReader {
  readonly seat: CrewSeatId | null;
  /** The brief BUILD reads the message on. */
  readonly taskId?: string;
  readonly timing?: MessageTiming;
}

/**
 * Who reads a message typed now, from the saved state alone: REVIEW while a task review is due
 * inside the build phase, as it reads every unread message at its verdict call, else the seat of
 * the phase's stage. Under REVIEW None no review reads it, so a due task review names BUILD while a
 * brief is left, and no seat reads a message after the last brief. BUILD reads it on the brief
 * `selectBuildMessageBrief` names: when the next call starts if the run is stopped, after its
 * checks while they run, or when its dispatched call ends. Otherwise, BUILD reads it when its
 * next call starts. With no brief left in a running pass, BUILD reads it when its call ends.
 */
export function messageReader(state: WorkflowState, reviewNone: boolean): MessageReader {
  const brief = selectBuildMessageBrief({
    tasks: state.tasks,
    currentTask: state.currentTaskIndex + 1,
  });
  const stage = phaseStage(state.phase);
  const seat = !reviewNone
    ? state.pendingScheduledReview !== undefined
      ? 'review'
      : stage
    : stage === 'review' || (stage === 'build' && brief === null)
      ? null
      : stage;
  if (seat !== 'build') return { seat };
  const timing = isStopped(state)
    ? 'starts'
    : state.phase === 'validating-task'
      ? 'checks'
      : brief === null || state.dispatchedTaskId === brief.id
        ? 'ends'
        : 'starts';
  return { seat, ...(brief !== null && { taskId: brief.id }), timing };
}

/** The decision as `queue_reader` and `message_queued` carry it: no seat is no `seat` field. */
export function messageReaderFields(
  reader: MessageReader,
): Omit<MessageReader, 'seat'> & { seat?: CrewSeatId } {
  const { seat, ...rest } = reader;
  return seat === null ? rest : { seat, ...rest };
}

export function sameMessageReader(a: MessageReader, b: MessageReader): boolean {
  return a.seat === b.seat && a.taskId === b.taskId && a.timing === b.timing;
}

/** A message the user sent, as the queue holds it until a seat reads it. */
export function queuedUserMessage(input: UserMessageInput, phase: Phase): QueuedMessage {
  return {
    id: randomUUID(),
    ...input,
    queuedAt: nowIso(),
    phase,
    deliveredViaNative: false,
    nativeDeliveryState: 'pending',
    origin: 'user-input',
  };
}

export function isQueuedMessagePendingDelivery(message: QueuedMessage): boolean {
  return (
    message.deliveredTo?.implementer === undefined &&
    !message.drainedAt &&
    !message.deliveredViaNative &&
    message.nativeDeliveryState === 'pending'
  );
}

export function isQueuedMessagePendingReviewer(message: QueuedMessage): boolean {
  return isQueuedMessagePendingDelivery(message) && message.deliveredTo?.reviewer === undefined;
}

export function isQueuedMessagePendingFirstDelivery(message: QueuedMessage): boolean {
  return (
    message.deliveredTo?.implementer === undefined &&
    message.deliveredTo?.reviewer === undefined &&
    !message.drainedAt &&
    !message.deliveredViaNative &&
    !message.deliveredMidCall &&
    message.nativeDeliveryState !== 'delivered'
  );
}

export function isQueuedMessageClearable(message: QueuedMessage): boolean {
  return isQueuedMessagePendingFirstDelivery(message);
}
