import { PLANNING_MUTATION_ERROR } from '../../planners/mutation-error.js';
import { HALT_SIGNATURES } from '../../../core/pipeline-spec/halts.js';
import type { SeatAccountCause } from '../../../core/recovery/account-cause.js';
import { isAuthFailureDiagnostic } from './auth.js';
import { looksOfflineDiagnostic } from '../cli-tools/probe/auth.js';
import type { RunnerFailureOutcomeState } from '../errors.js';
import { objectEnd } from '../extract-json.js';
import { maskJsonRetryAfter } from './retry-after.js';
import {
  hasRateLimitStatus,
  hasRetryAfter429,
  hasUsageLimitNounCorroboration,
  isUsageLimitDiagnostic,
  withoutRetryAfter429,
} from './usage-limit.js';
import { parseUsageLimitReset } from './reset-time.js';

/**
 * Where a failed seat call's words came from. `stderr` is a failed CLI call's diagnostic channel;
 * `stdout-tail` is the last line the tool printed, where the model's prose can stand.
 */
export type SeatFailureSource = 'result-error' | 'thrown' | 'stderr' | 'stdout-tail';

export type SeatFailureClassification =
  | Readonly<{ class: 'authoritative' }>
  | Readonly<{ class: 'account'; cause: SeatAccountCause }>
  | Readonly<{ class: 'rate-limited'; resetAt: Date }>
  | Readonly<{ class: 'transient' }>
  | Readonly<{ class: 'other' }>;

export type SeatFailureInput = Readonly<{
  message: string;
  code?: string | undefined;
  status?: number | undefined;
  providerType?: string | undefined;
  outcome?: RunnerFailureOutcomeState | undefined;
  ignoreReset?: true | undefined;
  source: SeatFailureSource;
}>;

/**
 * Outcomes a failure already carries as its own verdict: no retry, no wait and
 * no re-reading of the words can change them. Every other outcome is either
 * explained by the message or final on its own.
 */
const AUTHORITATIVE_OUTCOMES: ReadonlySet<string> = new Set([
  PLANNING_MUTATION_ERROR,
  'user-abort',
  'implementer-left-isolation',
  'checkout-changed',
  'implementer-recipe-invalid',
  'input-too-large',
  'missing-model',
  'no-progress-cut',
]);

/**
 * Account refusals a provider prints when it will not serve the call at all:
 * an empty balance, an inactive or hard-limited billing state, a suspended
 * account, or access the account does not have (Cursor: "<model> is not
 * included in your weekly usage Buy credits or switch to a … model"; Copilot:
 * "Access denied by policy settings"). These are
 * diagnostic-only — the stdout tail carries test logs — and they outrank a 429
 * in the same text, because retrying cannot restore them.
 */
const ACCOUNT_PHRASES: readonly (readonly [SeatAccountCause, string])[] = [
  ['balance', 'insufficient balance'],
  ['balance', 'insufficient credits'],
  ['balance', 'credit balance is too low'],
  ['balance', 'out of credits'],
  ['billing', 'payment required'],
  ['billing', 'billing_hard_limit'],
  ['billing', 'billing_not_active'],
  ['billing', 'account suspended'],
  ['access', 'not included in your weekly usage'],
  ['access', 'access denied by policy settings'],
];

/** Transient troubles that name the network itself, not a whole-call timeout. */
const TRANSIENT_NETWORK_MARKERS: readonly string[] = [
  'connection reset',
  'econnreset',
  'econnrefused',
  'socket hang up',
  'fetch failed',
  'eai_again',
  'enotfound',
  'etimedout',
  'connect timed out',
  'connection timed out',
];

/**
 * Outcomes whose message still decides: a crashed tool and a dropped protocol
 * can both name a network fault, and a limit failure retries only when it names
 * no reset. Every other outcome is final for this classifier.
 */
const MESSAGE_CLASSIFIED_OUTCOMES: ReadonlySet<RunnerFailureOutcomeState> = new Set([
  'non-zero-exit',
  'protocol-failure',
  'usage-limit',
]);

function isTailSource(source: SeatFailureSource): boolean {
  return source === 'stdout-tail';
}

/**
 * The HTTP status the words name: after "HTTP", "status" or "API error" (an API
 * seat's "API error 503 from openai: …"), or leading the message as the openai
 * SDK writes it ("503 status code (no body)", "502 Bad Gateway").
 */
function httpStatusOf(message: string): number | null {
  const contextual = /(?:http|status(?:\s*code)?|api error)[^0-9]{0,4}(\d{3})\b/i.exec(message);
  if (contextual?.[1] !== undefined) return Number.parseInt(contextual[1], 10);
  const leading = /^\s*(\d{3})\s/.exec(message);
  if (leading?.[1] !== undefined) return Number.parseInt(leading[1], 10);
  if (hasRetryAfter429(message)) {
    const exitStatus = /\bexited with code (?:\d+|null): (408|5\d{2})\s/.exec(message);
    if (exitStatus?.[1] !== undefined) return Number.parseInt(exitStatus[1], 10);
  }
  const parenthesized = /\((\d{3})\)/.exec(message);
  if (parenthesized?.[1] !== undefined) return Number.parseInt(parenthesized[1], 10);
  if (hasRateLimitStatus(message)) return 429;
  return /\b408\b/.test(message) ? 408 : null;
}

