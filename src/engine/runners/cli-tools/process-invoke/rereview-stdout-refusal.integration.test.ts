import { expect, it } from 'vitest';
import { nodeCliScript } from '#testing/helpers/prompt-cli-script.js';
import { readExecutableIdentity } from '../../cli-executable/identity.js';
import { claudeCodePlannerAdapter } from '../claude-code/adapter.js';
import { invokeProcessCli } from './invoke.js';

it('rr F10: a native CLI can report a sign-out on stdout before its protocol starts', async () => {
  const executable = await readExecutableIdentity(process.execPath);
  if (!executable) throw new Error('Missing Node executable');
  const result = await invokeProcessCli(claudeCodePlannerAdapter, {
    invocation: {
      executable,
      args: [
        '-e',
        nodeCliScript('console.log("Not logged in · Please run /login"); process.exitCode = 1;'),
      ],
      cwd: process.cwd(),
      environment: {},
      signal: undefined,
    },
    prompt: 'Review the greeting.',
    callContext: { callId: 'call-sign-in', role: 'planner', backendKind: 'cli' },
  });
  expect(result).toMatchObject({
    status: 'failed',
    error: { code: 'unauthenticated', message: expect.stringContaining('Please run /login') },
  });
});
