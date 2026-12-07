import { redactSecrets } from '../../utils/redact/secrets.js';
import { sanitizeTerminalDiagnosticText } from '../../utils/display-text/diagnostic.js';
import { publicationRecord, type Publication } from '../../utils/display-text/publication.js';
import {
  continueRunCommand,
  formatResumeCommand,
  unconfirmedWorkspaceWritesMessage,
} from '../../core/recovery/resume-command.js';
import { parseShellCommand } from '../../utils/parse-shell-command.js';
import { RoutingReasonSchema } from '../../core/schemas/brief-execution.js';
import type { SessionLogEventEntry } from '../../core/schemas/session-log.js';
import { readSessionLogWithDiagnostics } from '../../core/sessions/log/reader.js';
import { movedProjectMessage } from '../../core/sessions/moved-project.js';
import { readRecordedProjectOrigin } from '../../core/sessions/run/record-io.js';
import type { SessionRef } from '../../core/types/session-ref.js';
import { isRecord, narrowRecord } from '../../utils/type-guards.js';
import { parseEngineEvent } from './schema.js';
import type { EngineEvent, EngineEventOf } from './types.js';

const RETIRED_ACCOUNTING_EVENTS = new Set(['cost_update', 'runner_call_usage']);

export interface RunReplayDiagnostics {
  total: number;
  skipped: number;
  unknownTypes: string[];
}

export interface RunReplay {
  events: EngineEvent[];
  diagnostics: RunReplayDiagnostics;
}

type MovedProjectReceipt = Readonly<{ current: string; previous: string; published: Publication }>;

export async function readRunEvents(
  ref: SessionRef,
  opts: { processWentAway?: boolean; projectOrigin?: string | undefined } = {},
): Promise<RunReplay> {
  const { entries, diagnostics: read } = await readSessionLogWithDiagnostics(ref);
  let movedMessage: MovedProjectReceipt | null | undefined;
  const resolveMovedMessage = () => {
    if (movedMessage !== undefined) return movedMessage;
    const origin = opts.projectOrigin ?? readRecordedProjectOrigin(ref);
    if (origin === undefined) {
      movedMessage = null;
      return null;
    }
    const published = movedProjectMessage(origin);
    const current = String(published);
    movedMessage = { current, previous: sanitizeTerminalDiagnosticText(current), published };
    return movedMessage;
  };

  const replayed: EngineEvent[] = [];
  const failedTypes: string[] = [];
  const parsedTypes = new Set<string>();
  const parsedEvents = entries.map((entry) =>
    entry.kind === 'event' ? engineEventFromLogEntry(entry) : null,
  );
  const pairedUserEvents = new Set<number>();
  let eventEntries = 0;
  let restoredMessages = 0;

  for (const [index, entry] of entries.entries()) {
    if (entry.kind === 'message' && entry.role === 'user') {
      // Message/event pairs are adjacent writes. Equal replies in later turns are distinct.
      const pairedIndex = [index - 1, index + 1].find((candidateIndex) => {
        const candidate = parsedEvents[candidateIndex];
        return (
          !pairedUserEvents.has(candidateIndex) &&
          candidate?.type === 'user_message' &&
          candidate.text === entry.text &&
          (entry.phase === undefined || candidate.phase === entry.phase)
        );
      });
      if (pairedIndex !== undefined) {
        pairedUserEvents.add(pairedIndex);
        continue;
      }
      const ts = entryTimestamp(entry.ts);
      if (ts !== null) {
        replayed.push({
          type: 'user_message',
          ts,
          phase: entry.phase ?? 'idle',
          text: entry.text,
          ...(entry.qa !== undefined && { qa: entry.qa }),
        });
        restoredMessages += 1;
      }
      continue;
    }
    if (entry.kind !== 'event' || RETIRED_ACCOUNTING_EVENTS.has(entry.type)) continue;
    eventEntries += 1;
    const event = parsedEvents[index];
    if (event === null || event === undefined) {
      if (!failedTypes.includes(entry.type)) failedTypes.push(entry.type);
      continue;
    }
    parsedTypes.add(entry.type);
    replayed.push(
      event.type === 'recovery_prompted'
        ? normalizeRecoveryCommand(ref, event)
        : event.type === 'recovery_action_failed' && event.gate !== undefined
          ? publicationRecord({
              ...event,
              message: unconfirmedWorkspaceWritesMessage(ref, event.gate),
            })
          : restoreMovedProjectPublication(event, resolveMovedMessage),
    );
  }

  const unknownTypes = failedTypes.filter((type) => !parsedTypes.has(type));
  const skipped = eventEntries - (replayed.length - restoredMessages);
  const diagnostics = {
    totalLines: read.totalLines,
    replayedEvents: replayed.length,
    skippedBlank: read.skippedBlank,
    skippedNonEvent: entries.length - eventEntries - restoredMessages,
    skippedMalformed: read.skippedMalformed + read.skippedInvalid,
    skippedUnknown: skipped,
    skippedOversized: read.skippedOversized,
  };

  const firstTs = replayed[0]?.ts ?? Date.now();
  const lastTs = replayed[replayed.length - 1]?.ts ?? firstTs;
  const replayedSpanMs = lastTs - firstTs;

  const started: EngineEventOf<'replay_started'> = {
    type: 'replay_started',
    ts: firstTs,
    phase: 'idle',
    totalEvents: replayed.length,
    diagnostics,
  };

  const complete: EngineEventOf<'replay_complete'> = {
    type: 'replay_complete',
    ts: lastTs,
    phase: 'idle',
    totalEvents: replayed.length,
    durationMs: replayedSpanMs,
    diagnostics,
    ...(opts.processWentAway === true && { processWentAway: true }),
  };

  return {
    events: [started, ...replayed, complete],
    diagnostics: { total: eventEntries, skipped, unknownTypes },
  };
}

