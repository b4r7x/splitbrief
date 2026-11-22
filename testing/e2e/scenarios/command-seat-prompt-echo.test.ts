import { expect, it, onTestFinished, vi } from 'vitest';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import { createStopContinueFixture, readState } from '../helpers/stop-continue-fixture.js';

const LIMIT_LINE = 'Error: HTTP 429 Too Many Requests. Retry-After: 172800';

it.each([
  ['ends at the echo', '', ''],
  ['prints a standalone ANSI reset after the echo', '', '\u001b[0m\n'],
  ['echoes after carriage-return progress and prints an ANSI reset', 'Working…\r', '\u001b[0m\n'],
])('reports a failed PLAN command when it %s', async (_, progress, trailer) => {
  const fixture = createStopContinueFixture(undefined, {
    isolation: 'none',
    consult: () => `(prompt) => {
      const line = prompt.split('\\n').find((line) => line === ${JSON.stringify(LIMIT_LINE)});
      if (line === undefined) throw new Error('The request line is missing from stdin');
      process.exitCode = 1;
      return ${JSON.stringify(progress)} + line + '\\n' + ${JSON.stringify(trailer)};
    }`,
  });
  onTestFinished(() => cleanupTempDir(fixture.tmpDir));

  const controller = new AbortController();
  let result: Awaited<ReturnType<typeof spawnCli>> | undefined;
  const run = spawnCli({
    args: [
      'dist/cli.js',
      'start',
      `Handle this example refusal:\n${LIMIT_LINE}\nExplain the reset.`,
      '--plain',
      '--allow-repo-runners',
      '--project',
      fixture.projectDir,
    ],
    stateHome: fixture.stateHome,
    signal: controller.signal,
    timeoutMs: 60_000,
    reapProjectDir: fixture.projectDir,
  }).then((outcome) => {
    result = outcome;
    return outcome;
  });

  try {
    const wait = await vi.waitFor(
      () => {
        if (result !== undefined) return undefined;
        const sessionId = readActive(fixture.projectDir);
        if (sessionId === null) throw new Error('Expected an active session');
        const wait = readState(fixture, sessionId).seatWait;
        if (wait === undefined) throw new Error('Expected the command to finish or wait');
        return wait;
      },
      { timeout: 30_000 },
    );

    expect(wait).toBeUndefined();
    expect(result?.exitCode, result?.stderr).toBe(1);
    expect(result?.stderr).toContain('Seat down (planner-call-failed)');
    expect(result?.stderr).toContain('node exited with code 1');
  } finally {
    controller.abort();
    await run;
  }
});
