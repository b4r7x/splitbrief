import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as deadline } from 'node:timers/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isMap, parseDocument } from 'yaml';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { configPath } from '../../../src/core/config/load/document.js';
import { confinedAtomicWriteFileForTest } from '../../../src/lib/fs/atomic-write/write.js';
import { SECURE_FILE_MODE } from '../../../src/lib/fs/secure.js';
import { HeadlessJsonRecordSchema } from '../../../src/engine/events/public-json.js';
import { sessionsRoot } from '../../../src/core/paths.js';
import { publicSessionReference } from '../../../src/core/sessions/id.js';
import { loadState } from '../../../src/core/state/persistence.js';
import {
  readSeatIdentities,
  seatIdentitiesFromConfig,
} from '../../../src/core/state/seats/record.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { detectAvailableCliTools } from '../../../src/engine/detection/detect.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import {
  detectionPresentation,
  rememberDetectedTools,
} from '#testing/helpers/factories/detection.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome as createTrustHome } from '#testing/helpers/trust-home.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import {
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

const PRIMARY_MODEL = 'gpt-5-codex';
const FALLBACK_MODEL = 'gpt-6.1-sol';
const BUILD_REPLY = `mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Implemented the greeting helper.' } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 40 } }));`;
const SHELL_BUILD_REPLY = `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
console.log('Implemented the greeting helper.');`;
const PLAN_OR_REVIEW_REPLY = `const { spawnSync } = require('node:child_process');
const reply = spawnSync(process.execPath, ['./tools/planner.mjs'], { input: prompt, encoding: 'utf8' });
if (reply.status !== 0) throw new Error(reply.stderr);
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: reply.stdout } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 40 } }));`;
let fixture: StopContinueFixture | undefined;
let restorePath: (() => void) | undefined;
let trustHome: ReturnType<typeof createTrustHome> | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  restorePath?.();
  trustHome?.restore();
  if (fixture !== undefined) cleanupTempDir(fixture.tmpDir);
  fixture = undefined;
  restorePath = undefined;
  trustHome = undefined;
});

function codexFixture(
  body: (target: StopContinueFixture) => string,
  implementerScript?: (() => string) | undefined,
) {
  fixture = createStopContinueFixture(implementerScript ?? (() => ''), {
    isolation: 'none',
    builtCli: true,
  });
  const target = fixture;
  trustHome = createTrustHome('e2e-seat-fallback-home');
  mkdirSync(join(trustHome.home, '.codex'), { recursive: true });
  writeFileSync(join(trustHome.home, '.codex', 'auth.json'), '{"fixture":true}\n');
  const binDir = join(target.tmpDir, 'bin');
  mkdirSync(binDir);
  const callsPath = join(target.tmpDir, 'seat-calls.jsonl');
  writeFakeNodeCli(
    binDir,
    'codex',
    `const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('codex ${CLI_TOOL_CATALOG.codex.compatibility.testedVersion}');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  console.log('Logged in using ChatGPT');
  process.exit(0);
}
if (!args.includes('exec')) throw new Error('Unexpected codex invocation: ' + args.join(' '));
const prompt = readFileSync(0, 'utf8');
const model = args[args.indexOf('--model') + 1];
appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify({ model }) + '\\n');
${body(target)}`,
  );
  restorePath = activateSafeCliShimPath(binDir);
  return { target, callsPath };
}

async function runFixture(
  target: StopContinueFixture,
  detection: 'remembered' | 'none' = 'remembered',
  startFlags: readonly string[] = [],
) {
  if (detection === 'remembered') {
    const cliTools = await detectAvailableCliTools({
      projectDir: target.projectDir,
      tools: ['codex'],
    });
    expect(detectionPresentation(cliTools[0])?.diagnostic.state).toBe('ready');
    await rememberDetectedTools(target.projectDir, cliTools);
  }
  const offlinePreload = join(target.tmpDir, 'offline.mjs');
  writeFileSync(
    offlinePreload,
    "globalThis.fetch = async () => { throw new Error('Network disabled in fallback E2E'); };\n",
  );
  vi.stubEnv('NODE_OPTIONS', `--import=${offlinePreload}`);
  const options = {
    timeoutMs: 90_000,
    reapProjectDir: target.projectDir,
  };
  const run = await cli(target, ['start', 'smoke', ...startFlags], options);
  const sessions = readdirSync(sessionsRoot(target.projectDir));
  expect(sessions).toHaveLength(1);
  const ref = { projectDir: target.projectDir, sessionId: sessions[0] ?? '' };
  const state = loadState(ref);
  return { run, state, ref };
}

