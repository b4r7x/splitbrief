import { expect, it } from 'vitest';
import { runnerCallTerminals } from '#testing/helpers/runner-call-events.js';
import type { RunnerCallEvent } from '../../calls/types.js';
import { createRunnerCallId } from '../../calls/id.js';
import { thrownSeatFailure } from '../../implementers/pipeline/call-result.js';
import { spawnAndCollect } from './collect.js';

async function classification(stderr: string) {
  const call = spawnAndCollect({
    command: process.execPath,
    args: [
      '-e',
      `require('node:fs').writeSync(2, ${JSON.stringify(stderr)}); process.exitCode = 1;`,
    ],
    callContext: { callId: createRunnerCallId('call'), role: 'planner', backendKind: 'shell' },
  });
  return call.then(
    () => {
      throw new Error('Expected the planner to exit with code 1');
    },
    (error: unknown) => thrownSeatFailure(error).classification,
  );
}

it('review F2: a multiline Retry-After object cannot supply the exit status', async () => {
  const stderr = JSON.stringify(
    {
      'Retry-After': { upstream: 'HTTP 429' },
      message: 'Missing manifest.',
    },
    null,
    2,
  );
  expect(await classification(stderr)).toEqual({ class: 'other' });
});

it('review F3: a late compact JSON sign-in error reaches recovery', async () => {
  const stderr =
    'Checking the workspace index.\n'.repeat(170) +
    JSON.stringify({
      scopes: Array.from({ length: 140 }, (_, i) => 'projects/team-' + i),
      type: 'authentication_error',
      resources: Array.from({ length: 140 }, (_, i) => 'projects/repo-' + i),
    });
  expect(await classification(stderr)).toEqual({ class: 'account', cause: 'auth' });
});

it('review F6: one signed-out call publishes one terminal diagnostic', async () => {
  const events: RunnerCallEvent[] = [];
  const script = [
    'console.log(JSON.stringify({type:"result", is_error:true, result:"Request failed"}))',
    'console.error("Error: not logged in")',
    'process.exitCode = 1',
  ].join(';');
  await expect(
    spawnAndCollect({
      command: process.execPath,
      args: ['-e', script],
      format: 'stream-json',
      callContext: { callId: createRunnerCallId('call'), role: 'planner', backendKind: 'shell' },
      onCallEvent: (event) => events.push(event),
    }),
  ).rejects.toThrow('not logged in');
  expect(
    runnerCallTerminals(events).map((event) => event.type === 'call_error' && event.error.message),
  ).toEqual([expect.stringContaining('not logged in')]);
});

it('review F7: a final sign-out outranks an earlier capacity warning after progress', async () => {
  const stderr =
    'HTTP 429 Too Many Requests\n' +
    'Checking the workspace index.\n'.repeat(170) +
    'Error: not logged in. Details: ' +
    'workspace '.repeat(160);
  expect(await classification(stderr)).toEqual({ class: 'account', cause: 'auth' });
});
