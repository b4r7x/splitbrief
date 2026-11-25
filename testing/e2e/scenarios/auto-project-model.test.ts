import {
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { cliDetectionFor, rememberDetectedTools } from '#testing/helpers/factories/detection.js';
import { seedSignInFile } from '#testing/helpers/sign-in-home.js';
import { loadSeatSwapContext } from '../../../src/engine/orchestrator/recovery/seat/swap-context.js';
import { addEvent } from '../../../src/stores/workflow/actions/event.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import type { RunnerConfig } from '../../../src/core/config/accessors/runner-config.js';
import { configPath } from '../../../src/core/config/load/document.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { sessionsRoot } from '../../../src/core/paths.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { readRunRecord } from '../../../src/core/sessions/run/record-io.js';
import { readSeatIdentities } from '../../../src/core/state/seats/record.js';
import { HeadlessJsonRecordSchema } from '../../../src/engine/events/public-json.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { resolveRunningSeatLabel } from '../../../src/features/workflow/display/recorded-seat-identity.js';
import { hydrateRun } from '../../../src/features/workflow/run-history.js';
import { runViewStore } from '../../../src/stores/workflow/run-view.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import {
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  startAndSignal,
} from '../helpers/stop-continue-fixture.js';

const HOST_MODEL = 'opencode-go/host-a';
const PROJECT_MODEL = 'opencode-go/project-b';
const AUTO_SEAT = { kind: 'cli', tool: 'opencode', model: 'auto' } as const;
const CASE_TIMEOUT = 180_000;
const SIDECAR_URL = 'http://127.0.0.1:9';

afterEach(() => {
  vi.unstubAllEnvs();
  resetAllStores();
});

function setup(
  isolation: 'none' | 'worktree',
  stopOnFirstBuild = false,
  signedIn = true,
  servedModel?: string,
) {
  const target = createStopContinueFixture(() => '', { isolation, builtCli: true });
  onTestFinished(() => cleanupTempDir(target.tmpDir));
  const { projectDir } = target;
  createTestGitRepo(projectDir, {
    '.gitignore': 'node_modules\n',
    'tools/planner.mjs': readFileSync(join(projectDir, 'tools/planner.mjs')),
    'tools/implementer.mjs': '',
    'opencode.json': JSON.stringify({ model: servedModel ?? PROJECT_MODEL }),
  });
  const configHome = join(target.tmpDir, 'home', '.config');
  const hostConfig = join(configHome, 'opencode');
  mkdirSync(hostConfig, { recursive: true });
  writeFileSync(
    join(hostConfig, 'opencode.json'),
    JSON.stringify({ model: servedModel ?? HOST_MODEL }),
  );
  vi.stubEnv('HOME', join(target.tmpDir, 'home'));
  vi.stubEnv('XDG_CONFIG_HOME', configHome);
  vi.stubEnv('XDG_DATA_HOME', join(target.tmpDir, 'home', '.local', 'share'));

  const bin = join(target.tmpDir, 'bin');
  mkdirSync(bin);
  onTestFinished(activateSafeCliShimPath(bin));
  const log = join(target.tmpDir, 'opencode-invocations.jsonl');
  writeFakeNodeCli(
    bin,
    'opencode',
    `const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const argv = process.argv.slice(2);
if (argv[0] === '--version') return console.log('${CLI_TOOL_CATALOG.opencode.compatibility.testedVersion}');
if (argv[0] === 'auth' && argv[1] === 'list') {
  return console.log(JSON.stringify(${JSON.stringify(
    signedIn
      ? [{ id: 'opencode-go', name: 'OpenCode Go', connections: [{ type: 'credential' }] }]
      : [],
  )}));
}
if (argv.slice(0, 3).join(' ') === 'api GET /api/model') {
  return console.log(${JSON.stringify(
    JSON.stringify({
      data:
        servedModel === undefined
          ? []
          : [{ id: servedModel, providerID: servedModel.split('/')[0] }],
    }),
  )});
}
if (argv.includes('--help')) return;
if (argv[0] === 'serve') {
  console.log('server listening on ${SIDECAR_URL}');
  console.log('server password auto-model-fixture');
  return setTimeout(() => process.exit(3), 180000);
}
if (argv[0] !== 'run') throw new Error('Unexpected invocation ' + argv.join(' '));
const globalModel = JSON.parse(readFileSync(join(process.env.XDG_CONFIG_HOME, 'opencode', 'opencode.json'), 'utf8')).model;
const projectModel = existsSync('opencode.json') ? JSON.parse(readFileSync('opencode.json', 'utf8')).model : undefined;
const model = argv.includes('--model') ? argv[argv.indexOf('--model') + 1] : projectModel ?? globalModel;
const first = !existsSync(${JSON.stringify(log)});
readFileSync(0, 'utf8');
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, model, cwd: process.cwd() }) + '\\n');
const emit = (type, part) => console.log(JSON.stringify({ type, sessionID: 'open-auto', part }));
if (argv.includes('build')) {
  mkdirSync('src', { recursive: true });
  writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
  if (${stopOnFirstBuild} && first) return setTimeout(() => process.exit(3), 180000);
  writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
  emit('text', { type: 'text', text: JSON.stringify({
    status: 'done', filesChanged: ${JSON.stringify([GREET_FILE, MARKER_FILE])},
    touchedNotSuggested: [], notes: null,
  }) });
} else {
  emit('text', { type: 'text', text: JSON.stringify({ tasks: [], criteria: [], findings: [] }) });
}
emit('step_finish', { type: 'step-finish' });
`,
  );
  const config = loadConfig(projectDir).config;
  writeConfig(projectDir, {
    ...config,
    implementer: AUTO_SEAT,
    reviewer: 'none',
  });
  return {
    target,
    bin,
    invocations: (): { argv: string[]; model: string; cwd: string }[] =>
      readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
  };
}

