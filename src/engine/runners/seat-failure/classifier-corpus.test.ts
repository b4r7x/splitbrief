import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { REVIEWER_EXIT_TRACE } from '#testing/helpers/reviewer-exit-trace.js';
import { stripRecoveryResetClause } from '../../../core/recovery/reset-clock.js';
import { processError } from '../../../lib/process/errors.js';
import corpus from '../../../../testing/fixtures/seat-failure/classifier-corpus.json' with {
  type: 'json',
};
import { formatErrorWithHint } from '../../error-hints.js';
import { thrownSeatFailure } from '../../implementers/pipeline/call-result.js';
import { seatFailureFromError } from '../../orchestrator/escalation/seat/call.js';
import { seatResetWaitDeadline } from '../../orchestrator/escalation/seat/wait.js';
import { diagnosePlannerCallFailure } from '../../orchestrator/recovery/planner-call-failure.js';
import { isAuthFailureDiagnostic } from './auth.js';
import { classifySeatFailure, type SeatFailureClassification } from './classify.js';
import { parseUsageLimitReset } from './reset-time.js';
import { isTransientSeatFailure, type SeatFailure, withSeatRetry } from './transient.js';
import { stderrUsageLimit } from './usage-limit.js';

const now = new Date('2026-11-21T10:00:00Z');
const runner = makeConfig({ planner: { kind: 'shell', command: 'bash' } }).planner;

beforeAll(() => {
  vi.stubEnv('TZ', 'UTC');
  vi.stubEnv('TERM', 'dumb');
  vi.useFakeTimers();
});

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function classificationName(classification: SeatFailureClassification): string {
  if (classification.class === 'account') return `account:${classification.cause}`;
  if (classification.class === 'rate-limited') {
    return `rate-limited@${classification.resetAt.toISOString()}`;
  }
  return classification.class;
}

async function firstRetryDelay(failure: SeatFailure): Promise<number | null> {
  vi.setSystemTime(now);
  let delay: number | null = null;
  const firstCall = vi
    .fn<Parameters<typeof withSeatRetry<null>>[0]>()
    .mockResolvedValueOnce({ ok: false, failure, value: null })
    .mockResolvedValue({ ok: true, value: null });
  const retry = withSeatRetry(firstCall, {
    onRetry: ({ delayMs }) => {
      delay = delayMs;
    },
  });
  await vi.runAllTimersAsync();
  await retry;
  return delay;
}

async function observe(message: string) {
  vi.setSystemTime(now);
  const err = processError.exitCode({ command: 'bash', code: 1, stderr: message });
  const exit = thrownSeatFailure(err);
  const exitFailure = seatFailureFromError(err);
  const diagnosis = diagnosePlannerCallFailure({ err, label: 'PLAN failed', runner, seat: 'plan' });
  const rawDelay = await firstRetryDelay({ message });
  const exitDelay = await firstRetryDelay(exitFailure);
  vi.setSystemTime(now);

  return {
    thrown: classificationName(classifySeatFailure({ message, source: 'thrown' })),
    stderr: classificationName(classifySeatFailure({ message, source: 'stderr' })),
    stdoutTail: classificationName(classifySeatFailure({ message, source: 'stdout-tail' })),
    resultError: classificationName(classifySeatFailure({ message, source: 'result-error' })),
    status429: classificationName(classifySeatFailure({ message, source: 'thrown', status: 429 })),
    exit: classificationName(exit.classification),
    exitWords: exit.words,
    exitRetryDelay: exitDelay,
    exitWait: seatResetWaitDeadline(exitFailure)?.toISOString() ?? null,
    reset: parseUsageLimitReset(message)?.toISOString() ?? null,
    transient: isTransientSeatFailure({ message }),
    firstRetryDelay: rawDelay,
    wait: seatResetWaitDeadline({ message })?.toISOString() ?? null,
    stderrLimit:
      stderrUsageLimit([
        {
          code: 'diagnostic',
          severity: 'warning',
          surface: 'activity',
          source: 'stderr',
          fingerprint: 'diagnostic',
          message,
        },
      ]) ?? null,
    auth: isAuthFailureDiagnostic(message),
    hint: formatErrorWithHint(message),
    quote: stripRecoveryResetClause(message),
    plannerMessage: diagnosis.message,
    plannerReset: diagnosis.resetsAt?.toISOString() ?? null,
  };
}

it('includes the complete reviewer exit trace', () => {
  expect(Object.values(corpus.samples).some(({ message }) => message === REVIEWER_EXIT_TRACE)).toBe(
    true,
  );
});

it.each(Object.entries(corpus.samples))('%s', async (_id, { message, baseline }) => {
  expect(await observe(message)).toEqual(baseline);
});
