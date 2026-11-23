import { objectEnd } from '../extract-json.js';
import type { SeatFailureInput } from './classify.js';
import { maskJsonRetryAfter } from './retry-after.js';
import {
  hasRateLimitStatus,
  isUsageLimitDiagnostic,
  withoutInvalidRetryAfter,
} from './usage-limit.js';

const ORDINAL_DAY = /(\d{1,2})(?:st|nd|rd|th)/i;
const TRY_AGAIN_AT =
  /try again at ([a-z]{3,9}\.? \d{1,2}(?:st|nd|rd|th)?,? \d{4},? \d{1,2}:\d{2}\s?(?:am|pm)?)/i;
const TRY_AGAIN_AT_BARE_CLOCK = /try again at (\d{1,2}):(\d{2})\s?(am|pm)/i;
const TRY_AGAIN_IN_SECONDS = /try again in ([\d.]+)\s*s(?:econds?)?\b/gi;
const TRY_AGAIN_IN_PARTS =
  /try again in (?:(\d+) days?)?\s*(?:(\d+) hours?)?\s*(?:(\d+) minutes?)?/gi;
const RESETS_IN_COMPACT = /resets in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?(?![\w:])/gi;
const RETRY_AFTER_SECONDS = /retry-after:\s*(\d+(?:\.\d+)?)\s*(?:s(?:ec(?:onds?)?)?)?(?![\w:])/gi;
const RETRY_AFTER_HTTP_DATE =
  /retry-after:\s*([a-z]{3},\s*\d{1,2}\s+[a-z]{3}\s+\d{4}\s+\d{1,2}:\d{2}:\d{2}\s+gmt)/gi;
const STATEMENT_END = /(?<=[.!?])[ \t]+|\r?\n/;
const ADVICE = /^\s*(?:try again|please|upgrade|resets in|the server sent)\b/i;
const FAILURE = /\b(?:fail(?:ed|ing|s|ure)?|errors?|unavailable|missing)\b/i;
const REQUEST_OR_PROCESS_FAILURE =
  /(?:the\s+)?(?:(?:[\w.-]+\s+)?(?:request|command|process|tool)\s+(?:failed|error)\b|[\w.-]+(?:\s+(?:command|process))?\s+exited\b)(?:\s+with\s+(?:an?\s+)?(?:(?:error|exit)\s+)?(?:code\s+-?\d+|error\b))?/;