function sessionRef(projectDir: string) {
  const [sessionId] = readdirSync(sessionsRoot(projectDir));
  if (sessionId === undefined) throw new Error('Expected a saved session');
  return { projectDir: realpathSync(projectDir), sessionId };
}

function displayedBuildModel(seat: RunnerConfig): string | undefined {
  return resolveRunningSeatLabel({
    configured: { seat },
    role: 'implementer',
    report: runViewStore.get().resolvedModels.build,
  })?.resolvedModel;
}

it.each([
  { isolation: 'worktree', command: 'start' },
  { isolation: 'none', command: 'start' },
  { isolation: 'worktree', command: 'continue' },
  { isolation: 'none', command: 'continue' },
] as const)(
  'the CLI selects project B while the seat stays automatic ($isolation, $command)',
  async ({ isolation, command }) => {
    const { target, invocations } = setup(isolation, command === 'continue');
    if (command === 'continue') {
      const stopped = await startAndSignal(
        target,
        'SIGINT',
        isolation === 'worktree' ? target.isolationTreesDir : target.projectDir,
      );
      expect(stopped.exitCode, stopped.stderr).toBe(130);
    }
    const run =
      command === 'start'
        ? await cli(target, ['start', 'Add a greeting helper'])
        : await cli(target, ['continue'], { timeoutMs: 120_000, json: true });
    expect(run.exitCode, run.stderr).toBe(0);
    const calls = invocations();
    expect(calls).toHaveLength(command === 'start' ? 1 : 2);
    for (const { argv, model, cwd } of calls) {
      expect(argv).toEqual([
        'run',
        '--server',
        SIDECAR_URL,
        '--format',
        'json',
        '--agent',
        'build',
      ]);
      expect(model).toBe(PROJECT_MODEL);
      expect(cwd === realpathSync(target.projectDir)).toBe(isolation === 'none');
    }
    expect(run.stdout).not.toContain(HOST_MODEL);
    if (command === 'start') {
      expect(run.stdout).toContain('task T001: done');
    } else {
      const events = run.stdout
        .trim()
        .split('\n')
        .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)))
        .flatMap((record) => (record.type === 'event' ? [record.data] : []));
      const config = events.find((event) => event.type === 'workflow_config');
      expect(config).toMatchObject({ implementerTool: 'opencode' });
      expect(config).not.toHaveProperty('implementerModel');
    }
    const ref = sessionRef(target.projectDir);
    expect(readSeatIdentities(ref)).toMatchObject({
      ids: { build: { kind: 'cli', tool: 'opencode', model: 'auto' } },
    });
  },
  CASE_TIMEOUT,
);