function recordedCalls(callsPath: string) {
  return readFileSync(callsPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

function plannerBlock(rawYaml: string): string {
  const planner = parseDocument(rawYaml).get('planner', true);
  if (!isMap(planner) || planner.range == null) throw new Error('Expected the planner YAML block');
  return rawYaml.slice(rawYaml.indexOf('planner:'), planner.range[2]);
}

describe('e2e: declared seat fallback', () => {
  it.each([
    {
      name: 'review F1: continue accepts the same reviewer override with an unchanged config',
      mode: 'same-override',
    },
    {
      name: 'continue takes the fallback without the start reviewer override',
      mode: 'no-override',
    },
    {
      name: 'continue switches REVIEW explicitly with the reviewer override',
      mode: 'explicit-override',
    },
    {
      name: 'continue switches REVIEW explicitly after the reviewer is removed',
      mode: 'explicit-removal',
    },
  ] as const)('$name', async ({ mode }) => {
    const { target, callsPath } = codexFixture(
      () => `if (model === ${JSON.stringify(PRIMARY_MODEL)}) {
  console.log(JSON.stringify({ type: 'error', message: 'Insufficient Balance' }));
  process.exit(1);
}
if (prompt.includes('Final Implementation Review')) {
  const reply = require('node:child_process').execFileSync(process.execPath, ['tools/planner.mjs'], { input: prompt, encoding: 'utf8' });
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: reply } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 40 } }));
} else {
${BUILD_REPLY}
}`,
    );
    const config = loadConfig(target.projectDir).config;
    const fallback = { tool: 'codex', model: FALLBACK_MODEL } as const;
    const removed = mode === 'explicit-removal';
    writeConfig(target.projectDir, {
      ...config,
      planner: { ...config.planner, fallback },
      implementer: { kind: 'cli', ...fallback, contextLength: 200_000 },
      ...(removed && { reviewer: { kind: 'cli', tool: 'codex', model: PRIMARY_MODEL, fallback } }),
    });
    const before = loadConfig(target.projectDir);
    if (!removed) expect(before.config.reviewer).toBeUndefined();
    const flags = ['--reviewer', 'codex', '--reviewer-model', PRIMARY_MODEL];
    const options = { json: true, timeoutMs: 90_000 };
    const start = await cli(
      target,
      ['start', 'review', ...flags, '--on-seat-down', 'halt'],
      options,
    );
    const [sessionId] = readdirSync(sessionsRoot(target.projectDir));
    if (!sessionId) throw new Error(start.stderr);
    const ref = { projectDir: target.projectDir, sessionId };
    const halt = loadState(ref)?.pendingRecovery;
    expect(halt?.switchSeat, start.stdout).toMatchObject({
      seat: 'review',
      auto: { candidate: fallback },
    });
    expect(loadConfig(target.projectDir).rawBytes).toEqual(before.rawBytes);

    if (removed) writeConfig(target.projectDir, { ...before.config, reviewer: undefined });
    const callCount = recordedCalls(callsPath).length;
    const explicit = removed || mode === 'explicit-override';
    const result = await cli(
      target,
      [
        'continue',
        sessionId,
        ...(mode === 'no-override' || removed ? [] : flags),
        ...(explicit ? ['--action', `switch-seat:codex:${FALLBACK_MODEL}`] : []),
      ],
      options,
    );
    expect(result.stdout).not.toContain('the config changed during the switch');
    const repeatsHaltedModel = mode === 'same-override';
    expect(recordedCalls(callsPath)[callCount]).toEqual({
      model: repeatsHaltedModel ? PRIMARY_MODEL : FALLBACK_MODEL,
    });
    const switches = loadState(ref)?.seatSwitches ?? [];
    const fallbackSwitch = expect.objectContaining({
      seat: 'review',
      auto: !explicit,
      toSeat: fallback,
    });
    if (repeatsHaltedModel) {
      expect(switches, `${result.stdout}\n${result.stderr}`).toEqual([fallbackSwitch]);
    } else {
      expect(switches, `${result.stdout}\n${result.stderr}`).toContainEqual(fallbackSwitch);
    }
  });

  it('review F2: an automatic seat switch can start while its halt hook waits for recovery', async () => {
    const { target, callsPath } = codexFixture(
      (fixture) => `
if (model === ${JSON.stringify(PRIMARY_MODEL)}) {
  console.log(JSON.stringify({ type: 'error', message: 'Insufficient Balance' }));
  process.exit(1);
}
writeFileSync(${JSON.stringify(join(fixture.tmpDir, 'fallback-running'))}, '');
${BUILD_REPLY}`,
    );
    const marker = join(target.tmpDir, 'fallback-running');
    const hook = `
const { existsSync, watchFile, unwatchFile } = require('node:fs');
const marker = ${JSON.stringify(marker)};
watchFile(marker, { interval: 25 }, check);
function check() {
  if (existsSync(marker)) unwatchFile(marker, check);
}
check();
`;
    const { config } = loadConfig(target.projectDir);
    writeConfig(target.projectDir, {
      ...config,
      implementer: {
        kind: 'cli',
        tool: 'codex',
        model: PRIMARY_MODEL,
        contextLength: 200_000,
        fallback: { tool: 'codex', model: FALLBACK_MODEL },
      },
      hooks: {
        on_halt: [{ command: 'node', args: ['-e', hook], timeout_ms: 10_000, on_failure: 'warn' }],
      },
    });
    const offline = join(target.tmpDir, 'offline.mjs');
    writeFileSync(offline, "globalThis.fetch = async () => { throw new Error('Offline'); };\n");
    vi.stubEnv('NODE_OPTIONS', `--import=${offline}`);
    const run = await cli({ ...target, builtCli: true }, ['start', 'smoke', '--allow-hooks']);
    expect(run.exitCode, run.stderr).toBe(0);
    expect(recordedCalls(callsPath)).toEqual([{ model: PRIMARY_MODEL }, { model: FALLBACK_MODEL }]);
    expect(run.stderr).not.toContain('hook timed out');
  });

  it('halts BUILD, switches once, and completes the same run on the fallback model', async () => {
    const { target, callsPath } = codexFixture(
      () => `if (model === ${JSON.stringify(PRIMARY_MODEL)}) {
  console.log(JSON.stringify({ type: 'error', message: 'Insufficient Balance' }));
  process.exit(1);
}
if (model !== ${JSON.stringify(FALLBACK_MODEL)}) throw new Error('Unexpected model: ' + model);
if (!args.includes('model_reasoning_effort=high')) throw new Error('Expected high effort on the fallback');
${BUILD_REPLY}`,
    );

    const gitignore = readFileSync(join(target.projectDir, '.gitignore'));
    const config = loadConfig(target.projectDir).config;
    writeConfig(target.projectDir, {
      ...config,
      implementer: {
        kind: 'cli',
        tool: 'codex',
        model: PRIMARY_MODEL,
        contextLength: 200_000,
        fallback: { tool: 'codex', model: FALLBACK_MODEL, effort: 'high' },
      },
    });
    expect(readFileSync(join(target.projectDir, '.gitignore'))).toEqual(gitignore);
    const { run, state, ref } = await runFixture(target);
    expect(
      run.exitCode,
      `${run.stdout}\n${run.stderr}\n${JSON.stringify(state?.pendingRecovery, null, 2)}`,
    ).toBe(0);
    expect(run.stdout).toContain('task T001: done');
    expect(state?.phase).toBe('complete');
    expect(state?.pendingRecovery).toBeUndefined();
    expect(state?.tasks[0]?.status).toBe('done');
    expect(`${run.stdout}\n${run.stderr}`).not.toMatch(/seat changed/);
    expect(readSeatIdentities(ref)).toEqual(
      seatIdentitiesFromConfig(loadConfig(target.projectDir).config),
    );
    expect(state?.seatSwitches).toEqual([
      expect.objectContaining({
        seat: 'build',
        from: 'OpenAI Codex CLI · GPT-5 Codex',
        to: 'OpenAI Codex CLI · GPT-6.1-Sol · high',
        cause: 'runner-usage-limit',
        auto: true,
      }),
    ]);
    expect(recordedCalls(callsPath)).toEqual([{ model: PRIMARY_MODEL }, { model: FALLBACK_MODEL }]);
    expect(loadConfig(target.projectDir).config.implementer).toMatchObject({
      kind: 'cli',
      tool: 'codex',
      model: FALLBACK_MODEL,
      effort: 'high',
      fallback: { tool: 'codex', model: PRIMARY_MODEL },
    });
    const rawYaml = readFileSync(configPath(target.projectDir), 'utf8');
    const implementer = parseDocument(rawYaml).get('implementer', true);
    if (!isMap(implementer) || implementer.range == null) {
      throw new Error('Expected the implementer YAML block');
    }
    expect(
      rawYaml.slice(rawYaml.indexOf('implementer:'), implementer.range[2]).split('\n'),
    ).toEqual([
      'implementer:',
      '  kind: cli',
      '  tool: codex',
      `  model: ${FALLBACK_MODEL}`,
      '  effort: high',
      '  context_length: 200000',
      '  fallback:',
      '    tool: codex',
      `    model: ${PRIMARY_MODEL}`,
      '',
    ]);
    expect(readFileSync(target.greetPath, 'utf8')).toBe(GREET_SOURCE);
    expect(readFileSync(join(target.projectDir, '.gitignore'))).toEqual(gitignore);
  });

  const switchModes = ['automatic fallback', 'explicit seat switch'] as const;

  it.each([
    {
      name: 'review F2: continue keeps an older review halt when its saved seat was removed',
      seat: 'review',
      removed: true,
    },
    {
      name: 'review F2: continue keeps an older build halt when its saved seat was removed',
      seat: 'build',
      removed: true,
    },
    {
      name: 'continue keeps an older review halt after a config edit with REVIEW still present',
      seat: 'review',
      removed: false,
    },
  ] as const)('$name', async ({ seat, removed }) => {
    const { target } = codexFixture(
      () => `if (model === ${JSON.stringify(PRIMARY_MODEL)}) {
  console.log(JSON.stringify({ type: 'error', message: 'Insufficient Balance' }));
  process.exit(1);
}
${BUILD_REPLY}`,
    );
    const fallback = { tool: 'codex', model: FALLBACK_MODEL } as const;
    const halted = {
      kind: 'cli',
      tool: 'codex',
      model: PRIMARY_MODEL,
      contextLength: 200_000,
      fallback,
    } as const;
    const base = {
      ...loadConfig(target.projectDir).config,
      implementer: { kind: 'cli' as const, ...fallback, contextLength: 200_000 },
    };
    writeConfig(
      target.projectDir,
      seat === 'review'
        ? { ...base, reviewer: halted }
        : { ...base, implementerProfiles: { default: 'default', profiles: { default: halted } } },
    );
    const options = { json: true, timeoutMs: 90_000 };
    const start = await cli(target, ['start', 'old offer', '--on-seat-down', 'halt'], options);
    const [sessionId] = readdirSync(sessionsRoot(target.projectDir));
    if (!sessionId) throw new Error(start.stderr);
    const ref = { projectDir: target.projectDir, sessionId };
    const state = loadState(ref);
    const halt = state?.pendingRecovery;
    if (!state || !halt?.switchSeat) throw new Error(start.stdout);
    expect(halt.switchSeat).toMatchObject({ seat, auto: { candidate: fallback } });
    const { seatIdentity: _newField, ...olderOffer } = halt.switchSeat;
    const olderHalt = { ...halt, switchSeat: olderOffer };
    saveState(ref, { ...state, pendingRecovery: olderHalt });
    writeConfig(
      target.projectDir,
      removed ? base : { ...base, reviewer: { ...halted, model: FALLBACK_MODEL } },
    );

    const result = await cli(target, ['continue', sessionId], options);
    expect(
      result.stdout.split('\n').filter((line) => line.includes('"type":"seat_switched"')),
    ).toEqual([]);
    expect(result.stdout).toContain('the config changed during the switch');
    expect(loadState(ref)?.pendingRecovery).toEqual(olderHalt);
  });

  it.each(switchModes)('stops an %s at a held config lock', stopAtHeldConfigLock, 120_000);

  async function stopAtHeldConfigLock(mode: (typeof switchModes)[number]) {
    const { target, callsPath } = codexFixture(
      () => `if (model === ${JSON.stringify(PRIMARY_MODEL)}) {
  console.log(JSON.stringify({ type: 'error', message: 'Insufficient Balance' }));
  process.exit(1);
}
${BUILD_REPLY}`,
    );
    const config = loadConfig(target.projectDir).config;
    writeConfig(target.projectDir, {
      ...config,
      implementer: {
        kind: 'cli',
        tool: 'codex',
        model: PRIMARY_MODEL,
        contextLength: 200_000,
        fallback: { tool: 'codex', model: FALLBACK_MODEL },
      },
    });
    const available = await detectAvailableCliTools({
      projectDir: target.projectDir,
      tools: ['codex'],
    });
    await rememberDetectedTools(target.projectDir, available);
    let command = ['start', 'smoke'];
    if (mode === 'explicit seat switch') {
      const halted = await cli(target, ['start', 'smoke', '--on-seat-down', 'halt'], {
        json: true,
        timeoutMs: 60_000,
      });
      expect(halted.exitCode, halted.stderr).toBe(1);
      const [sessionId] = readdirSync(sessionsRoot(target.projectDir));
      if (sessionId === undefined) throw new Error('Missing saved run');
      command = ['continue', sessionId, '--action', `switch-seat:codex:${FALLBACK_MODEL}`];
    }
    const before = loadConfig(target.projectDir);
    const path = configPath(target.projectDir);
    const holding = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const releaseReason = new Error('Release lock without replacing config');
    const owner = confinedAtomicWriteFileForTest(
      path,
      before.rawBytes,
      { mode: SECURE_FILE_MODE, expectedRevision: before.revision },
      {
        compare: async () => {
          holding.resolve();
          await release.promise;
          throw releaseReason;
        },
      },
    ).catch((cause: unknown) => cause);
    await holding.promise;
    const preload = join(target.tmpDir, 'interrupt-at-config-lock.mjs');
    writeFileSync(
      preload,
      String.raw`
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const link = fs.link;
let waiting = false;
fs.link = async (from, to) => {
  try {
    return await link(from, to);
  } catch (error) {
    if (!waiting && error.code === 'EEXIST' && to.endsWith('.config.yaml.cas.lock')) {
      waiting = true;
      process.stderr.write('Waiting for config lock\n');
      process.kill(process.pid, 'SIGINT');
    }
    throw error;
  }
};
syncBuiltinESMExports();
`,
    );
    const child = spawn(
      process.execPath,
      [
        '--import',
        preload,
        'dist/cli.js',
        ...command,
        '--json',
        '--allow-repo-runners',
        '--project',
        target.projectDir,
      ],
      {
        env: { ...process.env, XDG_STATE_HOME: target.stateHome },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const closed = once(child, 'close');
    const trying = Promise.withResolvers<void>();
    const stderr = createInterface({ input: child.stderr });
    let diagnostics = '';
    let stdout = '';
    stderr.on('line', (line) => {
      diagnostics += line + '\n';
      if (line === 'Waiting for config lock') trying.resolve();
    });
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    const watchdog = new AbortController();
    try {
      await Promise.race([
        trying.promise,
        closed.then(() => {
          throw new Error(diagnostics || 'Run left before waiting for config');
        }),
        deadline(30_000, undefined, { signal: watchdog.signal }).then(() => {
          throw new Error(diagnostics || 'Run did not reach the config lock');
        }),
      ]);
      const stopped = await Promise.race([
        closed,
        deadline(5_000, 'config wait did not stop', { signal: watchdog.signal }),
      ]);
      if (typeof stopped === 'string') throw new Error(stopped);
      expect(stopped, diagnostics).toEqual([130, null]);
      const records = stdout
        .trim()
        .split('\n')
        .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
      expect(records.at(-1)).toMatchObject({ type: 'result', outcome: 'stopped', exitCode: 130 });
      const [sessionId] = readdirSync(sessionsRoot(target.projectDir));
      if (sessionId === undefined) throw new Error('Missing saved run');
      const state = loadState({ projectDir: target.projectDir, sessionId });
      expect(state?.pendingRecovery).toMatchObject({
        reason: 'runner-usage-limit',
        switchSeat: { auto: { candidate: { tool: 'codex', model: FALLBACK_MODEL } } },
      });
      expect(state?.seatSwitches ?? []).toEqual([]);
      expect(loadConfig(target.projectDir).rawYaml).toBe(before.rawYaml);
      expect(recordedCalls(callsPath)).toEqual([{ model: PRIMARY_MODEL }]);
    } finally {
      watchdog.abort();
      release.resolve();
      expect(await owner).toBe(releaseReason);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
      stderr.close();
    }
  }

  function interruptedSwitchFixture(sessionId: string) {
    const { target } = codexFixture(() => 'throw new Error("An interrupted run cannot build");');
    const projectDir = realpathSync(target.projectDir);
    const ref = { projectDir, sessionId };
    const { config } = loadConfig(projectDir);
    writeConfig(projectDir, {
      ...config,
      implementer: { kind: 'cli', tool: 'codex', model: PRIMARY_MODEL },
    });
    const candidate = { tool: 'codex', model: FALLBACK_MODEL };
    const task = makeTask();
    saveState(
      ref,
      makeImplState([task], {
        pendingRecovery: makeRecoveryIssue({
          reason: 'runner-usage-limit',
          seat: 'build',
          taskId: task.id,
          selectedImplementerProfile: undefined,
          availableActions: ['switch-seat', 'end-run'],
          recommendedAction: 'switch-seat',
          switchSeat: { seat: 'build', candidates: [candidate] },
        }),
      }),
    );
    return { target, ref, candidate };
  }

  it('stops an interactive seat switch on SIGTERM while runner trust is pending', async () => {
    const { target, ref } = interruptedSwitchFixture('interrupted-trust-prompt');
    const { projectDir, sessionId } = ref;
    const before = loadConfig(projectDir).rawYaml;
    const pendingRecovery = loadState(ref)?.pendingRecovery;
    const preload = join(target.tmpDir, 'interactive-stdin.mjs');
    writeFileSync(
      preload,
      "process.stdin.isTTY = true;\nglobalThis.fetch = async () => { throw new Error('Network disabled in fallback E2E'); };\n",
    );
    const child = spawn(
      process.execPath,
      [
        '--import',
        preload,
        'dist/cli.js',
        'continue',
        sessionId,
        '--action',
        `switch-seat:codex:${FALLBACK_MODEL}`,
        '--allow-repo-runners',
        '--project',
        projectDir,
      ],
      { env: { ...process.env, XDG_STATE_HOME: target.stateHome }, stdio: 'pipe' },
    );
    const closed = once(child, 'close');
    const prompted = Promise.withResolvers<void>();
    let diagnostics = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      diagnostics += chunk;
      if (diagnostics.includes('to trust this exact configured runner: ')) prompted.resolve();
    });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    const watchdog = new AbortController();
    try {
      await Promise.race([
        prompted.promise,
        closed.then(() => {
          throw new Error(`Run exited before asking for runner trust.\n${stdout}\n${diagnostics}`);
        }),
        deadline(30_000, undefined, { signal: watchdog.signal }).then(() => {
          throw new Error(`Runner trust question did not appear.\n${diagnostics}`);
        }),
      ]);
      expect(child.kill('SIGTERM')).toBe(true);
      const stopped = await Promise.race([
        closed,
        deadline(5_000, 'Runner trust question stayed open after SIGTERM', {
          signal: watchdog.signal,
        }),
      ]);
      expect(stopped, diagnostics).toEqual([143, null]);
      expect(diagnostics).toContain(`Run ${sessionId} stopped.`);
      expect(stdout).toBe('');
      expect(loadConfig(projectDir).rawYaml).toBe(before);
      const state = loadState(ref);
      expect(state?.pendingRecovery).toEqual(pendingRecovery);
      expect(state?.seatSwitches ?? []).toEqual([]);
    } finally {
      watchdog.abort();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    }
  });

  async function interruptSwitchAfterReplacement(sessionId: string, flags: string[]) {
    const { target, ref, candidate } = interruptedSwitchFixture(sessionId);
    const { projectDir } = ref;
    await trustDeclaredRunners({
      projectDir,
      config: loadConfig(projectDir).config,
      pathEnv: process.env.PATH ?? '',
    });
    const path = configPath(projectDir);
    const preload = join(target.tmpDir, 'interrupt-config-sync.mjs');
    writeFileSync(
      preload,
      `import fs from 'node:fs/promises';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { dirname } from 'node:path';
process.stdin.isTTY = true;
globalThis.fetch = async () => { throw new Error('Network disabled in fallback E2E'); };
const config = ${JSON.stringify(path)};
const { open, rename } = fs;
let replaced = false;
fs.rename = async (from, to) => {
  await rename(from, to);
  if (to === config) replaced = true;
};
fs.open = async (...args) => {
  const handle = await open(...args);
  if (replaced && args[0] === dirname(config)) {
    replaced = false;
    const sync = handle.sync.bind(handle);
    handle.sync = async () => {
      // The CLI always has a process exit handler. Keep the sync pending if it alone sees SIGINT.
      const switchOwnsSignal = process.listenerCount('SIGINT') > 1;
      const received = once(process, 'SIGINT');
      process.stdin.resume();
      process.kill(process.pid, 'SIGINT');
      await received;
      if (!switchOwnsSignal) await new Promise(() => {});
      process.stdin.pause();
      await sync();
    };
  }
  return handle;
};
syncBuiltinESMExports();
`,
    );
    const publicRef = publicSessionReference(sessionId);
    const stopped = await spawnCli({
      args: [
        '--import',
        preload,
        'dist/cli.js',
        'continue',
        publicRef,
        '--action',
        `switch-seat:codex:${FALLBACK_MODEL}`,
        '--allow-repo-runners',
        '--project',
        projectDir,
        ...flags,
      ],
      stateHome: target.stateHome,
      reapProjectDir: projectDir,
      timeoutMs: 30_000,
    });
    expect(stopped.exitCode, stopped.stderr).toBe(130);
    expect(loadConfig(projectDir).config.implementer).toMatchObject(candidate);
    const state = loadState(ref);
    expect(state?.pendingRecovery).toBeUndefined();
    expect(state?.seatSwitches).toEqual([
      expect.objectContaining({ seat: 'build', auto: false, toSeat: candidate }),
    ]);
    return { stopped, publicRef };
  }

  it('commits the interactive seat switch when SIGINT arrives after replacement', async () => {
    const { stopped, publicRef } = await interruptSwitchAfterReplacement('interrupted-switch', []);
    expect(stopped.stderr).toContain(
      `Run ${publicRef} stopped. Continue with: splitbrief continue ${publicRef}`,
    );
    expect(stopped.stdout).toBe('');
  });

  it('prints only the public reference when SIGINT stops a plain seat switch', async () => {
    const credential = `pypi-${'x'.repeat(100)}`;
    const legacyId = `older-${credential}`;
    const { stopped, publicRef } = await interruptSwitchAfterReplacement(legacyId, ['--plain']);
    expect(publicRef).toMatch(/^run:[a-f0-9]{64}$/);
    expect(stopped.stderr).toContain(
      `Run ${publicRef} stopped. Continue with: splitbrief continue ${publicRef}`,
    );
    expect(stopped.stderr).not.toContain(credential);
  });

  it('switches BUILD to its fallback when the project remembers no detection', async () => {
    const { target, callsPath } = codexFixture(
      () => `if (model === ${JSON.stringify(PRIMARY_MODEL)}) {
  console.log(JSON.stringify({ type: 'error', message: 'Insufficient Balance' }));
  process.exit(1);
}
if (model !== ${JSON.stringify(FALLBACK_MODEL)}) throw new Error('Unexpected model: ' + model);
${BUILD_REPLY}`,
    );
    const config = loadConfig(target.projectDir).config;
    writeConfig(target.projectDir, {
      ...config,
      implementer: {
        kind: 'cli',
        tool: 'codex',
        model: PRIMARY_MODEL,
        contextLength: 200_000,
        fallback: { tool: 'codex', model: FALLBACK_MODEL },
      },
    });
    expect(existsSync(join(target.projectDir, '.splitbrief', 'detection-cache.json'))).toBe(false);

    const { run, state } = await runFixture(target, 'none');

    expect(
      run.exitCode,
      `${run.stdout}\n${run.stderr}\n${JSON.stringify(state?.pendingRecovery, null, 2)}`,
    ).toBe(0);
    expect(state?.phase).toBe('complete');
    expect(state?.seatSwitches).toEqual([
      expect.objectContaining({ seat: 'build', cause: 'runner-usage-limit', auto: true }),
    ]);
    expect(recordedCalls(callsPath)).toEqual([{ model: PRIMARY_MODEL }, { model: FALLBACK_MODEL }]);
  });

  it('switches inherited REVIEW using PLAN fallback and preserves the planner YAML bytes', async () => {
    const { target, callsPath } = codexFixture(
      () => `const reviewing = prompt.includes('Final Implementation Review');
if (reviewing && model === ${JSON.stringify(PRIMARY_MODEL)}) {
  console.log(JSON.stringify({ type: 'error', message: 'Insufficient Balance' }));
  process.exit(1);
}
if (model !== (reviewing ? ${JSON.stringify(FALLBACK_MODEL)} : ${JSON.stringify(PRIMARY_MODEL)})) {
  throw new Error('Unexpected model: ' + model);
}
${PLAN_OR_REVIEW_REPLY}`,
      () => SHELL_BUILD_REPLY,
    );
    const config = loadConfig(target.projectDir).config;
    writeConfig(target.projectDir, {
      ...config,
      planner: {
        kind: 'cli',
        tool: 'codex',
        model: PRIMARY_MODEL,
        fallback: { tool: 'codex', model: FALLBACK_MODEL },
      },
    });
    const file = configPath(target.projectDir);
    const rawYaml = readFileSync(file, 'utf8').replace(
      'planner:\n',
      'planner:\n  # PLAN keeps this comment\n',
    );
    writeFileSync(file, rawYaml);
    const plannerBefore = loadConfig(target.projectDir).config.planner;
    expect(loadConfig(target.projectDir).config.reviewer).toBeUndefined();

    const { run, state, ref } = await runFixture(target);
    expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(0);
    expect(state?.phase).toBe('complete');
    expect(state?.pendingRecovery).toBeUndefined();
    expect(`${run.stdout}\n${run.stderr}`).not.toMatch(/seat changed/);
    expect(readSeatIdentities(ref)).toEqual(
      seatIdentitiesFromConfig(loadConfig(target.projectDir).config),
    );
    expect(state?.seatSwitches).toEqual([
      expect.objectContaining({
        seat: 'review',
        from: 'OpenAI Codex CLI · GPT-5 Codex',
        to: 'OpenAI Codex CLI · GPT-6.1-Sol',
        auto: true,
      }),
    ]);
    expect(recordedCalls(callsPath)).toEqual([
      { model: PRIMARY_MODEL },
      { model: PRIMARY_MODEL },
      { model: FALLBACK_MODEL },
    ]);
    const recorded = loadConfig(target.projectDir).config;
    expect(recorded.reviewer).toEqual({
      kind: 'cli',
      tool: 'codex',
      model: FALLBACK_MODEL,
      fallback: { tool: 'codex', model: PRIMARY_MODEL },
    });
    expect(recorded.planner).toEqual(plannerBefore);
    const recordedYaml = readFileSync(file, 'utf8');
    expect(plannerBlock(recordedYaml)).toBe(plannerBlock(rawYaml));
    expect(recordedYaml).toContain('planner:\n  # PLAN keeps this comment');
  });

  it('applies a fallback saved by the primary call before its next halt', async () => {
    const { target, callsPath } = codexFixture(
      (target) => `if (model === ${JSON.stringify(PRIMARY_MODEL)}) {
  const file = ${JSON.stringify(configPath(target.projectDir))};
  const rawYaml = readFileSync(file, 'utf8');
  if (rawYaml.includes('fallback:')) throw new Error('The run must start without a fallback');
  writeFileSync(file, rawYaml.replace('implementer:\\n', 'implementer:\\n  fallback:\\n    tool: codex\\n    model: ${FALLBACK_MODEL}\\n'));
  console.log(JSON.stringify({ type: 'error', message: 'Insufficient Balance' }));
  process.exit(1);
}
if (model !== ${JSON.stringify(FALLBACK_MODEL)}) throw new Error('Unexpected model: ' + model);
${BUILD_REPLY}`,
    );
    const config = loadConfig(target.projectDir).config;
    writeConfig(target.projectDir, {
      ...config,
      implementer: { kind: 'cli', tool: 'codex', model: PRIMARY_MODEL, contextLength: 200_000 },
    });
    expect(loadConfig(target.projectDir).config.implementer.fallback).toBeUndefined();

    const { run, state } = await runFixture(target);
    expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(0);
    expect(state?.phase).toBe('complete');
    expect(state?.pendingRecovery).toBeUndefined();
    expect(state?.seatSwitches).toEqual([
      expect.objectContaining({ seat: 'build', auto: true, to: 'OpenAI Codex CLI · GPT-6.1-Sol' }),
    ]);
    expect(recordedCalls(callsPath)).toEqual([{ model: PRIMARY_MODEL }, { model: FALLBACK_MODEL }]);
    expect(loadConfig(target.projectDir).config.implementer).toEqual({
      kind: 'cli',
      tool: 'codex',
      model: FALLBACK_MODEL,
      contextLength: 200_000,
      fallback: { tool: 'codex', model: PRIMARY_MODEL },
    });
    expect(readFileSync(target.greetPath, 'utf8')).toBe(GREET_SOURCE);
  });

  it('keeps the halt pending when the primary call leaves an invalid config', async () => {
    const invalidYaml = 'version: 3\nplanner:\n  kind: cli\n  tool: invalid-tool\n';
    const { target, callsPath } = codexFixture(
      (
        target,
      ) => `writeFileSync(${JSON.stringify(configPath(target.projectDir))}, ${JSON.stringify(invalidYaml)});
console.log(JSON.stringify({ type: 'error', message: 'Insufficient Balance' }));
process.exit(1);`,
    );
    const config = loadConfig(target.projectDir).config;
    writeConfig(target.projectDir, {
      ...config,
      implementer: {
        kind: 'cli',
        tool: 'codex',
        model: PRIMARY_MODEL,
        contextLength: 200_000,
        fallback: { tool: 'codex', model: FALLBACK_MODEL },
      },
    });

    const { run, state } = await runFixture(target);
    expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(1);
    expect(state?.pendingRecovery).toMatchObject({
      reason: 'runner-usage-limit',
      status: 'awaiting-user',
    });
    expect(state?.pendingRecovery?.details).toContain(
      'fallback: not read · config.yaml does not load',
    );
    expect(state?.seatSwitches ?? []).toEqual([]);
    expect(recordedCalls(callsPath)).toEqual([{ model: PRIMARY_MODEL }]);
    expect(readFileSync(configPath(target.projectDir), 'utf8')).toBe(invalidYaml);
  });
});

describe('e2e: continue a halted REVIEW seat', () => {
  const plannerModel = 'gpt-5.1-codex';
  const editedReviewerModel = 'gpt-5.2-codex';
  const continueModel = 'gpt-6.2-astra';

  async function haltReview(source: 'config' | 'start flag') {
    const { target, callsPath } = codexFixture(
      () => `if (prompt.includes('Final Implementation Review') && model === ${JSON.stringify(PRIMARY_MODEL)}) {
  console.log(JSON.stringify({ type: 'error', message: 'Insufficient Balance' }));
  process.exit(1);
}
${PLAN_OR_REVIEW_REPLY}`,
      () => SHELL_BUILD_REPLY,
    );
    const { config } = loadConfig(target.projectDir);
    const planner = {
      kind: 'cli',
      tool: 'codex',
      model: plannerModel,
      fallback: { tool: 'codex', model: FALLBACK_MODEL },
    } as const;
    writeConfig(target.projectDir, {
      ...config,
      planner,
      ...(source === 'config' && { reviewer: { ...planner, model: PRIMARY_MODEL } }),
    });
    const file = configPath(target.projectDir);
    const yamlAtStart = readFileSync(file, 'utf8');
    const reviewerFlags =
      source === 'start flag' ? ['--reviewer', 'codex', '--reviewer-model', PRIMARY_MODEL] : [];
    const { run, state, ref } = await runFixture(target, 'remembered', [
      '--on-seat-down',
      'halt',
      ...reviewerFlags,
    ]);
    expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(1);
    expect(state?.pendingRecovery).toMatchObject({
      reason: 'runner-usage-limit',
      switchSeat: {
        seat: 'review',
        from: { tool: 'codex', model: PRIMARY_MODEL },
        auto: { candidate: { tool: 'codex', model: FALLBACK_MODEL } },
      },
    });
    expect(readFileSync(file, 'utf8')).toBe(yamlAtStart);
    const callsAtHalt = recordedCalls(callsPath);
    expect(callsAtHalt.at(-1)).toEqual({ model: PRIMARY_MODEL });
    return { target, file, yamlAtStart, ref, callsPath, callsAtHalt };
  }

  async function continueReview(
    halted: Awaited<ReturnType<typeof haltReview>>,
    flags: readonly string[] = [],
  ) {
    const { target, ref, callsPath, callsAtHalt } = halted;
    const resumed = await cli(target, ['continue', ref.sessionId, ...flags]);
    const output = `${resumed.stdout}\n${resumed.stderr}`;
    expect(resumed.exitCode, output).toBe(0);
    expect(resumed.stdout, output).toContain('review: passed');
    return {
      calls: recordedCalls(callsPath).slice(callsAtHalt.length),
      switches: loadState(ref)?.seatSwitches,
    };
  }

  it('uses the continue reviewer flag after the saved reviewer changes', async () => {
    const halted = await haltReview('config');
    const { config } = loadConfig(halted.target.projectDir);
    writeConfig(halted.target.projectDir, {
      ...config,
      reviewer: { kind: 'cli', tool: 'codex', model: editedReviewerModel },
    });

    const { calls } = await continueReview(halted, ['--reviewer-model', continueModel]);

    expect(calls).toEqual([{ model: continueModel }]);
  });

  it('uses the REVIEW fallback after a config comment and a start reviewer flag', async () => {
    const halted = await haltReview('start flag');
    writeFileSync(halted.file, `${halted.yamlAtStart}\n# Keep the current crew\n`);

    const { calls, switches } = await continueReview(halted);

    expect({ calls, switches }).toEqual({
      calls: [{ model: FALLBACK_MODEL }],
      switches: [
        expect.objectContaining({
          seat: 'review',
          auto: true,
          toSeat: { tool: 'codex', model: FALLBACK_MODEL },
        }),
      ],
    });
  });

  it('uses the continue reviewer flag over the saved fallback with unchanged config', async () => {
    const halted = await haltReview('config');

    const { calls } = await continueReview(halted, ['--reviewer-model', continueModel]);

    expect(calls).toEqual([{ model: continueModel }]);
  });

  it('review F1: retries the halted model when continue explicitly selects it', async () => {
    const { target, ref, callsPath, callsAtHalt } = await haltReview('config');
    await cli(target, ['continue', ref.sessionId, '--reviewer-model', PRIMARY_MODEL]);
    expect(recordedCalls(callsPath)[callsAtHalt.length]).toEqual({ model: PRIMARY_MODEL });
  });

  it('review F2: saves the reviewer that halted as the reverse fallback after a comment', async () => {
    const halted = await haltReview('start flag');
    writeFileSync(halted.file, `${halted.yamlAtStart}\n# Keep the current crew\n`);
    await continueReview(halted);
    expect(loadConfig(halted.target.projectDir).config.reviewer).toMatchObject({
      model: FALLBACK_MODEL,
      fallback: { tool: 'codex', model: PRIMARY_MODEL },
    });
  });

  it('review F3: an explicit reviewer switch keeps the continue effort flag', async () => {
    const halted = await haltReview('config');
    await continueReview(halted, [
      '--action',
      `switch-seat:codex:${FALLBACK_MODEL}`,
      '--reviewer-effort',
      'high',
    ]);
    expect(readSeatIdentities(halted.ref)?.ids?.review.axes).toContain('high');
  });

  it('review F4: reviewer settings keep the model inherited from the continue planner flag', async () => {
    const halted = await haltReview('start flag');
    const { calls } = await continueReview(halted, [
      '--planner-model',
      continueModel,
      '--reviewer-args=--color=never',
    ]);
    expect(calls).toEqual([{ model: continueModel }]);
  });

  it('review F5: an ignored effort flag keeps the automatic reviewer fallback', async () => {
    const { target } = codexFixture(
      () => `if (model === ${JSON.stringify(PRIMARY_MODEL)}) {
  console.log(JSON.stringify({ type: 'error', message: 'Insufficient Balance' }));
  process.exit(1);
}
${PLAN_OR_REVIEW_REPLY}`,
      () => SHELL_BUILD_REPLY,
    );
    const { config } = loadConfig(target.projectDir);
    const fallback = { tool: 'codex', model: FALLBACK_MODEL } as const;
    writeConfig(target.projectDir, { ...config, reviewer: { ...config.planner, fallback } });
    const { state, ref } = await runFixture(target, 'remembered', [
      '--on-seat-down',
      'halt',
      '--reviewer',
      'codex',
      '--reviewer-model',
      PRIMARY_MODEL,
    ]);
    expect(state?.pendingRecovery?.switchSeat?.auto?.candidate).toEqual(fallback);
    const resumed = await cli(target, ['continue', ref.sessionId, '--reviewer-effort', 'high']);
    expect(resumed.exitCode, resumed.stdout + resumed.stderr).toBe(0);
    expect(loadState(ref)?.seatSwitches?.[0]).toMatchObject({ toSeat: fallback, auto: true });
  });

  it('review rr-h8m F1: a continue flag that repeats the halted runner records no seat switch', async () => {
    const halted = await haltReview('config');
    const { calls, switches } = await continueReview(halted, ['--reviewer-model', PRIMARY_MODEL]);
    expect(calls[0]).toEqual({ model: PRIMARY_MODEL });
    expect(
      (switches ?? []).filter((record) => record.from === record.to),
      JSON.stringify(switches, null, 2),
    ).toEqual([]);
  });
});
