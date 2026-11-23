import { expect, it } from 'vitest';
import { processError } from '../../../lib/process/errors.js';
import { seatFailureFromError } from '../../orchestrator/escalation/seat/call.js';
import { seatResetWaitDeadline } from '../../orchestrator/escalation/seat/wait.js';
import { throwMappedError } from '../../streaming/stream-errors.js';

const now = new Date('2026-11-21T10:00:00Z');

it('review F1: a cache header before the quota sentence supplies no deadline', () => {
  const err = processError.exitCode({
    command: 'planner',
    code: 1,
    stderr: 'Cache refresh failed (Retry-After: 3600). Provider quota exceeded.',
  });
  expect(seatResetWaitDeadline(seatFailureFromError(err), now)).toBeUndefined();
});

it('review F2: a 429 response keeps its header after a sentence of provider advice', () => {
  const response = Object.assign(new Error('Too Many Requests. Reduce the request rate'), {
    status: 429,
    headers: new Headers({ 'Retry-After': '60' }),
  });
  let failure: unknown;
  try {
    throwMappedError(response, { provider: 'openai' });
  } catch (err) {
    failure = err;
  }
  expect(seatResetWaitDeadline(seatFailureFromError(failure), now)).toEqual(
    new Date('2026-11-21T10:01:00Z'),
  );
});

it.each([
  'Cache refresh failed, Retry-After: 3600.',
  'Cache refresh failed (try again in 3600 seconds).',
])('review F1: the quota deadline excludes the cache instruction %s', (instruction) => {
  const err = processError.exitCode({
    command: 'planner',
    code: 1,
    stderr: 'Provider quota exceeded. ' + instruction,
  });
  expect(seatResetWaitDeadline(seatFailureFromError(err), now)).toBeUndefined();
});