it('the CLI selects project B while the seat stays automatic (one-shot review)', async () => {
  const { target, invocations } = setup('none');
  const config = loadConfig(target.projectDir).config;
  writeConfig(target.projectDir, { ...config, reviewer: AUTO_SEAT });
  writeFileSync(join(target.projectDir, 'notes.txt'), 'A change to review\n');

  const review = await cli(target, ['review']);

  expect(review.exitCode, review.stderr).toBe(0);
  expect(review.stdout).toContain('Verdict:');
  expect(review.stdout).not.toContain(HOST_MODEL);
  expect(invocations()).toEqual([
    {
      argv: ['run', '--standalone', '--format', 'json', '--agent', 'plan'],
      model: PROJECT_MODEL,
      cwd: realpathSync(target.projectDir),
    },
  ]);
});

it('a call that reports no model leaves the selection automatic', async () => {
  const { target } = setup('none');
  const result = await cli(target, ['start', 'Add a greeting helper'], {
    timeoutMs: 60_000,
    json: true,
  });
  expect(result.exitCode, result.stderr).toBe(0);
  const ref = sessionRef(target.projectDir);
  const { events } = await readRunEvents(ref);
  const session = events.find(
    (event) => event.type === 'runner_call_session_id' && event.nativeSessionId === 'open-auto',
  );
  expect(session).toBeDefined();
  expect(session).not.toHaveProperty('resolvedModel');

  await hydrateRun(readRunRecord(ref, false));

  expect(displayedBuildModel(AUTO_SEAT)).toBeUndefined();
  expect(readSeatIdentities(ref)?.build).toBe('OpenCode CLI · auto');
});

it.each(['doctor', 'start'] as const)(
  '%s admits auto when OpenCode serves its selected Ollama route without stored credentials',
  async (command) => {
    const model = 'ollama/llama3';
    const { target, invocations } = setup('none', false, false, model);
    if (command === 'doctor') {
      const config = loadConfig(target.projectDir).config;
      writeConfig(target.projectDir, { ...config, planner: AUTO_SEAT });
    }
    const args = command === 'doctor' ? [command] : [command, 'Add a greeting helper'];

    const result = await cli(target, args, { timeoutMs: 60_000, json: true });

    const records = result.stdout
      .trim()
      .split('\n')
      .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
    const report = records.find((record) => record.type === 'readiness_report')?.report;
    expect(result.exitCode, JSON.stringify(report) + result.stderr).toBe(0);
    expect(JSON.stringify(report)).not.toContain('OpenCode CLI is not signed in');
    if (command === 'start') {
      expect(invocations()).toEqual([
        expect.objectContaining({ model, argv: expect.not.arrayContaining(['--model']) }),
      ]);
    }
  },
);

it.each(['doctor', 'start'] as const)(
  '%s names the provider missing from an OpenCode model ID',
  async (command) => {
    const servedModel = 'ollama/llama3';
    const { target } = setup('none', false, false, servedModel);
    const { projectDir } = target;
    await rememberDetectedTools(
      projectDir,
      [],
      [{ tool: 'opencode', models: [{ id: servedModel }], namesProject: true, probedAt: 1 }],
    );
    writeConfig(projectDir, {
      ...loadConfig(projectDir).config,
      planner: { kind: 'cli', tool: 'opencode', model: 'llama3' },
    });
    const args = command === 'doctor' ? [command] : [command, 'Add a greeting helper'];

    const result = await cli(target, args, { timeoutMs: 60_000, json: true });

    expect(result.exitCode, result.stderr || result.stdout).toBe(1);
    const records = result.stdout
      .trim()
      .split('\n')
      .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
    const report = records.find((record) => record.type === 'readiness_report')?.report;
    expect(report).toMatchObject({
      counts: { blocker: 1 },
      checks: expect.arrayContaining([
        expect.objectContaining({
          severity: 'blocker',
          summary: 'Model "llama3" names no provider that OpenCode CLI serves.',
        }),
      ]),
    });
  },
);

