import { expect, it } from 'vitest';
import { thrownSeatFailure } from '../../implementers/pipeline/call-result.js';
import { spawnAndCollect } from './collect.js';

const limit = {
  type: 'result',
  is_error: true,
  result: "You've hit your session limit · resets 5pm (UTC)",
};

async function failedCall(stdin: string, script: string) {
  const run = spawnAndCollect({
    command: process.execPath,
    args: ['-e', script + '; process.exitCode = 1;'],
    stdin,
    format: 'stream-json',
    callContext: { callId: 'source-review', role: 'planner', backendKind: 'shell' },
  });
  return run.then(
    () => expect.unreachable('The planner exited with code 1'),
    (err: unknown) => {
      expect(err).toMatchObject({ kind: 'process-output', data: { code: 1 } });
      return thrownSeatFailure(err);
    },
  );
}

it('review F3: echoing a prompt example does not put the shell seat into a quota wait', async () => {
  const input = 'Explain this error record:\n' + JSON.stringify(limit) + '\n';
  const failure = await failedCall(
    input,
    "process.stdout.write(require('node:fs').readFileSync(0))",
  );
  expect(failure.classification.class).toBe('other');
});

it('review F4: a tool input inside the result envelope cannot override its parsed refusal', async () => {
  const record = {
    ...limit,
    permission_denials: [
      {
        tool_name: 'Grep',
        tool_use_id: 'search',
        tool_input: { pattern: 'HTTP 401 Unauthorized' },
      },
    ],
  };
  const failure = await failedCall(
    'Review the greeting.',
    "require('node:fs').readFileSync(0); console.log(" +
      JSON.stringify(JSON.stringify(record)) +
      ')',
  );
  expect(failure.classification.class).toBe('rate-limited');
});
