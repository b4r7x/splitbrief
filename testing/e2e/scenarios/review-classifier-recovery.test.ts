import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { openHaltedRun, settleOpenedRuns } from '../helpers/halted-run-screen.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import { cli, createStopContinueFixture } from '../helpers/stop-continue-fixture.js';
import corpus from '../../fixtures/seat-failure/classifier-corpus.json' with { type: 'json' };

const reset = '2026-11-21T17:00:00.000Z';
const accountHalt = { type: 'recovery_prompted', issue: { reason: 'runner-usage-limit' } };
const clockWait = { type: 'seat_wait_started', resetAt: reset };

function fixtureFor(
  seat: string,
  diagnostic: string,
  outputFormat: 'text' | 'stream-json' = 'text',
) {
  const write =
    outputFormat === 'stream-json'
      ? `console.log(${JSON.stringify(JSON.stringify({ type: 'result', is_error: true, result: diagnostic }))});`
      : `console.error(${JSON.stringify(diagnostic)});`;
  const run = `process.stdin.resume(); process.stdin.on('end', () => { ${write} process.exitCode = 1; });`;
  const fixture = createStopContinueFixture(seat === 'build' ? () => run : undefined, {
    builtCli: true,
  });
  if (seat === 'plan') {
    const { config } = loadConfig(fixture.projectDir);
    writeConfig(fixture.projectDir, {
      ...config,
      planner: { kind: 'shell', command: 'node', args: ['-e', run], outputFormat },
    });
  }
  return fixture;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

it.each([
  [
    'a 503 with a negative Retry-After',
    'plan',
    corpus.samples['rr-c1c-negative-503'].message,
    { type: 'seat_retry', delayMs: 2000 },
  ],
  [
    'a manifest error with a Retry-After suffix',
    'plan',
    corpus.samples['rr-c1d-invalid-suffix'].message,
    { type: 'recovery_prompted', issue: { reason: 'planner-call-failed' } },
  ],
  [
    'a 429 with a daily quota reset',
    'plan',
    'HTTP 429 Too Many Requests\nChecking workspace.\nDaily quota resets at 5pm (UTC).',
    clockWait,
  ],
  [
    'a 429 with a cache retry hint',
    'build',
    'HTTP 429 Too Many Requests\nChecking workspace.\nCache refresh failed. Try again in 3 minutes.',
    accountHalt,
  ],
  [
    'a session limit with a Retry-After line',
    'plan',
    "You've hit your session limit · resets 5pm (UTC)\nRetry-After: 10 minutes",
    clockWait,
  ],
  [
    'a 429 reset with a sync retry hint',
    'plan',
    'API Error: Request rejected (429). Your limit resets at 5pm (UTC). Background sync failed. Try again in 3 minutes.',
    clockWait,
  ],
  [
    'a quota refusal with a cache Retry-After',
    'plan',
    corpus.samples['acceptance-b24'].message,
    accountHalt,
  ],
  [
    'a stream-json session limit',
    'plan',
    "You've hit your session limit · resets 5pm (UTC)",
    clockWait,
    'stream-json',
  ],
] as const)(
  'after %s, start publishes the correct %s recovery decision',
  async (_id, seat, diagnostic, expected, outputFormat?: 'stream-json') => {
    const fixture = fixtureFor(seat, diagnostic, outputFormat);
    const clock = join(fixture.tmpDir, 'clock.mjs');
    writeFileSync(
      clock,
      `const RealDate = Date;
    const offset = RealDate.parse('2026-11-21T10:00:00Z') - RealDate.now();
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])); }
      static now() { return RealDate.now() + offset; }
    };`,
    );
    vi.stubEnv('TZ', 'UTC');
    const stop = new AbortController();
    const run = spawnCli({
      args: [
        '--import',
        clock,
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
    try {
      const decision = await vi.waitFor(
        async () => {
          const sessionId = readActive(fixture.projectDir);
          if (!sessionId) throw new Error('waiting for the session');
          const { events } = await readRunEvents({ projectDir: fixture.projectDir, sessionId });
          const event = events.find(
            (row) =>
              row.type === 'seat_retry' ||
              row.type === 'seat_wait_started' ||
              row.type === 'recovery_prompted',
          );
          if (!event) throw new Error('waiting for a retry, wait or halt');
          return event;
        },
        { timeout: 45_000 },
      );
      expect(decision).toMatchObject(expected);
    } finally {
      stop.abort();
      await run;
      cleanupTempDir(fixture.tmpDir);
    }
  },
);

it('JSON retains the remedy and the halt panel shows the diagnostic on one line', async () => {
  const remedy = 'Ask the organization owner to renew access.';
  const scopes = Array.from({ length: 20 }, (_, i) => 'projects/team-' + i + '/read').join(', ');
  const fixture = fixtureFor(
    'plan',
    'HTTP 401 Unauthorized. Requested scopes: ' + scopes + '. ' + remedy,
  );
  try {
    const exit = await cli(fixture, ['start', 'Add a greeting'], { json: true, timeoutMs: 60_000 });
    const record = exit.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .find((row) => row.type === 'recovery_required');
    expect(record?.providerMessage).toContain(remedy);
    expect(exit.stderr).toMatch(
      /Custom Shell reported: HTTP 401 Unauthorized[^\n]*…\nRecommended:/,
    );
    const { screen } = await openHaltedRun(fixture, {
      heading: 'Seat down',
      viewport: { cols: 160, rows: 55, isSmall: false },
    });
    try {
      const frame = stripAnsiStyles(screen.lastFrame());
      const panel = frame.slice(frame.lastIndexOf('Seat down'));
      expect(panel).toMatch(/Custom Shell reported: HTTP 401 Unauthorized[^\n]*…/);
      expect(panel).toContain('Try again');
    } finally {
      screen.unmount();
      await settleOpenedRuns();
    }
  } finally {
    cleanupTempDir(fixture.tmpDir);
  }
});

it.each([
  [
    'a JSON header array with a manifest error',
    corpus.samples['rr-c1d-json-array'].message,
    'planner-call-failed',
  ],
  [
    'a quota body with two Retry-After values',
    corpus.samples['rr-c1d-quoted-conflict'].message,
    'wait',
  ],
  [
    'a batch number that contains 429',
    corpus.samples['rr-c1b-false-429'].message,
    'planner-call-failed',
  ],
  [
    'a sign-in error after a long log',
    'Checking the workspace index.\n'.repeat(170) +
      'Tool diagnostic: Error: not logged in. Details: ' +
      'workspace '.repeat(160),
    'runner-unauthenticated',
  ],
] as const)(
  'start selects the recovery for the actual command failure in %s',
  async (_id, stderr, reason) => {
    const fixture = fixtureFor('plan', stderr);
    const controller = new AbortController();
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
      signal: controller.signal,
      stateHome: fixture.stateHome,
      reapProjectDir: fixture.projectDir,
      timeoutMs: 60_000,
    });
    try {
      const decision = await vi.waitFor(
        async () => {
          const sessionId = readActive(fixture.projectDir);
          if (!sessionId) throw new Error('Waiting for the run');
          const { events } = await readRunEvents({ projectDir: fixture.projectDir, sessionId });
          const first = events.find((event) =>
            ['seat_wait_started', 'seat_retry', 'recovery_prompted'].includes(event.type),
          );
          if (!first) throw new Error('Waiting for the recovery decision');
          return first;
        },
        { timeout: 45_000 },
      );
      expect(decision).toMatchObject(
        reason === 'wait'
          ? { type: 'seat_wait_started' }
          : { type: 'recovery_prompted', issue: { reason } },
      );
    } finally {
      controller.abort();
      await run;
      cleanupTempDir(fixture.tmpDir);
    }
  },
);

it('a signed-out planner has the same explanation in its saved call and halt', async () => {
  const fixture = fixtureFor('plan', 'Error: not logged in');
  try {
    const { config } = loadConfig(fixture.projectDir);
    writeConfig(fixture.projectDir, {
      ...config,
      planner: {
        kind: 'shell',
        command: 'node',
        outputFormat: 'stream-json',
        args: [
          '-e',
          'require("fs").readFileSync(0); console.log(JSON.stringify({type:"result",is_error:true,result:"Request failed"})); console.error("Error: not logged in"); process.exitCode=1;',
        ],
      },
    });
    const result = await cli(fixture, ['start', 'Add a greeting'], {
      json: true,
      timeoutMs: 60_000,
    });
    expect(result.stdout).toContain('runner-unauthenticated');
    const sessionId = readActive(fixture.projectDir);
    if (!sessionId) throw new Error('Missing the halted session');
    const { events } = await readRunEvents({ projectDir: fixture.projectDir, sessionId });
    const errors = events.filter((event) => event.type === 'runner_call_error');
    expect(errors.at(-1)?.error.message).toContain('Error: not logged in');
  } finally {
    cleanupTempDir(fixture.tmpDir);
  }
});
