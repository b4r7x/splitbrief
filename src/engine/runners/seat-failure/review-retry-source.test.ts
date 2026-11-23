import { expect, it } from 'vitest';
import { processError } from '../../../lib/process/errors.js';
import { seatFailureFromError } from '../../orchestrator/escalation/seat/call.js';
import { seatResetWaitDeadline } from '../../orchestrator/escalation/seat/wait.js';

const now = new Date('2026-11-21T10:00:00Z');

it('review F1: the stdout quota delay cannot set the deadline for a manifest failure on stderr', () => {
  const error = processError.exitCode({
    command: 'planner',
    code: 1,
    stderr: 'Failed to open manifest.',
    output: '{"message":"Quota exceeded","upstream":{"Retry-After":429}}',
  });
  expect(seatResetWaitDeadline(seatFailureFromError(error), now)).toBeUndefined();
});

it('review F4: a cache service retry delay cannot set the provider quota deadline', () => {
  const error = processError.exitCode({
    command: 'planner',
    code: 1,
    stderr: 'Provider quota exceeded.\nCache refresh failed: HTTP 503 {"Retry-After":3600}',
  });
  expect(seatResetWaitDeadline(seatFailureFromError(error), now)).toBeUndefined();
});

it('reads only the last stdout line for a quota refusal', () => {
  const error = processError.exitCode({
    command: 'planner',
    code: 1,
    stderr: '',
    output: 'Provider quota exceeded.\nRetry-After: 429\n',
  });
  expect(seatResetWaitDeadline(seatFailureFromError(error), now)).toBeUndefined();
});

it('keeps the manifest failure when stdout ends with it after an earlier 429', () => {
  const error = processError.exitCode({
    command: 'planner',
    code: 1,
    stderr: '',
    output: 'HTTP 429 Too Many Requests\nRetry-After: 429\nFailed to open manifest.\n',
  });
  expect(seatResetWaitDeadline(seatFailureFromError(error), now)).toBeUndefined();
});

it('keeps the earlier 429 when stderr ends with a manifest failure', () => {
  const error = processError.exitCode({
    command: 'planner',
    code: 1,
    stderr: 'HTTP 429 Too Many Requests\nRetry-After: 429\nFailed to open manifest.\n',
  });
  expect(seatResetWaitDeadline(seatFailureFromError(error), now)).toEqual(
    new Date('2026-11-21T10:07:09Z'),
  );
});

it('uses the first delay when stderr has two quota failures', () => {
  const error = processError.exitCode({
    command: 'planner',
    code: 1,
    stderr: 'HTTP 429 Retry-After: 60\nHTTP 429 Retry-After: 429\n',
  });
  expect(seatResetWaitDeadline(seatFailureFromError(error), now)).toEqual(
    new Date('2026-11-21T10:01:00Z'),
  );
});

it('preserves a plain delay on the quota line', () => {
  const error = processError.exitCode({
    command: 'planner',
    code: 1,
    stderr: 'Provider quota exceeded. Cache refresh failed (Retry-After: 3600).',
  });
  expect(seatResetWaitDeadline(seatFailureFromError(error), now)).toEqual(
    new Date('2026-11-21T11:00:00Z'),
  );
});

it('uses the terminal stdout refusal when stderr only reports progress', () => {
  const error = processError.exitCode({
    command: 'planner',
    code: 1,
    stderr: 'Checking the workspace index.',
    output: 'HTTP 429 Too Many Requests (Retry-After: 429)',
  });
  expect(seatResetWaitDeadline(seatFailureFromError(error), now)).toEqual(
    new Date('2026-11-21T10:07:09Z'),
  );
});

it('keeps a 429 on a progress line after a manifest failure', () => {
  const error = processError.exitCode({
    command: 'planner',
    code: 1,
    stderr: 'Failed to open manifest.\nProgress: HTTP 429 (Retry-After: 429)',
  });
  expect(seatResetWaitDeadline(seatFailureFromError(error), now)).toEqual(
    new Date('2026-11-21T10:07:09Z'),
  );
});
