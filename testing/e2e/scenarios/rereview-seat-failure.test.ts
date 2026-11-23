import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { HeadlessJsonRecordSchema } from '../../../src/engine/events/public-json.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { DEFAULT_PROCESS_STDERR_MAX_BYTES } from '../../../src/lib/process/spawn/types.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import {
  activateCompatibleCliShim,
  installCompatibleCliShim,
} from '#testing/helpers/compatible-cli-shim.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { cannotConsult } from '#testing/helpers/typed-planner.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import { cli, createStopContinueFixture } from '../helpers/stop-continue-fixture.js';

it('rr F1: headless BUILD reports the stdout sign-out after a startup banner', async () => {
  const refusal = 'Not logged in · Please run /login';
  const fixture = createStopContinueFixture(
    () => `
    for await (const chunk of process.stdin) void chunk;
    console.error('Loading workspace configuration.');
    console.log(${JSON.stringify(refusal)});
    process.exitCode = 1;
  `,
    {
      builtCli: true,
      isolation: 'none',
      consult: () => `(prompt) => /^# Consult on a failing task$/m.test(prompt)
      ? ${JSON.stringify(JSON.stringify(cannotConsult('The command needs attention.')))}
      : undefined`,
    },
  );
  onTestFinished(() => cleanupTempDir(fixture.tmpDir));
  const result = await cli(fixture, ['start', 'Add a greeting helper']);
  expect(result.exitCode).toBe(1);
  const sessionId = readActive(fixture.projectDir);
  if (sessionId === null) throw new Error(result.stderr || result.stdout);
  const { events } = await readRunEvents({ projectDir: fixture.projectDir, sessionId });
  const failed = events.find((event) => event.type === 'implementer_generate_failed');
  expect.soft(failed?.error).toContain(refusal);
  expect.soft(failed?.error).toContain('exited with code 1');
  expect(result.stderr).toContain('Seat down (runner-unauthenticated)');
});

const quota = { message: 'Quota exceeded', headers: { 'Retry-After': 429 } };
const invalidHeader = {
  message: 'Quota exceeded',
  'Retry-After': { error: 'Cache refresh failed. Try again in 60 seconds.' },
};
const cases = [
  [
    'F1: a startup banner preserves the stdout quota deadline',
    'console.error("Loading workspace configuration."); console.log("HTTP 429 Too Many Requests (Retry-After: 429)")',
    'wait',
  ],
  [
    'F2: pretty-printed quota response',
    'console.error(' + JSON.stringify(JSON.stringify(quota, null, 2)) + ')',
    'wait',
  ],
  [
    'F3: invalid header contains a cache error',
    'console.error(' + JSON.stringify(JSON.stringify(invalidHeader)) + ')',
    'runner-usage-limit',
  ],
  [
    'F4: the quota delay survives a long log and a manifest failure',
    `
    const fs = require('node:fs');
    fs.writeSync(2, 'HTTP 429 Too Many Requests (Retry-After: 429)\\n');
    const progress = 'working ' + 'x'.repeat(1000) + '\\n';
    for (let n = 0; n < ${DEFAULT_PROCESS_STDERR_MAX_BYTES}; n += progress.length) fs.writeSync(2, progress);
    fs.writeSync(2, 'Failed to open manifest.\\n');
  `,
    'wait',
  ],
  [
    'F5: a terminal HTTP 401 follows a 429',
    'console.error("HTTP 429 Too Many Requests\\nHTTP 401")',
    'runner-unauthenticated',
  ],
  [
    'F7: a terminal warning reports sign-out',
    'console.error("Warning: not logged in. Please run /login.")',
    'runner-unauthenticated',
  ],
  [
    'F8: an earlier quota delay survives a JSON manifest error',
    `
    console.error('HTTP 429 Too Many Requests\\nRetry-After: 429');
    console.error(JSON.stringify({level: 'error', message: 'Missing manifest.'}));
  `,
    'wait',
  ],
] as const;