it.each(['doctor', 'start'] as const)(
  '%s admits a signed-in automatic OpenCode seat without a recorded selection',
  async (command) => {
    const { target } = setup('none');
    writeFileSync(join(target.tmpDir, 'home', '.config', 'opencode', 'opencode.json'), '{}');
    if (command === 'doctor') {
      const config = loadConfig(target.projectDir).config;
      writeConfig(target.projectDir, { ...config, planner: AUTO_SEAT });
    }
    const args = command === 'doctor' ? [command] : [command, 'Add a greeting helper'];

    const result = await cli(target, args, { timeoutMs: 60_000, json: true });

    expect(result.exitCode, result.stderr || result.stdout).toBe(0);
  },
);

it.each(['doctor', 'start'] as const)(
  '%s names the missing model when OpenCode has no automatic selection',
  async (command) => {
    const { target } = setup('none', false, false);
    writeFileSync(join(target.projectDir, 'opencode.json'), '{}');
    writeFileSync(join(target.tmpDir, 'home', '.config', 'opencode', 'opencode.json'), '{}');
    if (command === 'doctor') {
      const config = loadConfig(target.projectDir).config;
      writeConfig(target.projectDir, { ...config, planner: AUTO_SEAT });
    }
    const args = command === 'doctor' ? [command] : [command, 'Add a greeting helper'];

    const result = await cli(target, args, { timeoutMs: 60_000, json: true });

    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.stdout).toContain('Choose a model');
    expect(result.stdout).not.toContain('OpenCode CLI is not signed in');
  },
);

it('init selects OpenCode when its own selected Ollama route is ready', async () => {
  const { target } = setup('none', false, false, 'ollama/llama3');
  unlinkSync(configPath(target.projectDir));

  const result = await cli(target, ['init', '--yes'], { timeoutMs: 60_000 });

  expect(result.exitCode, result.stderr || result.stdout).toBe(0);
  const config = loadConfig(target.projectDir).config;
  const seat = { kind: 'cli', tool: 'opencode' };
  expect(config.planner).toEqual(seat);
  expect(config.implementer).toEqual(seat);
});

it('keeps an automatic fallback ineligible when start requires OpenCode sign-in', async () => {
  const gatewayModel = 'opencode/host-a';
  const { target } = setup('none', false, false, gatewayModel);
  const fallback = { tool: 'opencode', model: 'AuTo' } as const;
  const runner = { kind: 'cli', tool: 'claude-code', fallback } as const;
  const { projectDir } = target;
  const config = loadConfig(projectDir).config;
  const haltedConfig = { ...config, implementer: runner };
  writeConfig(projectDir, haltedConfig);
  await rememberDetectedTools(
    projectDir,
    [
      {
        ...cliDetectionFor('unauthenticated', 'opencode', { providerAuth: { kind: 'empty' } }),
        selectedModel: gatewayModel,
      },
    ],
    [{ tool: 'opencode', models: [{ id: gatewayModel }], namesProject: true, probedAt: 1 }],
  );

  const offer = await loadSeatSwapContext({
    projectDir,
    seat: 'build',
    runner,
    config: haltedConfig,
    modelCache: undefined,
    signal: undefined,
  });
  expect(offer?.fallback).toEqual(fallback);
  writeConfig(projectDir, config);
  const run = await cli(target, ['start', 'Add a greeting helper'], {
    timeoutMs: 60_000,
    json: true,
  });

  expect(run.exitCode, run.stderr).toBe(1);
  expect(run.stdout).toContain('"stateId":"unauthenticated"');
  expect(offer?.fallbackBlockedReason).toBe('unauthenticated');
});

