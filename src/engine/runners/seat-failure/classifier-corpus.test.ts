import chalk from 'chalk';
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

const colorLevel = chalk.level;

beforeAll(() => {
  chalk.level = 0;
  vi.stubEnv('TZ', 'UTC');
  vi.stubEnv('TERM', 'dumb');
  vi.useFakeTimers();
});

afterAll(() => {
  chalk.level = colorLevel;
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

type CorpusInput = { message: string; output?: string; stdoutTailIsStdinEcho?: boolean };

async function observe({ message, output, stdoutTailIsStdinEcho }: CorpusInput) {
  vi.setSystemTime(now);
  const err = processError.exitCode({
    command: 'bash',
    code: 1,
    stderr: message,
    output,
    ...(stdoutTailIsStdinEcho === true && { stdoutTailIsStdinEcho }),
  });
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

type Observation = Awaited<ReturnType<typeof observe>>;
const samples: Readonly<Record<string, CorpusInput & { baseline: Observation }>> = corpus.samples;

const changesByDefect: Readonly<Record<string, Readonly<Record<string, Partial<Observation>>>>> =
  corpus.intended;

it.each(Object.entries(samples))('%s', async (id, sample) => {
  const expected = { ...sample.baseline };
  for (const changes of Object.values(changesByDefect)) Object.assign(expected, changes[id]);
  expect(await observe(sample)).toEqual(expected);
});

it.each([
  ['f1-cache-retry', { plannerReset: '2026-11-21T17:00:00.000Z' }],
  ['f1-background-retry', { plannerReset: '2026-11-21T17:00:00.000Z' }],
  ['f1-f7-clock-and-header', { plannerReset: '2026-11-21T15:00:00.000Z' }],
  [
    'f2-unrelated-reset',
    { exit: 'transient', exitWait: null, exitRetryDelay: 2_000, plannerReset: null },
  ],
  ['f6-warning', { stderrLimit: null, thrown: 'other' }],
  ['f6-missing-manifest', { exit: 'other', exitWait: null }],
  ['f6-service-unavailable', { exit: 'transient', exitRetryDelay: 429_000, exitWait: null }],
  ['d3-minutes', { reset: null, exit: 'account:quota', plannerReset: null }],
] as const)('corrects %s', async (id, expected) => {
  expect(await observe(corpus.samples[id])).toMatchObject(expected);
});

it('keeps the Groq explanation and quotes only the selected reset', async () => {
  const { plannerReset, plannerMessage } = await observe(corpus.samples['f7-groq-http-date']);
  expect(plannerReset).toBe('2026-11-25T08:00:00.000Z');
  expect(plannerMessage).toContain('llama-3.3-70b-versatile');
  expect(plannerMessage).toContain('tokens per minute (TPM).');
  expect(plannerMessage).not.toMatch(/7\.66s|retry-after/i);
});

it('keeps the provider limit wording without the competing header', async () => {
  const { plannerMessage } = await observe(corpus.samples['f1-f7-clock-and-header']);
  expect(plannerMessage).toContain('Usage limit reached');
  expect(plannerMessage).not.toMatch(/retry-after|quota resets 3pm/i);
});

it.each([
  'rr-c7b-model-file',
  'f8-configuration-file',
  'f8-package-file',
  'f8-model-file-path',
  'manifest-entry-number-401',
] as const)('shows %s verbatim', async (id) => {
  const { message } = corpus.samples[id];
  expect((await observe(corpus.samples[id])).hint).toBe(message);
});
