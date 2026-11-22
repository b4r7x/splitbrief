import { readSessionLog } from '../../../core/sessions/log/reader.js';
import { throwIfAborted } from '../../../utils/abort.js';
import { rebaseOnPersistedWorkflowState } from '../state-ops/head.js';
import type { SessionRef } from '../../../core/types/session-ref.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { QueuedMessage } from '../../../core/schemas/workflow/queue.js';
import type { EventBus } from '../../events/types.js';
import { engineEventFromLogEntry } from '../../events/replay.js';
import { drainQueue } from '../queue/drain.js';
import { formatDrainedMessages } from '../queue/prompt.js';
import { settleMidCallDeliveries } from '../queue/mid-call.js';
import { readStoredQueuedMessage } from '../transcript/rebuild.js';

/** A message queued before compilation can still be drained by the next plan. */
export async function queueIdsBeforeLastPlan(
  ref: SessionRef,
  queue: readonly QueuedMessage[],
): Promise<ReadonlySet<string>> {
  const seen = new Set<string>();
  let earlier = new Set<string>();
  for await (const entry of readSessionLog(ref)) {
    if (entry.kind === 'message') {
      const queued = readStoredQueuedMessage(entry, queue);
      if (queued !== undefined) seen.add(queued.id);
    } else if (entry.kind === 'event' && entry.type === 'plan_compiled') {
      earlier = new Set(seen);
    } else if (entry.kind === 'event' && entry.type === 'queue_drained') {
      const delivery = engineEventFromLogEntry(entry);
      if (delivery?.type !== 'queue_drained' || delivery.seat !== 'plan') continue;
      for (const id of delivery.ids ?? []) {
        seen.add(id);
        earlier.delete(id);
      }
    }
  }
  return earlier;
}

export async function settlePlanningDeliveries(
  ref: SessionRef,
  state: WorkflowState,
  signal: AbortSignal | undefined,
): Promise<WorkflowState> {
  await settleMidCallDeliveries(ref);
  throwIfAborted(signal);
  return rebaseOnPersistedWorkflowState(ref, state, { keepUnsaved: true });
}

export async function drainAndFormat(
  projectDir: string,
  sessionId: string,
  state: WorkflowState,
  bus: EventBus,
  signal?: AbortSignal | undefined,
): Promise<{ state: WorkflowState; prefix: string; messages: QueuedMessage[] }> {
  const ref = { projectDir, sessionId };
  const latest = await settlePlanningDeliveries(ref, state, signal);
  const drain = drainQueue({ ...ref, state: latest, bus, seat: 'plan' });
  return {
    state: drain.state,
    prefix: formatPlanMessages(drain.messages),
    messages: drain.messages,
  };
}

export function formatPlanMessages(messages: readonly QueuedMessage[]): string {
  return formatDrainedMessages(messages, 'references');
}