it.each(['doctor', 'start'] as const)('names the named BUILD settings in %s', async (command) => {
  const { target } = setup('none');
  const { projectDir } = target;
  const seat = { ...AUTO_SEAT, variant: 'high' } as const;
  writeConfig(projectDir, {
    ...loadConfig(projectDir).config,
    implementer: seat,
    implementerProfiles: { default: 'daily', profiles: { daily: seat, small: seat } },
  });

  const args = command === 'doctor' ? [command] : [command, 'Add a greeting helper'];
  const outcome = await cli(target, args, { timeoutMs: 60_000, json: true });
  const readiness = outcome.stdout
    .trim()
    .split('\n')
    .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)))
    .find((record) => record.type === 'readiness_report');

  expect(readiness?.report, outcome.stderr).toMatchObject({
    checks: expect.arrayContaining([
      expect.objectContaining({
        summary: expect.stringMatching(/^BUILD \(daily\): the variant setting is not applied/),
        remediation: 'Choose a model for BUILD in Settings > Crew > BUILD.',
      }),
      expect.objectContaining({
        summary: expect.stringMatching(/^BUILD \(small\): the variant setting is not applied/),
        remediation: 'Set implementerProfiles.profiles.small.model in .splitbrief/config.yaml.',
      }),
    ]),
  });
});

it(
  'clears a reported model on the next call live and after reopening',
  async () => {
    const { target, bin } = setup('none');
    const { projectDir } = target;
    const claude = { kind: 'cli', tool: 'claude-code', model: 'auto' } as const;
    writeConfig(projectDir, { ...loadConfig(projectDir).config, implementer: claude });
    seedSignInFile(join(target.tmpDir, 'home'), 'claude-code');
    const marker = join(target.tmpDir, 'first-claude-build');
    const reported = 'claude-sonnet-5-5';
    const version = CLI_TOOL_CATALOG['claude-code'].compatibility.testedVersion;
    writeFakeNodeCli(
      bin,
      'claude',
      `const { existsSync, mkdirSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) return console.log('claude ${version}');
if (args[0] === 'auth') return console.log(JSON.stringify({ loggedIn: true }));
if (args.includes('--help')) return;
const first = !existsSync(${JSON.stringify(marker)});
const emit = (entry) => console.log(JSON.stringify(entry));
process.stdin.once('data', () => {
  emit({ type: 'system', subtype: 'init', session_id: 'claude-auto', ...(first && { model: '${reported}' }) });
  mkdirSync('src', { recursive: true });
  if (first) {
    writeFileSync(${JSON.stringify(marker)}, '');
    writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
    return;
  }
  writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
  writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
  emit({ type: 'result', session_id: 'claude-auto', result: 'Implemented the greeting helper.' });
  process.stdin.destroy();
});
`,
    );

    let pid: number | undefined;
    let exited: Awaited<ReturnType<typeof cli>> | undefined;
    const running = cli(target, ['start', 'Add a greeting helper'], {
      timeoutMs: 90_000,
      json: true,
      onSpawn: (childPid) => {
        pid = childPid;
      },
    }).then((outcome) => {
      exited = outcome;
      return outcome;
    });
    await vi.waitUntil(
      async () => {
        if (exited !== undefined) return true;
        const sessionId = readActive(projectDir);
        if (sessionId === null) return false;
        const { events } = await readRunEvents({ projectDir: realpathSync(projectDir), sessionId });
        return events.some(
          (event) =>
            event.type === 'runner_call_session_id' &&
            event.role === 'implementer' &&
            event.resolvedModel === reported,
        );
      },
      { timeout: 75_000 },
    );
    if (exited !== undefined) {
      throw new Error(
        `CLI exited (${exited.exitCode}) before BUILD reported its model\n${exited.stdout}\n${exited.stderr}`,
      );
    }
    if (pid === undefined) throw new Error('Expected a CLI pid');
    process.kill(-pid, 'SIGINT');
    const stopped = await running;
    expect(stopped.exitCode, stopped.stderr).toBe(130);
    const ref = sessionRef(projectDir);
    const model = () => displayedBuildModel(claude);
    await hydrateRun(readRunRecord(ref, false));
    expect(model()).toBe(reported);

    const resumed = await cli(target, ['continue'], { timeoutMs: 120_000, json: true });
    expect(resumed.exitCode, resumed.stderr).toBe(0);
    const events = resumed.stdout
      .trim()
      .split('\n')
      .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)))
      .flatMap((record) => (record.type === 'event' ? [record.data] : []));
    const calls = events.filter(
      (event) => event.type === 'runner_call_session_id' && event.role === 'implementer',
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toHaveProperty('resolvedModel');
    for (const event of events) addEvent(event);
    expect(model()).toBeUndefined();

    await hydrateRun(readRunRecord(ref, false));
    expect(model()).toBeUndefined();
    expect(readSeatIdentities(ref)?.ids?.build).toMatchObject({ model: 'auto' });
  },
  CASE_TIMEOUT,
);

