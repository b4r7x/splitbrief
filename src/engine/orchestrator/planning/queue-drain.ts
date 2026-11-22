import { throwIfAborted } from '../../../utils/abort.js';
import { rebaseOnPersistedWorkflowState } from '../state-ops/head.js';
import type { SessionRef } from '../../../core/types/session-ref.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { QueuedMessage } from '../../../core/schemas/workflow/queue.js';
import type { EventBus } from '../../events/types.js';
import { drainQueue } from '../queue/drain.js';
import { formatDrainedMessages } from '../queue/prompt.js';
import { settleMidCallDeliveries } from '../queue/mid-call.js';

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
