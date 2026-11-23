import { expect, it } from 'vitest';
import { processError } from '../../../lib/process/errors.js';
import { thrownSeatFailure } from '../../implementers/pipeline/call-result.js';
import { seatFailureFromError } from '../../orchestrator/escalation/seat/call.js';
import { seatResetWaitDeadline } from '../../orchestrator/escalation/seat/wait.js';
import { haltFailure } from '../cli-tools/process-invoke/failures.js';

const now = new Date('2026-11-21T10:00:00Z');

function exit(stderr: string, output = '') {
  return processError.exitCode({ command: 'runner', code: 1, stderr, output });
}

it('rr F1: a startup banner preserves the final stdout sign-in refusal', () => {
  const error = exit('Loading workspace configuration.', 'Not logged in · Please run /login');
  expect(thrownSeatFailure(error).classification).toEqual({ class: 'account', cause: 'auth' });
});

it('rr F1: a startup banner preserves the reset on the final stdout refusal', () => {
  const error = exit(
    'Loading workspace configuration.',
    'HTTP 429 Too Many Requests (Retry-After: 429)',
  );
  expect(seatResetWaitDeadline(seatFailureFromError(error), now)).toEqual(
    new Date('2026-11-21T10:07:09Z'),
  );
});

it('rr F2: one quota response keeps its numeric header when formatted across lines', () => {
  const response = { message: 'Quota exceeded', headers: { 'Retry-After': 429 } };
  const deadline = (message: string) =>
    seatResetWaitDeadline(seatFailureFromError(exit(message)), now);
  expect(deadline(JSON.stringify(response))).toEqual(new Date('2026-11-21T10:07:09Z'));
  expect(deadline(JSON.stringify(response, null, 2))).toEqual(new Date('2026-11-21T10:07:09Z'));
});

it('rr F3: an invalid header object cannot set a wait through its error text', () => {
  const message = JSON.stringify({
    message: 'Quota exceeded',
    'Retry-After': { error: 'Cache refresh failed. Try again in 60 seconds.' },
  });
  expect(seatResetWaitDeadline(seatFailureFromError(exit(message)), now)).toBeUndefined();
});

it('rr F5: a final HTTP 401 outranks an earlier 429 on stderr', () => {
  const error = exit('HTTP 429 Too Many Requests\nHTTP 401');
  expect(thrownSeatFailure(error).classification).toEqual({ class: 'account', cause: 'auth' });
});

it('rr F7: a terminal sign-in warning is the reason for the failed exit', () => {
  const error = exit('Warning: not logged in. Please run /login.');
  expect(thrownSeatFailure(error).classification).toEqual({ class: 'account', cause: 'auth' });
});

it('rr F8: an earlier quota delay survives a JSON manifest error', () => {
  const stderr = [
    'HTTP 429 Too Many Requests',
    'Retry-After: 429',
    JSON.stringify({ level: 'error', message: 'Missing manifest.' }),
  ].join('\n');
  expect(seatResetWaitDeadline(seatFailureFromError(exit(stderr)), now)).toEqual(
    new Date('2026-11-21T10:07:09Z'),
  );
});

it('rr F9: a native call saves the final session expiry after a quota warning', () => {
  const refusal = 'Your session ended. Please sign in.';
  expect(haltFailure(refusal)?.code).toBe('unauthenticated');
  expect(haltFailure('HTTP 429 Too Many Requests\n' + refusal)?.code).toBe('unauthenticated');
});
