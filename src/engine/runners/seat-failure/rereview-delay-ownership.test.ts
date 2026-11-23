import { expect, it } from 'vitest';
import { processError } from '../../../lib/process/errors.js';
import { seatFailureFromError } from '../../orchestrator/escalation/seat/call.js';
import { seatResetWaitDeadline } from '../../orchestrator/escalation/seat/wait.js';

const now = new Date('2026-11-21T10:00:00Z');

function deadline(stderr: string): Date | undefined {
  const err = processError.exitCode({ command: 'planner', code: 1, stderr });
  return seatResetWaitDeadline(seatFailureFromError(err), now);
}

it.each([
  'Provider quota exceeded. Cache refresh failed; try again in 3 minutes.',
  'Provider quota exceeded. Background sync failed. Try again in 3 minutes.',
])('rereview F1: the delay of another failure after the quota sets no deadline: %s', (stderr) => {
  expect(deadline(stderr)).toBeUndefined();
});

it.each([
  ['Rate limit exceeded. You can try again in 60 seconds.', '2026-11-21T10:01:00.000Z'],
  ["You've hit your usage limit. Your limit resets in 2h.", '2026-11-21T12:00:00.000Z'],
  ['Quota exceeded for this project. The server sent Retry-After: 60.', '2026-11-21T10:01:00.000Z'],
])(
  'rereview F2: a provider delay in the sentence after its limit keeps the deadline: %s',
  (stderr, reset) => {
    expect(deadline(stderr)).toEqual(new Date(reset));
  },
);