function restoreMovedProjectPublication(
  event: EngineEvent,
  resolveMovedMessage: () => MovedProjectReceipt | null,
): EngineEvent {
  if (
    event.type !== 'error' &&
    event.type !== 'run_failed' &&
    event.type !== 'recovery_action_failed'
  ) {
    return event;
  }
  const expected = resolveMovedMessage();
  if (
    expected === null ||
    (event.message !== expected.current && event.message !== expected.previous)
  )
    return event;
  // Older Skip refusals recorded only the formatted message.
  if (
    event.type === 'recovery_action_failed' &&
    event.action === 'skip-current-task' &&
    event.code === undefined
  ) {
    return publicationRecord({
      ...event,
      code: 'isolation-project-moved',
      message: expected.published,
    });
  }
  return publicationRecord({ ...event, message: expected.published });
}

function normalizeRecoveryCommand(
  ref: SessionRef,
  event: EngineEventOf<'recovery_prompted'>,
): EngineEventOf<'recovery_prompted'> {
  const words = parseShellCommand(event.resumeCommand);
  const [, , , firstFlag, value, flag] = words;
  if (firstFlag === '--project') {
    const last = words.at(-1);
    const mode = last === '--plain' || last === '--json' ? last : undefined;
    const command = continueRunCommand(ref, flag === '--action' ? words[6] : undefined, mode);
    const expected = parseShellCommand(String(command));
    const sameRun =
      words.length === expected.length &&
      words.every(
        (word, index) =>
          word === expected[index] || (index === 4 && word === redactSecrets(ref.projectDir)),
      );
    // Old journals can hold a different shell spelling or an already masked operand.
    return sameRun ? publicationRecord({ ...event, resumeCommand: command }) : event;
  }
  const mode = flag === '--plain' ? '--plain' : '--json';
  const resumeCommand =
    event.issue !== undefined
      ? formatResumeCommand(ref, event.issue, mode)
      : continueRunCommand(
          ref,
          firstFlag === '--action' ? value : undefined,
          firstFlag === '--action' ? mode : undefined,
        );
  return publicationRecord({ ...event, resumeCommand });
}

export function normalizeLoggedTaskRouting(entry: SessionLogEventEntry): SessionLogEventEntry {
  if (entry.type !== 'task_started' && entry.type !== 'task_tokens') return entry;
  const {
    estimatedTokens: _estimated,
    untruncatedEstimatedTokens: _untruncated,
    contextLength: _limit,
    ...data
  } = narrowRecord(entry.data) ?? {};
  if (typeof data.routingReason === 'string') {
    data.routingReason = RoutingReasonSchema.parse(data.routingReason);
  }
  return {
    ...entry,
    type: entry.type === 'task_tokens' ? 'task_settled' : entry.type,
    data,
  };
}

/** One logged line read back as the event that wrote it, timestamp quirks included. */
export function engineEventFromLogEntry(logged: SessionLogEventEntry): EngineEvent | null {
  const entry = normalizeLoggedTaskRouting(logged);
  if (RETIRED_ACCOUNTING_EVENTS.has(entry.type)) return null;
  const ts = entryTimestamp(entry.ts);
  if (ts === null) return null;
  const data = isRecord(entry.data) ? { ...entry.data } : {};
  if (entry.type.startsWith('runner_call_')) {
    delete data.usageBoundary;
    const identity = narrowRecord(data.invocationIdentity);
    if (identity !== null && identity.version === 1) {
      const { billing: _billing, ...invocationIdentity } = identity;
      data.invocationIdentity = invocationIdentity;
    }
    if (entry.type === 'runner_call_completed' || entry.type === 'runner_call_error') {
      delete data.usage;
    }
  }
  return parseEngineEvent({
    ...data,
    type: entry.type,
    ts,
    ...(entry.phase !== undefined && { phase: entry.phase }),
    ...(entry.taskId !== undefined && { taskId: entry.taskId }),
  });
}

// The log timestamp schema still accepts the epoch-millisecond numbers older logs wrote,
// stringified on read; Date.parse rejects those, so fall back to the numeric reading.
export function entryTimestamp(ts: string): number | null {
  if (ts.trim().length === 0) return null;
  const parsed = Date.parse(ts);
  if (!Number.isNaN(parsed)) return parsed;
  const numeric = Number(ts);
  return Number.isFinite(numeric) ? numeric : null;
}
