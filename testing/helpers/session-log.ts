import {
  createSessionLogAppender,
  toEngineEventEntry,
} from '../../src/core/sessions/log/writer.js';
import type { SessionRef } from '../../src/core/types/session-ref.js';

export function appendEngineEvent<TEvent extends { type: string; ts: number }>(
  ref: SessionRef,
  event: TEvent,
): void {
  createSessionLogAppender(ref)(toEngineEventEntry(event));
}