it.each(cases)('rr %s', async (_name, script, expected) => {
  const fixture = createStopContinueFixture(undefined, { builtCli: true });
  const { config } = loadConfig(fixture.projectDir);
  writeConfig(fixture.projectDir, {
    ...config,
    planner: {
      kind: 'shell',
      command: 'node',
      args: ['-e', 'require("node:fs").readFileSync(0);' + script + ';process.exitCode = 1'],
      outputFormat: 'text',
    },
  });
  const stop = new AbortController();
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
  try {
    const decision = await vi.waitFor(
      async () => {
        const sessionId = readActive(fixture.projectDir);
        if (!sessionId) throw new Error('Waiting for the session');
        const { events } = await readRunEvents({ projectDir: fixture.projectDir, sessionId });
        for (const event of events) {
          if (event.type === 'seat_wait_started') return 'wait';
          if (event.type === 'seat_retry') return 'retry';
          if (event.type === 'recovery_prompted') return event.issue?.reason;
        }
        throw new Error('Waiting for the first recovery decision');
      },
      { timeout: 45_000 },
    );
    expect(decision).toBe(expected);
  } finally {
    stop.abort();
    await run;
    cleanupTempDir(fixture.tmpDir);
  }
});

function publicRecovery(stdout: string) {
  for (const line of stdout.trim().split('\n')) {
    const record = HeadlessJsonRecordSchema.parse(JSON.parse(line));
    if (record.type === 'event' && record.data.type === 'recovery_prompted')
      return record.data.issue?.reason;
  }
  throw new Error('Missing public recovery event');
}

it('rr F6: a failed result on exit zero saves the sign-in refusal', async () => {
  const fixture = createStopContinueFixture(undefined, { builtCli: true });
  onTestFinished(() => cleanupTempDir(fixture.tmpDir));
  const { config } = loadConfig(fixture.projectDir);
  writeConfig(fixture.projectDir, {
    ...config,
    planner: {
      kind: 'shell',
      command: 'node',
      args: [
        '-e',
        `
      require('node:fs').readFileSync(0);
      console.log(JSON.stringify({type:'result',is_error:true,result:'Request failed'}));
      console.error('Error: not logged in');
    `,
      ],
      outputFormat: 'stream-json',
    },
  });
  const result = await cli(fixture, ['start', 'Add a greeting'], { json: true, timeoutMs: 60_000 });
  const sessionId = readActive(fixture.projectDir);
  if (!sessionId) throw new Error(result.stderr || result.stdout);
  const { events } = await readRunEvents({ projectDir: fixture.projectDir, sessionId });
  const errors = events.filter(
    (event) => event.type === 'runner_call_error' && event.role === 'planner',
  );
  expect
    .soft(errors)
    .toMatchObject([{ error: { message: expect.stringContaining('not logged in') } }]);
  expect(publicRecovery(result.stdout)).toBe('runner-unauthenticated');
});

it.each([
  [
    'F9: a native planner records session expiry after a quota warning',
    2,
    'HTTP 429 Too Many Requests\nYour session ended. Please sign in.\n',
  ],
  [
    'F10: a native planner reports a sign-out on stdout before the protocol starts',
    1,
    'Not logged in · Please run /login\n',
  ],
] as const)('rr %s', async (_name, fd, words) => {
  const fixture = createStopContinueFixture(undefined, { builtCli: true });
  onTestFinished(() => cleanupTempDir(fixture.tmpDir));
  const bin = join(fixture.tmpDir, 'bin');
  mkdirSync(bin);
  const restore = activateCompatibleCliShim(
    installCompatibleCliShim({ directory: bin, tool: 'claude-code' }),
  );
  onTestFinished(restore);
  writeFakeNodeCli(
    bin,
    'claude',
    `
    const args = process.argv.slice(2);
    if (args.includes('--version')) console.log('claude ${CLI_TOOL_CATALOG['claude-code'].compatibility.testedVersion}');
    else if (args[0] === 'auth') console.log('{"loggedIn":true}');
    else process.stdin.once('data', () => {
      require('node:fs').writeSync(${fd}, ${JSON.stringify(words)});
      process.exit(1);
    });
  `,
  );
  const { config } = loadConfig(fixture.projectDir);
  writeConfig(fixture.projectDir, {
    ...config,
    planner: { kind: 'cli', tool: 'claude-code', model: 'sonnet' },
  });
  const result = await cli(fixture, ['start', 'Add a greeting'], { json: true, timeoutMs: 60_000 });
  const sessionId = readActive(fixture.projectDir);
  if (!sessionId) throw new Error(result.stderr || result.stdout);
  const { events } = await readRunEvents({ projectDir: fixture.projectDir, sessionId });
  const failure = events.find((event) => event.type === 'runner_call_error');
  expect.soft(failure?.error.code).toBe('unauthenticated');
  expect(publicRecovery(result.stdout)).toBe('runner-unauthenticated');
});