it.runIf(process.platform === 'darwin')(
  'shows an Antigravity host model in readiness without sending it',
  async () => {
    const { target, bin } = setup('none');
    const { projectDir } = target;
    const home = join(target.tmpDir, 'home', '.gemini', 'antigravity-cli');
    const displayName = 'Gemini 3.8 Flash (High)';
    const hostModel = 'gemini-3.8-flash-high';
    const settings = join(home, 'settings.json');
    const argvLog = join(target.tmpDir, 'agy-argv.json');
    mkdirSync(home, { recursive: true });
    writeFileSync(settings, JSON.stringify({ model: displayName }));
    const seat = { kind: 'cli', tool: 'antigravity', model: 'auto' } as const;
    writeConfig(projectDir, { ...loadConfig(projectDir).config, implementer: seat });
    await rememberDetectedTools(
      projectDir,
      [],
      [
        {
          tool: 'antigravity',
          models: [{ id: hostModel, displayName }],
          probedAt: 1,
        },
      ],
    );
    writeFakeNodeCli(
      bin,
      'agy',
      `const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') return console.log('${CLI_TOOL_CATALOG.antigravity.compatibility.testedVersion}');
if (args[0] === 'models') return console.log('${hostModel}\t${displayName}');
if (args.includes('--help')) return;
readFileSync(0, 'utf8');
writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args));
const root = args[args.indexOf('--add-dir') + 1];
mkdirSync(join(root, 'src'), { recursive: true });
writeFileSync(join(root, ${JSON.stringify(GREET_FILE)}), ${JSON.stringify(GREET_SOURCE)});
writeFileSync(join(root, ${JSON.stringify(MARKER_FILE)}), ${JSON.stringify(MARKER_SOURCE)});
console.log(JSON.stringify({ event: 'result', result: {
  conversation_id: 'agy-auto', status: 'SUCCESS', response: 'Implemented the greeting helper.',
} }));
`,
    );

    const run = await spawnCli({
      args: [
        'dist/cli.js',
        'start',
        'Add a greeting helper',
        '--allow-repo-runners',
        '--json',
        '--project',
        projectDir,
      ],
      stateHome: target.stateHome,
      timeoutMs: 90_000,
      reapProjectDir: projectDir,
    });
    expect(run.exitCode, run.stderr || run.stdout).toBe(0);
    const ref = sessionRef(projectDir);
    const records = run.stdout
      .trim()
      .split('\n')
      .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
    expect(records.find((record) => record.type === 'readiness_report')?.report).toMatchObject({
      checks: expect.arrayContaining([
        expect.objectContaining({
          summary: 'BUILD is ready to start.',
          details: [`Host model ${hostModel} (from ${settings})`],
        }),
      ]),
    });
    expect(JSON.parse(readFileSync(argvLog, 'utf8'))).not.toContain('--model');
    expect(readSeatIdentities(ref)?.ids?.build).toMatchObject({ model: 'auto' });
    await hydrateRun(readRunRecord(ref, false));
    expect(displayedBuildModel(seat)).toBeUndefined();
  },
  CASE_TIMEOUT,
);
