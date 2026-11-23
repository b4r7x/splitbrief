import { expect, it } from 'vitest';
import { DEFAULT_PROCESS_STDERR_MAX_BYTES } from '../../../lib/process/spawn/types.js';
import { createRunnerCallId } from '../../calls/id.js';
import { thrownSeatFailure } from '../../implementers/pipeline/call-result.js';
import { spawnAndCollect } from './collect.js';

it('rr F4: the quota delay survives clipped stderr and a manifest error', async () => {
  const script = `
    const fs = require('node:fs');
    fs.writeSync(2, 'HTTP 429 Too Many Requests (Retry-After: 429)\\n');
    const progress = 'working ' + 'x'.repeat(1000) + '\\n';
    for (let n = 0; n < ${DEFAULT_PROCESS_STDERR_MAX_BYTES}; n += progress.length) {
      fs.writeSync(2, progress);
    }
    fs.writeSync(2, 'Failed to open manifest.\\n');
    process.exitCode = 1;
  `;
  const classification = await spawnAndCollect({
    command: process.execPath,
    args: ['-e', script],
    callContext: { callId: createRunnerCallId('call'), role: 'planner', backendKind: 'shell' },
  }).then(
    () => {
      throw new Error('Expected a failed exit');
    },
    (error: unknown) => thrownSeatFailure(error).classification,
  );
  expect(classification.class).toBe('rate-limited');
});

it('rr F6: a failed result and a sign-out on exit zero save one sign-in error', async () => {
  const messages: string[] = [];
  await spawnAndCollect({
    command: process.execPath,
    args: [
      '-e',
      `
      console.log(JSON.stringify({ type: 'result', is_error: true, result: 'Request failed' }));
      console.error('Error: not logged in');
    `,
    ],
    format: 'stream-json',
    callContext: { callId: createRunnerCallId('call'), role: 'planner', backendKind: 'shell' },
    onCallEvent(event) {
      if (event.type === 'call_error') messages.push(event.error.message);
    },
  });
  expect(messages).toEqual([expect.stringContaining('not logged in')]);
});