const FAILURE_WITHOUT_SUBJECT =
  /(?:an?\s+)?(?:(?:error|failure)(?:\s+occurred)?|failed)[\s.!?;,:(]*$/;
const GENERIC_FAILURE = new RegExp(
  `^\\s*(?:error:\\s*)?(?:${REQUEST_OR_PROCESS_FAILURE.source}|${FAILURE_WITHOUT_SUBJECT.source})?`,
  'i',
);
const JSON_STATUS_429 = /"status(?:code)?"\s*:\s*429\s*[,}]/i;
const JSON_RETRY_SECONDS = /(?<!\\)"retry-after"\s*:\s*(?:"(\d+)"|(\d+))\s*[,}]/i;
const LIMIT_EPOCH = /limit reached\|(\d{10,13})\b/i;
const RESETS_AT =
  /resets (?:at )?(?:(sun|mon|tue|wed|thu|fri|sat)[a-z]* )?(\d{1,2})(?::(\d{2}))?\s?(am|pm)(?:\s*\(([A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+|UTC|GMT)\))?/i;
const PROVIDER_CLOCK = /(?:^|[.!?;]\s+)(?:your\s+)?(?:daily\s+)?(?:limit|quota)\s+(?=resets\b)/i;
const LIMIT_CLAUSE_CLOCK = /\blimit\s+·\s+(?=resets\b)/i;

const WEEKDAYS: readonly string[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function weekdayIndex(name: string): number | null {
  const index = WEEKDAYS.indexOf(name);
  return index === -1 ? null : index;
}

function readNumericPart(
  parts: readonly Intl.DateTimeFormatPart[],
  type: Intl.DateTimeFormatPartTypes,
): number {
  const part = parts.find((candidate) => candidate.type === type);
  return part === undefined ? Number.NaN : Number.parseInt(part.value, 10);
}

function parseEpoch(text: string): Date | null {
  const match = LIMIT_EPOCH.exec(text);
  if (match?.[1] === undefined) return null;
  const raw = Number.parseInt(match[1], 10);
  return new Date(match[1].length >= 13 ? raw : raw * 1000);
}

function parseTryAgainAt(text: string): Date | null {
  const match = TRY_AGAIN_AT.exec(text);
  if (match?.[1] === undefined) return null;
  const parsed = new Date(match[1].replace(ORDINAL_DAY, '$1'));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function parseTryAgainAtBareClock(text: string, now: Date): Date | null {
  const match = TRY_AGAIN_AT_BARE_CLOCK.exec(text);
  if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) {
    return null;
  }
  let hour = Number.parseInt(match[1], 10) % 12;
  if (match[3].toLowerCase() === 'pm') hour += 12;
  const minute = Number.parseInt(match[2], 10);
  const candidate = new Date(now);
  candidate.setHours(hour, minute, 0, 0);
  if (candidate.getTime() <= now.getTime()) {
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate;
}

/**
 * The wall-clock instant `hour:minute` names inside an IANA zone, resolved by
 * measuring that zone's offset at a first guess and correcting once — enough
 * for every offset except the ambiguous hour of a DST fall-back, where the
 * later of the two readings wins. Returns null for a zone the runtime does
 * not know, so an unparseable suffix degrades to the local reading.
 */
function zoneOffsetMs(zone: string, at: Date): number | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(at);
    const asUtc = Date.UTC(
      readNumericPart(parts, 'year'),
      readNumericPart(parts, 'month') - 1,
      readNumericPart(parts, 'day'),
      readNumericPart(parts, 'hour') % 24,
      readNumericPart(parts, 'minute'),
      readNumericPart(parts, 'second'),
    );
    return Number.isNaN(asUtc) ? null : asUtc - at.getTime();
  } catch {
    return null;
  }
}

function zonedDayParts(
  zone: string,
  at: Date,
): { year: number; month: number; day: number } | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(at);
    const year = readNumericPart(parts, 'year');
    const month = readNumericPart(parts, 'month');
    const day = readNumericPart(parts, 'day');
    if (Number.isNaN(year) || Number.isNaN(month) || Number.isNaN(day)) return null;
    return { year, month, day };
  } catch {
    return null;
  }
}

function nextZonedClock(
  zone: string,
  now: Date,
  hour: number,
  minute: number,
  dayOffset: number,
  wrapDays: number,
): Date | null {
  const today = zonedDayParts(zone, now);
  if (today === null) return null;
  const resolve = (offsetDays: number): Date | null => {
    const naive = Date.UTC(today.year, today.month - 1, today.day + offsetDays, hour, minute);
    const firstOffset = zoneOffsetMs(zone, new Date(naive));
    if (firstOffset === null) return null;
    const corrected = zoneOffsetMs(zone, new Date(naive - firstOffset));
    return new Date(naive - (corrected ?? firstOffset));
  };
  const candidate = resolve(dayOffset);
  if (candidate === null) return null;
  if (dayOffset === 0 && candidate.getTime() <= now.getTime()) return resolve(wrapDays);
  return candidate;
}

type DelaySource = { kind: 'text' | 'response'; match: RegExpMatchArray } | { kind: 'record' };

function namesLimit(text: string): boolean {
  return isUsageLimitDiagnostic(text) || hasRateLimitStatus(text);
}

/**
 * Whether a delay is the limit's. In prose, the nearest statement at or before
 * the delay that names a failure decides: the limit owns the delay, another
 * failure takes it. Advice, progress, an "Error:" label, a failure with no
 * subject ("An error occurred.") and a restatement of the failed request or
 * process ("The request failed.", "Error: claude exited with code 1") name no
 * other subject and are skipped, so a header line stays with the 429 status
 * line above it.
 */
function delayBelongsToDiagnostic(text: string, source: DelaySource): boolean {
  if (source.kind === 'response') return source.match[0] === text;
  if (source.kind === 'record') {
    const record = maskJsonRetryAfter(text);
    return isUsageLimitDiagnostic(record) || JSON_STATUS_429.test(record);
  }
  if (!namesLimit(text)) return true;

  const statements = text
    .slice(0, source.match.index ?? 0)
    .split(STATEMENT_END)
    .reverse();
  for (const statement of statements) {
    if (namesLimit(statement)) return true;
    if (!ADVICE.test(statement) && FAILURE.test(statement.replace(GENERIC_FAILURE, ''))) {
      return false;
    }
  }
  return true;
}

