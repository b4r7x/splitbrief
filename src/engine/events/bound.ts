import { carryPublications } from '../../utils/display-text/publication.js';
import { boundConsumerPayload, type CallConsumerContext } from '../../core/payload-bounds.js';
import { EngineEventSchema } from './schema.js';
import { eventPhase } from '../../core/phases/of-event.js';
import type { EngineEvent, EngineEventOf } from './types.js';
import { isRecord } from '../../utils/type-guards.js';

export function boundEngineEventForConsumer(
  event: EngineEvent,
  context: CallConsumerContext,
): EngineEvent {
  const bounded = boundConsumerPayload({ context, payload: event });
  if (bounded.oversized) {
    return boundsWarning(
      event,
      `Omitted oversized ${event.type} event exceeding ${bounded.maxBytes} bytes`,
    );
  }

  const payload = normalizeBoundedEventPayload(event, bounded);
  const parsed = EngineEventSchema.safeParse(payload);
  if (parsed.success && isRecord(payload)) return carryPublications(payload, parsed.data);

  return boundsWarning(event, `Omitted invalid ${event.type} event`);
}

function normalizeBoundedEventPayload(
  event: EngineEvent,
  bounded: ReturnType<typeof boundConsumerPayload>,
): unknown {
  if (event.type === 'runner_call_activity' && bounded.redacted && isRecord(bounded.payload)) {
    return { ...bounded.payload, redacted: true };
  }
  return bounded.payload;
}

function boundsWarning(event: EngineEvent, message: string): EngineEventOf<'warning'> {
  return {
    type: 'warning',
    ts: event.ts,
    phase: eventPhase(event) ?? 'idle',
    category: 'payload-bounds',
    code: 'payload_omitted',
    message,
  };
}