/**
 * Whether the words name an exhausted account rather than a momentary refusal.
 * The stdout tail matches only `HALT_SIGNATURES` phrases, so a transcript's
 * `billing/` path or a shelled-out `permission denied` never classifies. A
 * strong limit phrase that is only an HTTP 429 capacity rejection — Claude
 * Code's "Request rejected (429)" — is not exhaustion; it is retried.
 */
function isExhaustion(input: SeatFailureInput, text: string): boolean {
  const haltUsage = HALT_SIGNATURES.usage.some((phrase) => text.includes(phrase));
  if (isTailSource(input.source)) return haltUsage;
  if (haltUsage) return true;
  if (!isUsageLimitDiagnostic(input.message)) return false;
  return !hasRateLimitStatus(text) || hasUsageLimitNounCorroboration(text);
}

function isAuthPhrase(input: SeatFailureInput, text: string): boolean {
  if (isTailSource(input.source)) {
    return HALT_SIGNATURES.auth.some((phrase) => text.includes(phrase));
  }
  return isAuthFailureDiagnostic(input.message);
}

const JSON_STATUS_429 = /"status(?:code)?"\s*:\s*429\s*[,}]/i;
const JSON_RETRY_SECONDS = /(?<!\\)"retry-after"\s*:\s*(?:"(\d+)"|(\d+))\s*[,}]/i;

export function seatFailureReset(input: SeatFailureInput, now: Date): Date | null {
  if (input.ignoreReset === true) return null;
  const plain = parseUsageLimitReset(maskJsonRetryAfter(input.message), now);
  if (plain !== null || isTailSource(input.source)) return plain;

  const message = input.message;
  if (!/retry-after/i.test(message)) return null;
  for (let start = message.indexOf('{'); start !== -1; start = message.indexOf('{', start + 1)) {
    const end = objectEnd(message, start);
    if (end === undefined) break;
    const record = message.slice(start, end);
    start = end - 1;
    const visible = maskJsonRetryAfter(record);
    if (!isUsageLimitDiagnostic(visible) && !JSON_STATUS_429.test(visible)) continue;
    const delay = JSON_RETRY_SECONDS.exec(record);
    if (delay === null) return null;
    const reset = new Date(now.getTime() + Number(delay[1] ?? delay[2]) * 1000);
    return Number.isNaN(reset.getTime()) ? null : reset;
  }
  return null;
}

function rateLimitedReset(input: SeatFailureInput, text: string, now: Date): Date | null {
  const signal = input.status === 429 || hasRateLimitStatus(text) || isExhaustion(input, text);
  if (!signal) return null;
  return seatFailureReset(input, now);
}

function accountCause(
  input: SeatFailureInput,
  text: string,
  resetAt: Date | null,
): SeatAccountCause | null {
  if (input.status === 402) return 'balance';
  if (input.status === 401 || input.status === 403) return 'auth';
  if (isAuthPhrase(input, text) || input.providerType === 'provider.auth') return 'auth';
  if (!isTailSource(input.source)) {
    for (const [cause, phrase] of ACCOUNT_PHRASES) {
      if (text.includes(phrase)) return cause;
    }
  }
  // A limit with a parseable reset is waited out, not declared account-dead.
  if (resetAt !== null) return null;
  if (isExhaustion(input, text)) return 'quota';
  // A 429 status is a refusal even when its body matches no known phrase; a
  // bare number in the text without a status is left to the transient arm.
  if (input.status === 429) return 'quota';
  if (input.providerType === 'provider.quota') return 'quota';
  return null;
}

function isTransient(input: SeatFailureInput, text: string): boolean {
  if (input.outcome !== undefined && !MESSAGE_CLASSIFIED_OUTCOMES.has(input.outcome)) {
    return false;
  }
  if (looksOfflineDiagnostic(input.message)) return true;
  if (TRANSIENT_NETWORK_MARKERS.some((marker) => text.includes(marker))) return true;
  const status = httpStatusOf(maskJsonRetryAfter(input.message));
  if (status === null) return false;
  if (status === 429) {
    return isUsageLimitDiagnostic(input.message) || hasUsageLimitNounCorroboration(text);
  }
  return status === 408 || (status >= 500 && status <= 599);
}

/**
 * The one classifier every failed seat call routes through, whatever the tool
 * or runner kind. The precedence is authoritative, then account, then
 * rate-limited, then transient, then other: an outcome that is its own verdict
 * is never retried, an account refusal outranks a 429 in the same text, and a
 * limit with a parseable reset is rate-limited so it can be waited out.
 */
export function classifySeatFailure(
  input: SeatFailureInput,
  now = new Date(Date.now()),
): SeatFailureClassification {
  if (input.outcome !== undefined && AUTHORITATIVE_OUTCOMES.has(input.outcome)) {
    return { class: 'authoritative' };
  }
  if (input.code !== undefined && AUTHORITATIVE_OUTCOMES.has(input.code)) {
    return { class: 'authoritative' };
  }
  const text = withoutRetryAfter429(input.message).toLowerCase();
  const resetAt = rateLimitedReset(input, text, now);
  const account = accountCause(input, text, resetAt);
  if (account !== null) return { class: 'account', cause: account };
  if (resetAt !== null) return { class: 'rate-limited', resetAt };
  if (isTransient(input, text)) return { class: 'transient' };
  return { class: 'other' };
}

export function seatFailureRank(classification: SeatFailureClassification): number {
  switch (classification.class) {
    case 'account':
      if (classification.cause === 'auth') return 4;
      return classification.cause === 'quota' ? 1 : 3;
    case 'rate-limited':
      return 2;
    default:
      return 0;
  }
}
