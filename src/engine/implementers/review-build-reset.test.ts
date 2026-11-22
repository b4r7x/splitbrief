import { expect, it } from 'vitest';
import { defaultContext, makeConfig } from '#testing/helpers/factories/config.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeRunnerGate, testCliSeats } from '#testing/helpers/runner-gate.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { implementerSeatAttempt } from '../orchestrator/escalation/seat/call.js';
import { seatResetWaitDeadline } from '../orchestrator/escalation/seat/wait.js';
import { createImplementer } from '../runners/factory.js';

it('review F4: BUILD carries a rejected cache reset through its quota result', async () => {
  const stderr =
    'HTTP 429 Too Many Requests\nChecking workspace.\nCache refresh failed. Try again in 3 minutes.';
  const config = makeConfig({
    implementer: {
      kind: 'shell',
      model: 'fixture',
      command: 'node',
      args: [
        '-e',
        'require("fs").readFileSync(0); console.error(process.argv[1]); process.exit(1)',
        stderr,
      ],
    },
  });
  const slot = { role: 'implementer', profile: 'default' } as const;
  const preparationId = 'build-reset';
  const gates = [makeRunnerGate(config.implementer, slot, preparationId)];
  const projectDir = createTempDir('build-reset');
  try {
    const runner = await createImplementer(config, {
      preparedConfig: config,
      preparationId,
      slot,
      gates,
      cliSeats: testCliSeats(gates),
    });
    const result = await runner.implement({
      config,
      task: makeTask(),
      projectDir,
      context: { ...defaultContext, dir: projectDir },
      onOutput: () => {},
    });
    expect(result.outcome).toBe('usage-limit');
    expect(result.error?.trim()).toBe(stderr);
    const attempt = implementerSeatAttempt(result, 'BUILD failed');
    if (attempt.ok) throw new Error('expected a failed call');
    expect(
      seatResetWaitDeadline(attempt.failure, new Date('2026-11-21T10:00:00Z')),
    ).toBeUndefined();
  } finally {
    cleanupTempDir(projectDir);
  }
});
