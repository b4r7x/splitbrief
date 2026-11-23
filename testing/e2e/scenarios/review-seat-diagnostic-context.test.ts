import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import {
  activateCompatibleCliShim,
  installCompatibleCliShim,
} from '#testing/helpers/compatible-cli-shim.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import { cli, createStopContinueFixture } from '../helpers/stop-continue-fixture.js';

const cases = [
  {
    name: 'F1: a stdout quota refusal after a manifest error has no JSON delay',
    stdout: '{"message":"Quota exceeded","upstream":{"Retry-After":429}}',
    stderr: 'Failed to open manifest.',
    reason: 'runner-usage-limit',
  },
  {
    name: 'a stdout quota diagnostic halts without a JSON delay',
    stdout: '{"message":"Quota exceeded","upstream":{"Retry-After":429}}',
    stderr: '',
    reason: 'runner-usage-limit',
  },
  {
    name: 'an earlier 429 on stderr keeps its delay after a manifest error',
    stderr: 'HTTP 429 Too Many Requests\nRetry-After: 429\nFailed to open manifest.',
    reason: 'wait',
  },
  {
    name: 'F2: multiline header data cannot cause a quota halt',
    stderr: JSON.stringify(
      { 'Retry-After': { upstream: 'HTTP 429' }, message: 'Missing manifest.' },
      null,
      2,
    ),
    reason: 'planner-call-failed',
  },
  {
    name: 'F3: a compact structured stderr refusal requests sign-in',
    stderr:
      'Checking the workspace index.\n'.repeat(170) +
      JSON.stringify({
        scopes: Array.from({ length: 140 }, (_, i) => 'projects/team-' + i),
        type: 'authentication_error',
        resources: Array.from({ length: 140 }, (_, i) => 'projects/repo-' + i),
      }),
    reason: 'runner-unauthenticated',
  },
  {
    name: 'F7: a final sign-out takes precedence over an earlier quota warning',
    stderr:
      'HTTP 429 Too Many Requests\n' +
      'Checking the workspace index.\n'.repeat(170) +
      'Error: not logged in. Details: ' +
      'workspace '.repeat(160),
    reason: 'runner-unauthenticated',
  },
  {
    name: 'F4: an unrelated cache delay leaves the quota halt available',
    stderr: 'Provider quota exceeded.\nCache refresh failed: HTTP 503 {"Retry-After":3600}',
    reason: 'runner-usage-limit',
  },
];

it.each(cases)('review $name', async ({ stdout, stderr, reason }) => {
  const fixture = createStopContinueFixture(undefined, { builtCli: true });
  const stop = new AbortController();
  const { config } = loadConfig(fixture.projectDir);
  const script = [
    'require("node:fs").readFileSync(0)',
    `console.error(${JSON.stringify(stderr)})`,
    `console.log(${JSON.stringify(stdout ?? '')})`,
    'process.exitCode = 1',
  ].join(';');
  writeConfig(fixture.projectDir, {
    ...config,
    planner: { kind: 'shell', command: 'node', args: ['-e', script], outputFormat: 'text' },
  });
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
        const event = events.find((row) =>
          ['seat_retry', 'seat_wait_started', 'recovery_prompted'].includes(row.type),
        );
        if (!event) throw new Error('Waiting for the recovery decision');
        return event;
      },
      { timeout: 45_000 },
    );
    expect(decision).toMatchObject(
      reason === 'wait'
        ? { type: 'seat_wait_started' }
        : { type: 'recovery_prompted', issue: { reason } },
    );
  } finally {
    stop.abort();
    await run;
    cleanupTempDir(fixture.tmpDir);
  }
});

it('review F5: the saved native CLI call treats the missing manifest as an ordinary exit', async () => {
  const fixture = createStopContinueFixture(undefined, { builtCli: true });
  const bin = join(fixture.tmpDir, 'bin');
  mkdirSync(bin);
  const shim = installCompatibleCliShim({ directory: bin, tool: 'claude-code' });
  const restore = activateCompatibleCliShim(shim);
  try {
    writeFakeNodeCli(
      bin,
      'claude',
      `
      const args = process.argv.slice(2);
      if (args.includes('--version')) console.log('claude ${CLI_TOOL_CATALOG['claude-code'].compatibility.testedVersion}');
      else if (args[0] === 'auth') console.log('{"loggedIn":true}');
      else {
        process.stdin.once('data', () => {
          console.error('{"Retry-After":{"status":429},"message":"Missing manifest."}');
          process.exit(1);
        });
      }
    `,
    );
    const { config } = loadConfig(fixture.projectDir);
    writeConfig(fixture.projectDir, {
      ...config,
      planner: { kind: 'cli', tool: 'claude-code', model: 'sonnet' },
    });
    const result = await cli(fixture, ['start', 'Add a greeting'], {
      json: true,
      timeoutMs: 60_000,
    });
    const sessionId = readActive(fixture.projectDir);
    if (!sessionId) throw new Error(result.stderr);
    const { events } = await readRunEvents({ projectDir: fixture.projectDir, sessionId });
    const failure = events.find((row) => row.type === 'runner_call_error');
    expect(failure?.error.code).toBe('non-zero-exit');
  } finally {
    restore();
    cleanupTempDir(fixture.tmpDir);
  }
});

it('review F6: the saved planner call contains one terminal sign-in diagnostic', async () => {
  const fixture = createStopContinueFixture(undefined, { builtCli: true });
  try {
    const { config } = loadConfig(fixture.projectDir);
    const script = [
      'require("node:fs").readFileSync(0)',
      'console.log(JSON.stringify({ type: "result", is_error: true, result: "Request failed" }))',
      'console.error("Error: not logged in")',
      'process.exitCode = 1',
    ].join(';');
    writeConfig(fixture.projectDir, {
      ...config,
      planner: {
        kind: 'shell',
        command: 'node',
        args: ['-e', script],
        outputFormat: 'stream-json',
      },
    });
    const result = await cli(fixture, ['start', 'Add a greeting'], {
      json: true,
      timeoutMs: 60_000,
    });
    expect(result.stdout).toContain('runner-unauthenticated');
    const sessionId = readActive(fixture.projectDir);
    if (!sessionId) throw new Error('Missing the halted run');
    const { events } = await readRunEvents({ projectDir: fixture.projectDir, sessionId });
    const call = events.find(
      (event) => event.type === 'runner_call_started' && event.role === 'planner',
    );
    if (call?.type !== 'runner_call_started') throw new Error('Missing the planner call');
    const messages = events.flatMap((event) =>
      event.type === 'runner_call_error' && event.callId === call.callId
        ? [event.error.message]
        : [],
    );
    expect(messages).toEqual([expect.stringContaining('not logged in')]);
  } finally {
    cleanupTempDir(fixture.tmpDir);
  }
});