function firstOwnedDelay(
  text: string,
  pattern: RegExp,
  kind: 'text' | 'response' = 'text',
): RegExpMatchArray | undefined {
  for (const match of text.matchAll(pattern)) {
    if (
      (match[1] ?? match[2] ?? match[3]) !== undefined &&
      delayBelongsToDiagnostic(text, { kind, match })
    ) {
      return match;
    }
  }
  return undefined;
}

function parseRetryAfter(text: string, now: Date, kind: 'text' | 'response'): Date | null {
  const httpDate = firstOwnedDelay(text, RETRY_AFTER_HTTP_DATE, kind);
  if (httpDate?.[1] !== undefined) {
    const parsed = new Date(httpDate[1]);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  const proseSeconds = kind === 'text' ? firstOwnedDelay(text, TRY_AGAIN_IN_SECONDS) : undefined;
  const seconds = proseSeconds ?? firstOwnedDelay(text, RETRY_AFTER_SECONDS, kind);
  return delayFromSeconds(seconds?.[1], now);
}

function delayFromSeconds(seconds: string | undefined, now: Date): Date | null {
  if (seconds === undefined) return null;
  const reset = new Date(now.getTime() + Math.ceil(Number.parseFloat(seconds) * 1000));
  return Number.isNaN(reset.getTime()) ? null : reset;
}

function parseRelative(text: string, now: Date): Date | null {
  const retryAt = parseRetryAfter(text, now, 'text');
  if (retryAt !== null) return retryAt;
  const compact = firstOwnedDelay(text, RESETS_IN_COMPACT);
  if (compact !== undefined) {
    const hours = compact[1] === undefined ? 0 : Number.parseInt(compact[1], 10);
    const minutes = compact[2] === undefined ? 0 : Number.parseInt(compact[2], 10);
    const seconds = compact[3] === undefined ? 0 : Number.parseInt(compact[3], 10);
    return new Date(now.getTime() + ((hours * 60 + minutes) * 60 + seconds) * 1000);
  }
  const parts = firstOwnedDelay(text, TRY_AGAIN_IN_PARTS);
  if (parts === undefined) return null;
  const days = parts[1] === undefined ? 0 : Number.parseInt(parts[1], 10);
  const hours = parts[2] === undefined ? 0 : Number.parseInt(parts[2], 10);
  const minutes = parts[3] === undefined ? 0 : Number.parseInt(parts[3], 10);
  return new Date(now.getTime() + ((days * 24 + hours) * 60 + minutes) * 60_000);
}

function zonedWeekdayOffset(zone: string, now: Date, weekday: string | undefined): number | null {
  if (weekday === undefined) return 0;
  const target = weekdayIndex(weekday);
  if (target === null) return null;
  let current: string;
  try {
    current = new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short' })
      .format(now)
      .slice(0, 3)
      .toLowerCase();
  } catch {
    return null;
  }
  const index = weekdayIndex(current);
  if (index === null) return null;
  return (target - index + 7) % 7;
}

function parseResetsAt(match: RegExpExecArray | null, now: Date): Date | null {
  if (match?.[2] === undefined || match[4] === undefined) return null;
  let hour = Number.parseInt(match[2], 10) % 12;
  if (match[4].toLowerCase() === 'pm') hour += 12;
  const minute = match[3] === undefined ? 0 : Number.parseInt(match[3], 10);
  const zone = match[5];
  const weekday = match[1]?.toLowerCase();
  if (zone !== undefined) {
    const daysAhead = zonedWeekdayOffset(zone, now, weekday);
    if (daysAhead !== null) {
      const zoned = nextZonedClock(
        zone,
        now,
        hour,
        minute,
        daysAhead,
        weekday === undefined ? 1 : 7,
      );
      if (zoned !== null) return zoned;
    }
  }
  const candidate = new Date(now);
  candidate.setHours(hour, minute, 0, 0);
  if (weekday !== undefined) {
    const target = weekdayIndex(weekday);
    if (target === null) return null;
    let ahead = (target - candidate.getDay() + 7) % 7;
    if (ahead === 0 && candidate.getTime() <= now.getTime()) ahead = 7;
    candidate.setDate(candidate.getDate() + ahead);
  } else if (candidate.getTime() <= now.getTime()) {
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate;
}

function parseProviderClock(message: string, now: Date, clause = PROVIDER_CLOCK): Date | null {
  if (!isUsageLimitDiagnostic(message)) return null;
  const clock = clause.exec(message);
  if (clock === null) return null;
  const match = RESETS_AT.exec(message.slice(clock.index + clock[0].length));
  return match?.index === 0 ? parseResetsAt(match, now) : null;
}

/**
 * Extract the reset moment a limit diagnostic advertises, when it does:
 * codex "try again at <date>" / "try again at 3:27 PM" / "try again in N days
 * N hours N minutes",
 * Claude Code "resets 3:45pm" / "resets Mon 12:00am" / "resets 4pm
 * (Europe/Warsaw)" — a named IANA zone is read in that zone, not locally —
 * and the legacy "|<epoch>" suffix, Groq "try again in 7.66s", antigravity
 * "Resets in 2h6m30s", and an HTTP Retry-After in either of its wire forms, "retry-after: 120" (delay
 * seconds) or "retry-after: Wed, 21 Oct 2026 07:28:00 GMT". Returns null
 * when the message carries no parseable reset — classification never
 * depends on this. A relative reset is read against `Date.now()`, the one
 * clock every surface that spells the reset reads.
 */
export function parseUsageLimitReset(
  message: string,
  now: Date = new Date(Date.now()),
  responseRetryAfter?: string,
): Date | null {
  const absolute =
    parseEpoch(message) ?? parseTryAgainAt(message) ?? parseTryAgainAtBareClock(message, now);
  if (absolute !== null) return absolute;
  const withoutInvalidDelay = withoutInvalidRetryAfter(message);
  const responseReset =
    responseRetryAfter === undefined
      ? null
      : parseRetryAfter(
          withoutInvalidRetryAfter(`retry-after: ${responseRetryAfter}`),
          now,
          'response',
        );
  const relative = responseReset ?? parseRelative(withoutInvalidDelay, now);
  if (relative !== null) return parseProviderClock(message, now) ?? relative;
  if (withoutInvalidDelay !== message) {
    return parseProviderClock(message, now) ?? parseProviderClock(message, now, LIMIT_CLAUSE_CLOCK);
  }
  return parseResetsAt(RESETS_AT.exec(message), now);
}

export function seatFailureReset(input: SeatFailureInput, now: Date): Date | null {
  if (input.ignoreReset === true) return null;
  const message = input.resetText ?? input.message;
  const plain = parseUsageLimitReset(maskJsonRetryAfter(message), now, input.responseRetryAfter);
  if (plain !== null || input.source === 'stdout-tail' || !/retry-after/i.test(message)) {
    return plain;
  }
  for (let start = message.indexOf('{'); start !== -1; start = message.indexOf('{', start + 1)) {
    const end = objectEnd(message, start);
    if (end === undefined) break;
    const record = message.slice(start, end);
    start = end - 1;
    if (!delayBelongsToDiagnostic(record, { kind: 'record' })) continue;
    const delay = JSON_RETRY_SECONDS.exec(record);
    return delayFromSeconds(delay?.[1] ?? delay?.[2], now);
  }
  return null;
}

/** Stderr can veto a reset from unrelated prose without changing the tool's quoted words. */
export function hasUnrelatedProcessReset(message: string, stderr: string): boolean {
  const lines = stderr.split('\n');
  if (lines.length < 3) return false;
  const refusal = lines.findIndex(isUsageLimitDiagnostic);
  if (refusal === -1 || refusal + 2 >= lines.length) return false;
  const now = new Date();
  const reset = parseUsageLimitReset(message, now);
  if (reset === null) return false;

  let separated = false;
  let unrelated = false;
  for (const [index, line] of lines.entries()) {
    const providerLine =
      isUsageLimitDiagnostic(line) ||
      PROVIDER_CLOCK.test(line) ||
      /^\s*(?:\(?retry-after:|your\s+[^.!?]*\bresets\b)/i.test(line);
    if (parseUsageLimitReset(line, now)?.getTime() === reset.getTime()) {
      if (!separated || providerLine) return false;
      unrelated = true;
    }
    if (index > refusal && !providerLine && /^\s*[a-z][^:]*[.!?]\s*$/i.test(line)) {
      separated = true;
    }
  }
  return unrelated;
}
