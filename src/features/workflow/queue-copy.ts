import { CREW_SEAT_LABELS, type CrewSeatId } from '../../core/crew/identity.js';
import { getAvailableShortcutKey, type ShortcutContext } from '../../core/keybindings/registry.js';
import type { MessageTiming } from '../../core/queue/state.js';
import type { RunView } from '../../core/run-view/reduce.js';
import { lifecycleStore } from '../../stores/workflow/lifecycle/state.js';
import { runViewStore } from '../../stores/workflow/run-view.js';
import { pluralize } from '../../utils/pluralize.js';

export function queueCopy(input: {
  seat: CrewSeatId | null;
  taskId?: string | null | undefined;
  count?: number | undefined;
  steerable?: boolean | undefined;
  /** A stop is in progress: the send-now key is refused until the run parks. */
  stopping?: boolean | undefined;
  shortcutContext?: ShortcutContext | undefined;
  /** When BUILD reads the message on its brief. */
  timing?: MessageTiming | undefined;
  via?: 'mid-call' | undefined;
}) {
  const label = input.seat === null ? null : CREW_SEAT_LABELS[input.seat];
  const taskId = input.seat === 'build' ? input.taskId : null;
  const target = taskId ? `${label} on ${taskId}` : label;
  const count = input.count ?? 1;
  const shortByline = `${count} queued`;
  const timing = input.steerable
    ? 'read after this tool'
    : input.seat === 'build'
      ? input.timing === 'checks'
        ? 'read after its checks'
        : input.timing === 'starts'
          ? 'read when its call starts'
          : 'read when its call ends'
      : input.seat === 'review'
        ? 'read at its verdict call'
        : 'read at its next call';
  const byline = target === null ? shortByline : `${shortByline} for ${target}`;
  const sendNowKey =
    input.stopping || input.shortcutContext === undefined
      ? null
      : getAvailableShortcutKey('send-now', input.shortcutContext);
  const sendNowHint =
    sendNowKey === null ? '' : ` · ${sendNowKey} ${input.steerable ? 'interrupts' : 'sends now'}`;
  return {
    placeholder: target === null ? '' : `Message ${target} · ${timing}…`,
    byline,
    shortByline,
    summary: count === 0 ? 'Queue is empty' : byline,
    clearFeedback:
      count > 0
        ? `Cleared ${count} queued ${pluralize(count, 'message')}`
        : 'Queue is already empty',
    cleared: {
      label: 'Queue cleared',
      value: `${count} pending ${pluralize(count, 'message')} removed`,
    },
    feedback:
      target === null
        ? ''
        : input.steerable
          ? `Sent to ${target} · ${timing}${sendNowHint}`
          : `Queued for ${target}${sendNowHint}`,
    queued: { label: 'Queued', value: target === null ? undefined : `for ${target} · ${timing}` },
    delivered: {
      label: 'Delivered',
      value:
        target === null
          ? undefined
          : `${count > 1 ? `${count} messages ` : ''}${input.via === 'mid-call' ? 'mid-call ' : ''}to ${target}`,
    },
    imagesAsPaths: {
      label: 'Images',
      value: `${count} ${pluralize(count, 'image')} went to ${target} as paths · this seat takes no images`,
    },
  };
}

/** The queue copy of a run: the seat that reads a message typed now, and its brief. */
export function runQueueCopy(view: Pick<RunView, 'messageReader'>, count: number) {
  return queueCopy({ ...view.messageReader, count });
}

/** The queue copy of the run on screen. */
export function currentQueueCopy(count?: number) {
  return runQueueCopy(runViewStore.get(), count ?? lifecycleStore.get().queueDepth);
}
