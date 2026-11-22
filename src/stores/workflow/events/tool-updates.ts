import {
  isReviewCompletedEvent,
  isReviewFixStartedEvent,
  isTaskEndEvent,
  opensReview,
} from '../../../core/sections/events.js';
import type { EngineEvent, EngineEventOf } from '../../../engine/events/types.js';
import { isTerminalCallActivity } from './model-reports.js';
import { isTranscriptRowlessEvent } from './visibility.js';

type Activity = EngineEventOf<'runner_call_activity'>;

export interface CurrentToolUpdates {
  callId: string | null;
  indices: Map<string, number>;
}

export function isToolUpdate(event: EngineEvent): event is Activity & { stage: 'updated' } {
  return (
    event.type === 'runner_call_activity' &&
    event.stage === 'updated' &&
    event.activityId.startsWith(`${event.callId}:tool:`) &&
    !isTranscriptRowlessEvent(event)
  );
}

function closesToolUpdateBatch(event: EngineEvent, callId: string): boolean {
  if (
    event.type === 'workflow_started' ||
    event.type === 'workflow_resumed' ||
    event.type === 'workflow_cancelled' ||
    event.type === 'workflow_complete' ||
    event.type === 'turn_interrupted' ||
    (event.type === 'runner_call_completed' && event.callId === callId) ||
    (event.type === 'runner_call_activity' &&
      isTerminalCallActivity(event) &&
      event.callId === callId) ||
    isTaskEndEvent(event) ||
    opensReview(event) ||
    isReviewCompletedEvent(event) ||
    isReviewFixStartedEvent(event)
  )
    return true;
  if (isTranscriptRowlessEvent(event)) return false;
  return event.type !== 'runner_call_activity' || event.callId !== callId;
}

export function toolUpdateIndex(
  log: readonly EngineEvent[],
  event: Activity,
  updates?: CurrentToolUpdates,
): number {
  if (updates !== undefined)
    return updates.callId === event.callId ? (updates.indices.get(event.activityId) ?? -1) : -1;
  for (let i = log.length - 1; i >= 0; i -= 1) {
    const row = log[i];
    if (row === undefined) continue;
    if (closesToolUpdateBatch(row, event.callId)) break;
    if (
      row.type !== 'runner_call_activity' ||
      row.activityId !== event.activityId ||
      row.callId !== event.callId
    )
      continue;
    if (row.stage === 'completed') break;
    if (isToolUpdate(row)) return i;
  }
  return -1;
}

export function indexToolUpdate(
  updates: CurrentToolUpdates,
  event: EngineEvent,
  index: number,
): void {
  if (updates.callId !== null && closesToolUpdateBatch(event, updates.callId)) {
    updates.callId = null;
    updates.indices.clear();
  }
  if (isToolUpdate(event)) {
    updates.callId = event.callId;
    updates.indices.set(event.activityId, index);
  } else if (event.type === 'runner_call_activity' && event.stage === 'completed') {
    forgetToolUpdate(updates, event);
  }
}

export function forgetToolUpdate(
  updates: CurrentToolUpdates,
  event: Activity,
  index?: number,
): void {
  if (updates.callId !== event.callId) return;
  if (index !== undefined && updates.indices.get(event.activityId) !== index) return;
  updates.indices.delete(event.activityId);
}

export function retainHistoricalToolUpdate(previous: Activity, event: Activity): Activity {
  const detail = event.target === undefined && previous.target !== undefined ? previous : event;
  const redacted = previous.redacted || event.redacted;
  const rawAvailable = previous.rawAvailable || event.rawAvailable;
  if (
    previous.kind === detail.kind &&
    previous.label === detail.label &&
    previous.target === detail.target &&
    previous.description === detail.description &&
    previous.moreLines === detail.moreLines &&
    previous.redacted === redacted &&
    previous.rawAvailable === rawAvailable
  )
    return previous;

  return {
    ...previous,
    kind: detail.kind,
    label: detail.label,
    target: detail.target,
    description: detail.description,
    moreLines: detail.moreLines,
    redacted,
    rawAvailable,
  };
}
