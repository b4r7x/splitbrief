import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { writeConfig } from '#testing/helpers/config-io.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import type { Config } from '../../../src/core/schemas/config.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import { createStopContinueFixture } from '../helpers/stop-continue-fixture.js';

const result = {
  type: 'result',
  is_error: true,
  result: "You've hit your session limit · resets 5pm (UTC)",
};

function shell(script: string, outputFormat: 'text' | 'stream-json'): Config['planner'] {
  return {
    kind: 'shell',
    command: 'node',
    args: ['-e', script + '; process.exitCode = 1;'],
    outputFormat,
  };
}

async function decision(planner: Config['planner'], feature = 'Add a greeting', preload?: string) {
  const fixture = createStopContinueFixture(undefined, { builtCli: true });
  const stop = new AbortController();
  const { config } = loadConfig(fixture.projectDir);
  writeConfig(fixture.projectDir, { ...config, planner });
  const args: string[] = [];
  if (preload) {
    const path = join(fixture.tmpDir, 'provider.mjs');
    writeFileSync(path, preload);
    args.push('--import', path);
  }
  const run = spawnCli({
    args: [
      ...args,
      'dist/cli.js',
      'start',
      feature,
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

it('review F1: PLAN offers quota recovery when a cache header precedes the refusal', async () => {
  const planner = shell(
    "require('node:fs').readFileSync(0); console.error('Cache refresh failed (Retry-After: 3600). Provider quota exceeded.')",
    'text',
  );
  expect(await decision(planner)).toMatchObject({
    type: 'recovery_prompted',
    issue: { reason: 'runner-usage-limit' },
  });
});

it('review F2: PLAN waits for the Retry-After header on a provider response with advice', async () => {
  const planner = {
    kind: 'api',
    provider: 'lm-studio',
    service: 'lm-studio',
    offering: 'local',
    apiBase: 'http://127.0.0.1:1234/v1',
    model: 'fixture-model',
    contextLength: 200_000,
  } as const;
  const provider = `globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.pathname === '/api/v1/models') {
      return Response.json({models: [{key: 'fixture-model', type: 'llm',
        loaded_instances: [{id: 'fixture-model', context_length: 200000}]}]});
    }
    if (url.pathname.endsWith('/models')) return Response.json({data: [{id: 'fixture-model'}]});
    if (url.pathname.endsWith('/chat/completions')) {
      return Response.json({error: {message: 'Too Many Requests. Reduce the request rate'}},
        {status: 429, headers: {'Retry-After': '60'}});
    }
    throw new Error('Unexpected request: ' + url.pathname);
  };`;
  const first = await decision(planner, 'Add a greeting', provider);
  expect(first.type === 'recovery_prompted' ? first.reason : first.type).toBe('seat_wait_started');
});

it('review F3: PLAN ignores a stream-json result copied from the prompt', async () => {
  const line = JSON.stringify(result);
  const planner = shell(
    `const lines = require('node:fs').readFileSync(0, 'utf8').split('\\n');
    const example = lines.find(line => line === ${JSON.stringify(line)});
    if (!example) throw new Error('The planner did not receive the example line');
    console.log(example)`,
    'stream-json',
  );
  const feature = 'Explain the following tool output:\n' + line + '\nUse it as a parsing example.';
  const first = await decision(planner, feature);
  expect(JSON.stringify(first)).not.toContain('The planner did not receive the example line');
  expect(first).toMatchObject({
    type: 'recovery_prompted',
    issue: { reason: 'planner-call-failed' },
  });
});

it('review F4: PLAN uses the parsed reset when a tool input mentions a 401', async () => {
  const record = {
    ...result,
    permission_denials: [
      {
        tool_name: 'Grep',
        tool_use_id: 'search',
        tool_input: { pattern: 'HTTP 401 Unauthorized' },
      },
    ],
  };
  const planner = shell(
    "require('node:fs').readFileSync(0); console.log(" +
      JSON.stringify(JSON.stringify(record)) +
      ')',
    'stream-json',
  );
  const first = await decision(planner);
  expect(first.type === 'recovery_prompted' ? first.reason : first.type).toBe('seat_wait_started');
});
