import { error } from '../../../../utils/error.js';
import { isRecord, optionalString } from '../../../../utils/type-guards.js';
import type { CliProtocolEvent } from '../contract.js';

type CommandCodeTerminalEvent = Extract<CliProtocolEvent, { type: 'result' }>;

function protocolFailure(code: string, message: string): CommandCodeTerminalEvent {
  return {
    type: 'result',
    status: 'failed',
    text: '',
    nativeSessionId: null,
    error: { code, message },
    partial: false,
  };
}

function malformedRecord(): CommandCodeTerminalEvent {
  return protocolFailure('malformed-command-code-record', 'Command Code record is malformed');
}

type ToolUse = Extract<CliProtocolEvent, { type: 'tool-use' }>;

function parseEventRecord(
  event: Record<string, unknown>,
  pending: Map<string, ToolUse> | undefined,
): readonly CliProtocolEvent[] {
  const id = optionalString(event.toolCallId, { trim: true, nonEmpty: true }) ?? null;
  const name = optionalString(event.toolName, { trim: true, nonEmpty: true });
  // The queued event carries the input before the call runs, for the isolation guard.
  switch (event.type) {
    case 'tool_queued': {
      if (name === undefined) return [];
      const input = isRecord(event.input) ? event.input : {};
      const started: ToolUse = { type: 'tool-use', stage: 'started', id, name, input };
      if (id !== null) pending?.set(id, started);
      return [started];
    }
    case 'tool_completed': {
      if (id === null) return [];
      const started = pending?.get(id);
      pending?.delete(id);
      if (started === undefined || started.name !== name || event.isError === true) return [];
      const imageDelivered =
        name === 'read_file' &&
        Array.isArray(event.result) &&
        event.result.some(
          (block) =>
            isRecord(block) &&
            block.type === 'image' &&
            isRecord(block.source) &&
            block.source.type === 'base64' &&
            typeof block.source.data === 'string' &&
            block.source.data.length > 0,
        );
      return [{ ...started, stage: 'done', ...(imageDelivered && { output: { imageDelivered } }) }];
    }
    case 'tool_denied':
    case 'tool_errored':
    case 'tool_hook_blocked':
      if (id !== null) pending?.delete(id);
      return [];
    default:
      return [];
  }
}

function parseResultRecord(record: Record<string, unknown>): readonly CliProtocolEvent[] {
  const events: CliProtocolEvent[] = [];
  const sessionId = optionalString(record.sessionId, { trim: true, nonEmpty: true });
  if (sessionId !== undefined) events.push({ type: 'session', nativeSessionId: sessionId });

  if (optionalString(record.subtype, { trim: true, nonEmpty: true }) !== 'success') {
    // A failed frame carries its reason in `error` as a plain string and omits
    // `stopReason` entirely, so `error` has to be read first or the real cause
    // ("Not authenticated…") is replaced by the generic fallback.
    const stopReason = optionalString(record.stopReason, { trim: true, nonEmpty: true });
    const stopMessage =
      stopReason === 'max_turns' ? 'The tool reached its turn limit.' : stopReason;
    const message =
      optionalString(record.error, { trim: true, nonEmpty: true }) ??
      stopMessage ??
      optionalString(record.finalText, { trim: true, nonEmpty: true }) ??
      'Command Code result failed';
    events.push(protocolFailure('command-code-result-failed', message));
    return events;
  }

  events.push({
    type: 'result',
    status: 'completed',
    text: optionalString(record.finalText) ?? '',
    nativeSessionId: sessionId ?? null,
    error: null,
    partial: false,
  });
  return events;
}

function parseCommandCodeRecord(
  record: Record<string, unknown>,
  pending: Map<string, ToolUse> | undefined,
): readonly CliProtocolEvent[] {
  const type = optionalString(record.type, { trim: true, nonEmpty: true });
  if (type === undefined) return [malformedRecord()];

  switch (type) {
    case 'event':
      return isRecord(record.event) ? parseEventRecord(record.event, pending) : [];
    case 'result':
      return parseResultRecord(record);
    default:
      return [
        {
          type: 'warning',
          code: 'unknown-command-code-record',
          message: 'Unknown Command Code record',
        },
      ];
  }
}

export function commandCodeProtocolEvents(
  line: string,
  pending?: Map<string, ToolUse>,
): readonly CliProtocolEvent[] {
  if (line.trim().length === 0) return [];
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return [protocolFailure('malformed-command-code-json', 'Command Code emitted malformed JSON')];
  }
  if (!isRecord(value)) return [malformedRecord()];
  return parseCommandCodeRecord(value, pending);
}

export function createCommandCodeParser(): (line: string) => readonly CliProtocolEvent[] {
  const pending = new Map<string, ToolUse>();
  return (line) => commandCodeProtocolEvents(line, pending);
}

export function commandCodeTerminal(input: {
  events: readonly CliProtocolEvent[];
}): CommandCodeTerminalEvent {
  const terminal = input.events.findLast(
    (event): event is CommandCodeTerminalEvent => event.type === 'result',
  );
  if (terminal === undefined) {
    throw error(
      'command-code-protocol-failure',
      'Command Code output ended without a terminal result',
    );
  }
  const session = input.events.findLast(
    (event): event is Extract<CliProtocolEvent, { type: 'session' }> => event.type === 'session',
  );
  const nativeSessionId = session === undefined ? null : session.nativeSessionId;
  return terminal.nativeSessionId === null && nativeSessionId !== null
    ? { ...terminal, nativeSessionId }
    : terminal;
}
