import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import { createStopContinueFixture, readState } from '../helpers/stop-continue-fixture.js';

const refusal =
  'HTTP 429 Too Many Requests. Your limit resets at 5pm. Background sync failed. Try again in 3 minutes.';

afterEach(() => {
  vi.unstubAllEnvs();
});

it('parks PLAN until the provider reset when stderr also reports a background retry', async () => {
  const target = createStopContinueFixture();
  const stop = new AbortController();
  try {
    const { config } = loadConfig(target.projectDir);
    writeConfig(target.projectDir, {
      ...config,
      planner: {
        kind: 'shell',
        command: 'node',
        args: [
          '-e',
          `require('node:fs').readFileSync(0); console.error(${JSON.stringify(refusal)}); process.exit(1)`,
        ],
        outputFormat: 'text',
      },
    });
    const clock = join(target.tmpDir, 'clock.mjs');
    writeFileSync(
      clock,
      `const WallClock = Date;
       const offset = WallClock.parse('2026-11-21T10:00:00Z') - WallClock.now();
       globalThis.Date = class extends WallClock {
         constructor(...args) { super(...(args.length === 0 ? [Date.now()] : args)); }
         static now() { return WallClock.now() + offset; }
       };`,
    );
    vi.stubEnv('TZ', 'UTC');
    const spawned = Promise.withResolvers<number | undefined>();
    const running = spawnCli({
      args: [
        '--import',
        clock,
        'dist/cli.js',
        'start',
        'Add a greeting',
        '--plain',
        '--allow-repo-runners',
        '--project',
        target.projectDir,
      ],
      stateHome: target.stateHome,
      timeoutMs: 30_000,
      signal: stop.signal,
      reapProjectDir: target.projectDir,
      onSpawn: spawned.resolve,
    });
    try {
      const wait = await vi.waitFor(
        () => {
          const sessionId = readActive(target.projectDir);
          if (sessionId === null) throw new Error('PLAN has not started');
          const seatWait = readState(target, sessionId).seatWait;
          if (seatWait === undefined) throw new Error('PLAN has not published its wait');
          return seatWait;
        },
        { timeout: 25_000 },
      );
      const pid = await spawned.promise;
      if (pid === undefined) throw new Error('The CLI did not start');
      process.kill(pid, 'SIGINT');
      const exit = await running;
      expect(exit.stdout, exit.stderr).toContain('waiting: Custom Shell · resets 17:00');
      expect(wait).toMatchObject({ seat: 'plan', resetAt: '2026-11-21T17:00:00.000Z' });
    } finally {
      stop.abort();
      await running;
    }
  } finally {
    cleanupTempDir(target.tmpDir);
  }
}, 40_000);
