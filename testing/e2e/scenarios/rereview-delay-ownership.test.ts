import { expect, it, vi } from 'vitest';
import { writeConfig } from '#testing/helpers/config-io.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import type { Config } from '../../../src/core/schemas/config.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import { createStopContinueFixture } from '../helpers/stop-continue-fixture.js';

function shell(stderr: string): Config['planner'] {
  return {
    kind: 'shell',
    command: 'node',
    args: [
      '-e',
      `require('node:fs').readFileSync(0); console.error(${JSON.stringify(stderr)}); process.exitCode = 1;`,
    ],
    outputFormat: 'text',
  };
}

async function decision(planner: Config['planner']) {
  const fixture = createStopContinueFixture(undefined, { builtCli: true });
  const stop = new AbortController();
  const { config } = loadConfig(fixture.projectDir);
  writeConfig(fixture.projectDir, { ...config, planner });
  const run = spawnCli({
    args: [
      'dist/cli.js',
      'start',
      'Add a greeting',
      '--json',
      '--allow-repo-runners',
      '--project',
      fixture.projectDir,
    ],
    signal: stop.signal,
    timeoutMs: 60_000,
    stateHome: fixture.stateHome,
    reapProjectDir: fixture.projectDir,
  });
  let earlyExit: string | undefined;
  void run.then((exit) => {
    earlyExit = exit.stderr + exit.stdout;
  });
  try {
    const result = await vi.waitFor(
      async () => {
        const sessionId = readActive(fixture.projectDir);
        if (!sessionId) {
          if (earlyExit !== undefined) return new Error(earlyExit);
          throw new Error('Waiting for the session');
        }
        const { events } = await readRunEvents({ projectDir: fixture.projectDir, sessionId });
        const first = events.find((event) =>
          ['seat_wait_started', 'seat_retry', 'recovery_prompted'].includes(event.type),
        );
        if (!first) throw new Error('Waiting for the recovery decision');
        return first;
      },
      { timeout: 45_000 },
    );
    if (result instanceof Error) throw result;
    return result;
  } finally {
    stop.abort();
    await run;
    cleanupTempDir(fixture.tmpDir);
  }
}

it('rereview F1: PLAN offers quota recovery when a cache delay follows the quota refusal', async () => {
  const planner = shell('Provider quota exceeded. Cache refresh failed; try again in 3 minutes.');
  expect(await decision(planner)).toMatchObject({
    type: 'recovery_prompted',
    issue: { reason: 'runner-usage-limit' },
  });
});

it('rereview F2: PLAN waits for a provider delay stated in the sentence after the limit', async () => {
  const first = await decision(shell('Rate limit exceeded. You can try again in 60 seconds.'));
  expect(first.type).toBe('seat_wait_started');
});

it('PLAN waits for the retry advice after a generic request failure', async () => {
  const planner = shell('Rate limit exceeded. The request failed. Try again in 60 seconds.');
  expect((await decision(planner)).type).toBe('seat_wait_started');
});
