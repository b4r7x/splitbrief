import type { EngineEvent } from '../../../engine/events/types.js';
import { carryPublications } from '../../../utils/display-text/publication.js';

interface TranscriptPosition {
  occurrence: number;
  updateOrder?: number;
}

const positions = new WeakMap<EngineEvent, TranscriptPosition>();

export function transcriptOccurrence(event: EngineEvent): number | undefined {
  return positions.get(event)?.occurrence;
}

export function transcriptUpdateOrder(event: EngineEvent): number | undefined {
  return positions.get(event)?.updateOrder;
}

function withTranscriptPosition(event: EngineEvent, position: TranscriptPosition): EngineEvent {
  const row = carryPublications(event, { ...event });
  positions.set(row, position);
  return row;
}

export function identifyFoldEvent(event: EngineEvent, occurrence: number): EngineEvent {
  switch (event.type) {
    case 'runner_call_activity':
    case 'full_suite':
    case 'implementer_generate_done':
    case 'implementer_generate_failed':
    case 'recovery_prompted':
    case 'recovery_action_selected':
    case 'recovery_resolved':
      return withTranscriptPosition(event, { occurrence });
    case 'warning':
      return event.checkout === undefined ? event : withTranscriptPosition(event, { occurrence });
    default:
      return event;
  }
}

export function replaceTranscriptRow(
  log: EngineEvent[],
  index: number,
  event: EngineEvent,
  updateOrder?: number,
): void {
  const row = log[index];
  const position = row === undefined ? undefined : positions.get(row);
  log[index] =
    position === undefined
      ? event
      : withTranscriptPosition(
          event,
          updateOrder === undefined ? position : { ...position, updateOrder },
        );
}
