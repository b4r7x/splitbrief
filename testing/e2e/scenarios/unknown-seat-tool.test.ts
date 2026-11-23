import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState, RUN_CREW } from '#testing/helpers/factories/workflow-state.js';
import { makeOpenAiSseResponse } from '#testing/helpers/faux/openai-sse.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { passingVerdict } from '#testing/helpers/typed-planner.js';
import { useTrustHome as createTrustHome } from '#testing/helpers/trust-home.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { configPath } from '../../../src/core/config/load/document.js';
import { SPLITBRIEF_DIR } from '../../../src/core/paths.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import { cli, createStopContinueFixture, readState } from '../helpers/stop-continue-fixture.js';

const CORRECTION = "unknown tool 'claud-code' — did you mean claude-code?";
const DISTANT_NAME = 'zebra-endpoint';
const NO_READY_CREW = 'No config found and no ready crew is available.';
const PLAN_PROVIDER = 'private-review';
const PLAN_BASE = 'https://plan.example.test/v1';
const REVIEW_BASE = 'https://review.example.test/v1';
const PLAN_FLAGS = [
  '--planner',
  PLAN_PROVIDER,
  '--planner-model',
  'fixture-plan',
  '--planner-api-base',
  PLAN_BASE,
];

function firstRunFixture() {
  const tmpDir = createTempDir('first-run-seat-tool');
  const { restore } = createTrustHome('first-run-seat-tool');
  const projectDir = join(tmpDir, 'project');
  createTestGitRepo(projectDir);
  const shimDir = join(tmpDir, 'bin');
  mkdirSync(shimDir);
  const calls = join(tmpDir, 'runner-calls');
  writeFakeNodeCli(
    shimDir,
    'codex',
    `require('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
  );
  const offline = join(tmpDir, 'offline.mjs');
  writeFileSync(
    offline,
    "globalThis.fetch = async () => { throw new Error('Network disabled in first-run replay'); };\n",
  );
  const restorePath = activateSafeCliShimPath(shimDir);
  onTestFinished(() => {
    restorePath();
    restore();
    cleanupTempDir(tmpDir);
  });
  return {
    projectDir,
    calls,
    run: (args: readonly string[]) =>
      spawnCli({
        args: ['--import', offline, 'dist/cli.js', ...args, '--project', projectDir],
        stateHome: join(tmpDir, 'state'),
        timeoutMs: 60_000,
      }),
  };
}

it.each([
  ...['--plain', '--json'].flatMap((mode) =>
    ['--planner', '--implementer', '--provider', '--reviewer'].map((flag) => ({
      command: `start ${mode} ${flag}`,
      args: ['start', 'smoke', mode, flag],
    })),
  ),
  { command: 'review --reviewer', args: ['review', '--reviewer'] },
])('$command rejects unknown tools before first-run discovery', async ({ args }) => {
  const { projectDir, calls, run } = firstRunFixture();
  writeFileSync(join(projectDir, 'init.txt'), 'changed');

  const close = await run([...args, 'claud-code']);
  const distant = await run([...args, DISTANT_NAME]);

  expect(close).toEqual({ exitCode: 1, stdout: '', stderr: `Error: ${CORRECTION}\n` });
  expect(distant).toEqual({
    exitCode: 1,
    stdout: '',
    stderr: `Error: unknown tool '${DISTANT_NAME}'\n`,
  });
  expect(existsSync(calls)).toBe(false);
  expect(existsSync(configPath(projectDir))).toBe(false);
});

it.each([
  { seat: 'omitted', args: [], diagnostic: NO_READY_CREW },
  { seat: 'recognized CLI', args: ['--planner', 'codex'], diagnostic: NO_READY_CREW },
  {
    seat: 'custom provider with an endpoint',
    args: [
      '--planner',
      DISTANT_NAME,
      '--planner-model',
      'fixture-model',
      '--planner-api-base',
      'https://review.example.test/v1',
    ],
    diagnostic: `${DISTANT_NAME} planner requires planner.apiKey`,
  },
])('discovers installed tools on first run with $seat', async ({ args, diagnostic }) => {
  const { calls, run } = firstRunFixture();

  const result = await run(['start', 'smoke', '--plain', ...args]);

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(diagnostic);
  expect(existsSync(calls)).toBe(true);
  expect(readFileSync(calls, 'utf8').split('\n')).toContain('["--version"]');
});

describe.each(['--plain', '--json'])('first-run custom crew via %s', (mode) => {
  it.each([
    { seat: 'omitted reviewer', flags: [], provider: undefined },
    {
      seat: 'model-only reviewer',
      flags: ['--reviewer-model', 'fixture-review'],
      provider: PLAN_PROVIDER,
    },
    {
      seat: 'explicit matching reviewer',
      flags: ['--reviewer', PLAN_PROVIDER, '--reviewer-model', 'fixture-review'],
      provider: PLAN_PROVIDER,
    },
    ...[PLAN_PROVIDER, 'separate-review'].map((provider) => ({
      seat: `reviewer ${provider} with its own endpoint`,
      flags: [
        '--reviewer',
        provider,
        '--reviewer-model',
        'fixture-review',
        '--reviewer-api-base',
        REVIEW_BASE,
      ],
      provider,
    })),
    {
      seat: 'catalog API reviewer',
      flags: ['--reviewer', 'llama-cpp', '--reviewer-model', 'fixture-review'],
      provider: undefined,
    },
    {
      seat: 'CLI reviewer with an API base flag',
      flags: ['--reviewer', 'codex', '--reviewer-api-base', REVIEW_BASE],
      provider: undefined,
    },
  ])('resolves the name before checking credentials for $seat', async ({ flags, provider }) => {
    const { projectDir, calls, run } = firstRunFixture();

    const result = await run(['start', 'smoke', mode, ...PLAN_FLAGS, ...flags]);

    const planner = `planner.apiKey: Custom provider ${PLAN_PROVIDER} planner requires planner.apiKey`;
    const reviewer =
      provider === undefined
        ? []
        : [`reviewer.apiKey: Custom provider ${provider} reviewer requires reviewer.apiKey`];
    const message = [planner, ...reviewer].join('\n');
    expect(result).toEqual(
      mode === '--json'
        ? {
            exitCode: 1,
            stdout: `${JSON.stringify({ type: 'error', message })}\n`,
            stderr: '',
          }
        : { exitCode: 1, stdout: '', stderr: `Error: ${message}\n` },
    );
    expect(readFileSync(calls, 'utf8').split('\n')).toContain('["--version"]');
    expect(existsSync(configPath(projectDir))).toBe(false);
  });

  it.each([
    { flag: '--reviewer', tool: 'claud-code', diagnostic: CORRECTION },
    { flag: '--implementer', tool: PLAN_PROVIDER, diagnostic: `unknown tool '${PLAN_PROVIDER}'` },
  ])('rejects $flag $tool before discovery', async ({ flag, tool, diagnostic }) => {
    const { projectDir, calls, run } = firstRunFixture();

    const result = await run(['start', 'smoke', mode, ...PLAN_FLAGS, flag, tool]);

    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: `Error: ${diagnostic}\n` });
    expect(existsSync(calls)).toBe(false);
    expect(existsSync(configPath(projectDir))).toBe(false);
  });

  it.each(['shell', 'agent'])(
    'keeps %s precedence when a reviewer endpoint is supplied',
    async (tool) => {
      const { projectDir, run } = firstRunFixture();

      const result = await run([
        'start',
        'smoke',
        mode,
        ...PLAN_FLAGS,
        '--reviewer',
        tool,
        '--reviewer-api-base',
        REVIEW_BASE,
      ]);

      expect(result).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: `Error: reviewer ${tool} kind requires 'command' field\n`,
      });
      expect(existsSync(configPath(projectDir))).toBe(false);
    },
  );
});

it.each([
  { diff: 'working tree', base: [] },
  { diff: '--base HEAD', base: ['--base', 'HEAD'] },
])('a clean first-run review of $diff skips discovery and model resolution', async ({ base }) => {
  const { projectDir, calls, run } = firstRunFixture();
  const result = await run(['review', ...base, '--reviewer', 'llama-cpp']);
  const withoutOverride = await run(['review', ...base]);

  const empty = { exitCode: 0, stdout: 'nothing to review\n', stderr: '' };
  expect(result).toEqual(empty);
  expect(withoutOverride).toEqual(empty);
  expect(existsSync(calls)).toBe(false);
  expect(existsSync(configPath(projectDir))).toBe(false);
});

function fixtureWithoutRunnerCalls() {
  const target = createStopContinueFixture(() => '', { isolation: 'none' });
  const { restore } = createTrustHome('unknown-seat-tool');
  const shimDir = join(target.tmpDir, 'bin');
  mkdirSync(shimDir);
  const calls = join(target.tmpDir, 'runner-calls');
  const recordCall = `require('node:fs').appendFileSync(${JSON.stringify(calls)}, 'call\n');`;
  writeFakeNodeCli(shimDir, 'claude', recordCall);
  writeFakeNodeCli(shimDir, 'codex', recordCall);
  const restorePath = activateSafeCliShimPath(shimDir);
  onTestFinished(() => {
    restorePath();
    restore();
    cleanupTempDir(target.tmpDir);
  });
  for (const name of ['planner', 'implementer']) {
    const script = join(target.projectDir, 'tools', `${name}.mjs`);
    writeFileSync(
      script,
      `import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
${recordCall}
${readFileSync(script, 'utf8')}`,
    );
  }
  return { target, calls };
}

it.each([
  { args: ['start', 'smoke', '--planner', 'claud-code'], json: false },
  { args: ['start', 'smoke', '--planner', 'claud-code'], json: true },
  { args: ['review', '--reviewer', 'claud-code'], json: false },
])('$args.0 rejects the misspelling before a runner call (JSON $json)', async ({ args, json }) => {
  const { target, calls } = fixtureWithoutRunnerCalls();
  const result = await cli(target, args, { json, timeoutMs: 60_000 });

  expect(result.exitCode, result.stdout + result.stderr).toBe(1);
  expect(result.stderr).toContain(`Error: ${CORRECTION}\n`);
  expect(result.stdout).toBe('');
  expect(existsSync(calls)).toBe(false);
});

it.each([false, true])(
  'refuses a misspelled switch and leaves the run parked (JSON %s)',
  async (json) => {
    const { target, calls } = fixtureWithoutRunnerCalls();
    const ref = { projectDir: target.projectDir, sessionId: 'parked-seat-switch' };
    const task = makeTask({ status: 'in_progress' });
    saveState(
      ref,
      makeImplState([task], {
        ...RUN_CREW,
        pendingRecovery: makeRecoveryIssue({
          reason: 'runner-usage-limit',
          phase: 'implementing',
          selectedImplementerProfile: undefined,
          availableActions: ['switch-seat', 'end-run'],
          recommendedAction: 'switch-seat',
          switchSeat: { seat: 'build', candidates: [{ tool: 'claude-code' }] },
        }),
      }),
    );
    writeFileSync(join(target.projectDir, SPLITBRIEF_DIR, 'active'), `${ref.sessionId}\n`);
    const before = readState(target, ref.sessionId);
    const config = loadConfig(target.projectDir).rawYaml;

    const result = await cli(
      target,
      ['continue', ref.sessionId, '--action', 'switch-seat:claud-code'],
      {
        json,
        timeoutMs: 60_000,
      },
    );

    expect(result.exitCode, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain(`Error: ${CORRECTION}\n`);
    expect(result.stdout).toBe('');
    const reopened = await cli(target, ['status']);
    expect(reopened.exitCode, reopened.stderr).toBe(0);
    expect(reopened.stdout).toContain(ref.sessionId);
    expect(reopened.stdout).toContain('OpenAI Codex CLI');
    expect(readState(target, ref.sessionId)).toEqual(before);
    expect(loadConfig(target.projectDir).rawYaml).toBe(config);
    expect(existsSync(calls)).toBe(false);
  },
);

it('uses the configured custom API reviewer when the compact flag names it', async () => {
  const { target, calls } = fixtureWithoutRunnerCalls();
  const model = 'fixture-review';
  const apiBase = 'https://review.example.test/v1';
  const requests = join(target.tmpDir, 'review-requests');
  const preload = join(target.tmpDir, 'replay-review.mjs');
  const completion = await makeOpenAiSseResponse([
    { content: JSON.stringify(passingVerdict({ kind: 'final', taskIds: [], criterionIds: [] })) },
    { usage: { prompt_tokens: 40, completion_tokens: 20 } },
  ]).text();
  writeFileSync(
    preload,
    `import { appendFileSync } from 'node:fs';
globalThis.fetch = async (input, options) => {
  const request = new Request(input, options);
  if (request.method === 'GET' && request.url === ${JSON.stringify(`${apiBase}/models`)}) {
    return Response.json({ object: 'list', data: [{ id: ${JSON.stringify(model)}, object: 'model' }] });
  }
  if (request.method === 'POST' && request.url === ${JSON.stringify(`${apiBase}/chat/completions`)}) {
    appendFileSync(${JSON.stringify(requests)}, (await request.json()).model + '\\n');
    return new Response(${JSON.stringify(completion)}, { headers: { 'Content-Type': 'text/event-stream' } });
  }
  throw new Error('Unexpected replay request: ' + request.method + ' ' + request.url);
};\n`,
  );
  vi.stubEnv('NODE_OPTIONS', `--import=${pathToFileURL(preload).href}`);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const provider = 'claud-code';
  writeConfig(target.projectDir, {
    ...loadConfig(target.projectDir).config,
    reviewer: {
      kind: 'api',
      provider,
      service: provider,
      offering: 'payg',
      model,
      contextLength: 200_000,
      apiBase,
      apiKey: 'fixture-key',
    },
  });

  const result = await cli(target, ['review', '--reviewer', provider]);

  expect(result.exitCode, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain('Verdict: pass');
  expect(readFileSync(requests, 'utf8')).toBe(`${model}\n`);
  expect(existsSync(calls)).toBe(false);
});
