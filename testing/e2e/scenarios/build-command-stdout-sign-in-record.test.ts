import { expect, it, onTestFinished } from 'vitest';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { cannotConsult } from '#testing/helpers/typed-planner.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { cli, createStopContinueFixture } from '../helpers/stop-continue-fixture.js';

const refusal = 'Not logged in · Please run /login';

it('review F1: a stdout sign-in refusal from a configured BUILD command keeps the exit code in the run log', async () => {
  const fixture = createStopContinueFixture(
    () => `
      for await (const chunk of process.stdin) void chunk;
      process.stdout.write(${JSON.stringify(`${refusal}\n`)});
      process.exitCode = 1;
    `,
    {
      isolation: 'none',
      consult: () => `(prompt) => /^# Consult on a failing task$/m.test(prompt)
        ? ${JSON.stringify(JSON.stringify(cannotConsult('The command needs attention.')))}
        : undefined`,
    },
  );
  onTestFinished(() => cleanupTempDir(fixture.tmpDir));

  const result = await cli(fixture, ['start', 'Add a greeting helper']);
  expect(result.exitCode, result.stderr).toBe(1);
  expect(result.stderr).toContain('Seat down (runner-unauthenticated)');
  const sessionId = readActive(fixture.projectDir);
  if (sessionId === null) throw new Error(result.stderr);
  const { events } = await readRunEvents({ projectDir: fixture.projectDir, sessionId });
  const errors = events.flatMap((event) =>
    event.type === 'implementer_generate_failed' ? [event.error] : [],
  );
  expect(errors).toEqual([expect.stringContaining(refusal)]);
  expect(errors[0]).toContain('exited with code 1');
});
