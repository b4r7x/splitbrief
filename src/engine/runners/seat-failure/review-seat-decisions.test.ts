import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { processError } from '../../../lib/process/errors.js';
import { seatFailureFromError } from '../../orchestrator/escalation/seat/call.js';
import { seatResetWaitDeadline } from '../../orchestrator/escalation/seat/wait.js';
import { thrownSeatFailure } from '../../implementers/pipeline/call-result.js';
import { withSeatRetry } from './transient.js';
import corpus from '../../../../testing/fixtures/seat-failure/classifier-corpus.json' with {
  type: 'json',
};

const now = new Date('2026-11-21T10:00:00Z');

beforeEach(() => {
  vi.stubEnv('TZ', 'UTC');
  vi.useFakeTimers({ now });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function exitWith(stderr: string) {
  return processError.exitCode({ command: 'provider', code: 1, stderr });
}

it('review F1: a 503 with a negative delay does not use the cache clock for its retry', async () => {
  const failure = seatFailureFromError(exitWith(corpus.samples['rr-c1c-negative-503'].message));
  const retry = vi.fn();
  let called = false;
  const result = withSeatRetry(
    async () => {
      if (called) return { ok: true, value: null };
      called = true;
      return { ok: false, value: null, failure };
    },
    { onRetry: retry },
  );
  await vi.runAllTimersAsync();
  await result;
  expect(retry).toHaveBeenCalledWith({ attempt: 1, delayMs: 2_000 });
});

it('review F2: a record count and malformed delay do not make a missing manifest a quota refusal', () => {
  const stderr = corpus.samples['rr-c1d-invalid-suffix'].message;
  expect(thrownSeatFailure(exitWith(stderr)).classification.class).toBe('other');
});

it.each([
  [
    'F3: a provider quota clock survives a progress line',
    'HTTP 429 Too Many Requests\nChecking workspace.\nDaily quota resets at 5pm (UTC).',
  ],
  [
    'F5: an invalid retry header preserves the separate session limit clock',
    "You've hit your session limit · resets 5pm (UTC)\nRetry-After: 10 minutes",
  ],
  [
    'F6: the provider clock wins after a capacity refusal without the HTTP prefix',
    'API Error: Request rejected (429). Your limit resets at 5pm (UTC). Background sync failed. Try again in 3 minutes.',
  ],
])('review %s', (_name, stderr) => {
  const failure = seatFailureFromError(exitWith(stderr));
  expect(seatResetWaitDeadline(failure)?.toISOString()).toBe('2026-11-21T17:00:00.000Z');
});

it('audit f1-G1: a JSON header value cannot supply an HTTP status', () => {
  for (const id of ['rr-c1d-json-array', 'rr-c1d-json-object'] as const) {
    const failure = thrownSeatFailure(exitWith(corpus.samples[id].message));
    expect.soft(failure.classification.class, id).toBe('other');
  }
});

it('audit f1-M1: a rejected batch numbered 1429 is an ordinary command failure', () => {
  const failure = thrownSeatFailure(exitWith(corpus.samples['rr-c1b-false-429'].message));
  expect(failure.classification.class).toBe('other');
});

it('audit f1-M5: a numeric upstream Retry-After supplies the quota retry deadline', () => {
  const failure = seatFailureFromError(exitWith(corpus.samples['rr-c1d-quoted-conflict'].message));
  expect(seatResetWaitDeadline(failure)?.toISOString()).toBe('2026-11-21T10:07:09.000Z');
});

it('ignores a status inside a JSON Retry-After object', () => {
  const failure = thrownSeatFailure(
    exitWith('{"Retry-After":{"status":429},"message":"Missing manifest."}'),
  );
  expect(failure.classification).toEqual({ class: 'other' });
});

it('waits on a JSON retry delay when the status is outside the header', () => {
  const failure = seatFailureFromError(
    exitWith('{"Retry-After":429,"status":429,"message":"Request rejected."}'),
  );
  expect(seatResetWaitDeadline(failure)?.toISOString()).toBe('2026-11-21T10:07:09.000Z');
});
