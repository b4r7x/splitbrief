import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createElement } from 'react';
import { Command } from 'commander';
import { afterEach, expect, it, vi } from 'vitest';
import { App, type AppProps } from '../../../src/app/root.js';
import { registerStartCommand } from '../../../src/cli/commands/start/register.js';
import { canonicalizeProjectDir } from '../../../src/cli/setup.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import type { IsolationStrategy } from '../../../src/core/schemas/enums.js';
import { readRunRecord } from '../../../src/core/sessions/run/record-io.js';
import { hydrateRun } from '../../../src/features/workflow/run-history.js';
import { routerStore } from '../../../src/stores/navigation/router.js';
import { configStore } from '../../../src/stores/project/config.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { detectAvailableCliTools } from '../../../src/engine/detection/detect.js';
import { cliDetectionState } from '../../../src/core/readiness/cli-remediation.js';
import { createEventBus } from '../../../src/engine/events/bus.js';
import { createStdoutJsonSink } from '../../../src/engine/events/sinks/stdout-json.js';
import { createImplementerPublisher } from '../../../src/engine/orchestrator/publish/runner.js';
import { runWorkflow } from '../../../src/engine/orchestrator/run/workflow.js';
import { createImplementer } from '../../../src/engine/runners/factory.js';
import { prepareExecution } from '../../../src/engine/runners/prepare-execution/prepare.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { rememberDetectedTools } from '#testing/helpers/factories/detection.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { mockStdoutWrite } from '#testing/helpers/stdout-write.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome as createTrustHome } from '#testing/helpers/trust-home.js';
import {
  createStopContinueFixture,
  GREET_FILE,
  MARKER_FILE,
} from '../helpers/stop-continue-fixture.js';

const BEFORE = "export const greet = () => 'hello';";
const AFTER = "export const greet = () => 'welcome';";
const VIEWPORT = { cols: 140, rows: 48 };
const FEATURE = 'Update the greeting';
const DEPENDENCY_README = 'node_modules/dep/README.md';
const cleanup: Array<() => void> = [];

afterEach(() => {
  resetAllStores();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

async function fixture(
  isolation?: IsolationStrategy,
  write = `writeFileSync(path, ${JSON.stringify(AFTER)});`,
) {
  const target = createStopContinueFixture(() => '', isolation === undefined ? {} : { isolation });
  cleanup.push(() => cleanupTempDir(target.tmpDir));
  const home = createTrustHome('cli-build-diff');
  cleanup.push(home.restore);
  const bin = join(target.tmpDir, 'bin');
  mkdirSync(bin);
  mkdirSync(join(home.home, '.codex'));
  writeFileSync(join(home.home, '.codex', 'auth.json'), '{}');
  writeFakeNodeCli(
    bin,
    'codex',
    `const { readFileSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('codex ${CLI_TOOL_CATALOG.codex.compatibility.testedVersion}');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  console.log('Logged in using ChatGPT');
  process.exit(0);
}
if (!args.includes('exec')) throw new Error('Expected codex exec');
readFileSync(0, 'utf8');
const path = ${JSON.stringify(GREET_FILE)};
if (readFileSync(path, 'utf8') !== ${JSON.stringify(BEFORE)}) throw new Error('Wrong call-start file');
${write}
const emit = (entry) => console.log(JSON.stringify(entry));
emit({ type: 'thread.started', thread_id: 'cli-build-diff' });
emit({ type: 'item.completed', item: { type: 'agent_message', text: 'Updated greeting.' } });
emit({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } });
`,
  );
  cleanup.push(activateSafeCliShimPath(bin));
  mkdirSync(join(target.projectDir, 'src'));
  writeFileSync(target.greetPath, BEFORE);
  const initial = loadConfig(target.projectDir).config;
  const config = {
    ...initial,
    implementer: { kind: 'cli', tool: 'codex', model: 'gpt-5-codex', contextLength: 200_000 },
  } as const;
  writeConfig(target.projectDir, config);
  const tools = await detectAvailableCliTools({ projectDir: target.projectDir, tools: ['codex'] });
  expect(tools.map(cliDetectionState)).toEqual(['ready']);
  await rememberDetectedTools(target.projectDir, tools);
  await trustDeclaredRunners({
    projectDir: target.projectDir,
    config,
    pathEnv: process.env.PATH ?? '',
  });
  vi.stubEnv('XDG_STATE_HOME', target.stateHome);
  vi.stubGlobal('fetch', async () => {
    throw new Error('offline');
  });
  return target;
}

async function expectOpenDiff(screen: ReturnType<typeof renderFeature>) {
  const frame = () => stripAnsiStyles(screen.lastFrame());
  await vi.waitFor(() => expect(frame()).toContain('Ready to apply'), { timeout: 5_000 });
  expect(frame()).toMatch(/src\/greet\.ts.*ctrl\+d/u);
  expect(frame()).not.toContain(`- ${BEFORE}`);
  screen.stdin.write('\x04');
  await vi.waitFor(() => expect(frame()).toContain('ctrl+d to collapse'));
  expect(frame()).toContain(`- ${BEFORE}`);
  expect(frame()).toContain(`+ ${AFTER}`);
}

async function prepareFixture(projectDir: string) {
  const outcome = await prepareExecution({
    projectDir,
    feature: FEATURE,
    effectiveConfig: loadConfig(projectDir).config,
    configWarnings: [],
    signal: new AbortController().signal,
    policy: {
      purpose: 'new-workflow',
      interaction: 'headless',
      allowRepoRunners: true,
      allowHooks: false,
      unverifiedAuth: 'allowed',
    },
  });
  if (outcome.kind !== 'prepared') throw new Error(`Run preparation returned ${outcome.kind}`);
  return outcome.execution;
}

it('opens the CLI writer’s diff live and after reopening', { timeout: 180_000 }, async () => {
  const target = await fixture();
  const projectDir = await canonicalizeProjectDir({ project: target.projectDir });
  const execution = await prepareFixture(projectDir);
  const ref = execution.session.ref;
  const loadScreen = () => {
    configStore.load(projectDir);
    terminalSizeStore.__testReset({ ...VIEWPORT, isSmall: false });
  };
  loadScreen();
  routerStore.init({
    screen: 'workflow',
    run: readRunRecord(ref, false),
    execution: { kind: 'local', prepared: execution },
  });
  const finished = Promise.withResolvers<Awaited<ReturnType<typeof runWorkflow>>>();
  const engine: typeof runWorkflow = (opts) => {
    const pending = runWorkflow(opts);
    finished.resolve(pending);
    return pending;
  };
  const live = renderFeature(
    createElement<AppProps>(App, { workflowDeps: { runWorkflow: engine } }),
    VIEWPORT,
  );
  try {
    await finished.promise;
    await expectOpenDiff(live);
    expect(readFileSync(target.greetPath, 'utf8')).toBe(BEFORE);
  } finally {
    live.unmount();
  }

  resetAllStores();
  loadScreen();
  const record = readRunRecord(ref, false);
  await hydrateRun(record);
  routerStore.init({ screen: 'workflow', run: record, execution: { kind: 'at-rest' } });
  const reopened = renderFeature(createElement(App), VIEWPORT);
  try {
    await expectOpenDiff(reopened);
  } finally {
    reopened.unmount();
  }
});

it.each(['json', 'plain'] as const)('shows the CLI BUILD result in %s output', async (format) => {
  const target = await fixture();
  const chunks: string[] = [];
  const stdout = mockStdoutWrite((chunk) => chunks.push(chunk));
  const exitCode = process.exitCode;
  const program = new Command();
  program.exitOverride();
  registerStartCommand(program);
  try {
    await program.parseAsync(
      ['start', FEATURE, `--${format}`, '--allow-repo-runners', '--project', target.projectDir],
      { from: 'user' },
    );
    expect(process.exitCode ?? 0).toBe(0);
  } finally {
    process.exitCode = exitCode;
    stdout.mockRestore();
  }
  const output = chunks.join('');
  if (format === 'json') {
    const records = output
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const done = records.find((record) => record.data?.type === 'implementer_generate_done');
    expect(done).toMatchObject({
      type: 'event',
      data: {
        type: 'implementer_generate_done',
        files: [GREET_FILE],
        diff: `- ${BEFORE}\n+ ${AFTER}`,
        linesAdded: 1,
        linesRemoved: 1,
      },
    });
  } else {
    expect(output).toMatch(/^task T001: done \(.+\)$/m);
    expect(output).not.toContain(`- ${BEFORE}`);
    expect(output).not.toContain(`+ ${AFTER}`);
  }
});

it.each([
  {
    state: 'a link replacing the greeting',
    write: "rmSync(path); symlinkSync('../run.ndjson', path);",
    skipReview: true,
    files: [GREET_FILE],
  },
  {
    state: 'a newline-terminated addition',
    write: `writeFileSync(${JSON.stringify(MARKER_FILE)}, 'new marker\\n');`,
    files: [MARKER_FILE],
    patch: { diff: '+ new marker', linesAdded: 1, linesRemoved: 0 },
  },
  {
    state: 'an eligible staged-copy addition under a directory with ignored children',
    isolation: 'staged-copy' as const,
    rules: 'node_modules\nsrc/*\n!src/greet.ts\n!src/marker.ts\n',
    write: `writeFileSync(${JSON.stringify(MARKER_FILE)}, 'new marker\\n');`,
    files: [MARKER_FILE],
    patch: { diff: '+ new marker', linesAdded: 1, linesRemoved: 0 },
  },
  {
    state: 'an edit with a temp folder inside the checkout',
    insideTemp: true,
    files: [GREET_FILE],
    patch: { diff: `- ${BEFORE}\n+ ${AFTER}`, linesAdded: 1, linesRemoved: 1 },
  },
])(
  'shows only $state with JSON redirected into the checkout',
  async ({ write, files, patch, insideTemp, skipReview, isolation, rules }) => {
    const target = await fixture(isolation ?? 'none', write);
    if (rules !== undefined) writeFileSync(join(target.projectDir, '.gitignore'), rules);
    if (skipReview) {
      writeConfig(target.projectDir, { ...loadConfig(target.projectDir).config, reviewer: 'none' });
    }
    const log = join(target.projectDir, 'run.ndjson');
    const temp = join(target.projectDir, 'scratch');
    if (insideTemp) mkdirSync(temp);
    const offline = join(target.tmpDir, 'offline.mjs');
    writeFileSync(offline, "globalThis.fetch = async () => { throw new Error('offline'); };\n");
    const output = openSync(log, 'w');
    let result: ReturnType<typeof spawnSync>;
    try {
      result = spawnSync(
        process.execPath,
        [
          '--import',
          offline,
          'dist/cli.js',
          'start',
          FEATURE,
          '--json',
          '--allow-repo-runners',
          '--project',
          target.projectDir,
        ],
        {
          stdio: ['ignore', output, 'pipe'],
          timeout: 60_000,
          env: insideTemp ? { ...process.env, TMPDIR: temp } : process.env,
        },
      );
    } finally {
      closeSync(output);
    }
    const outputText = readFileSync(log, 'utf8');
    const records = outputText
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(
      records.find((record) => record.data?.type === 'implementer_generate_done'),
      outputText
        .split('\n')
        .filter((line) => line.includes('without changing any files'))
        .join('\n'),
    ).toMatchObject({
      data: {
        files,
        ...patch,
      },
    });
    expect(result.status, result.error?.message ?? result.stderr.toString()).toBe(0);
  },
);

it('publishes a new dependency file after the CLI writer removes its Git ignore rule', async () => {
  const target = await fixture(
    'none',
    `writeFileSync('.gitignore', '');
writeFileSync(${JSON.stringify(DEPENDENCY_README)}, 'New dependency documentation\\n');`,
  );
  const projectDir = await canonicalizeProjectDir({ project: target.projectDir });
  mkdirSync(join(projectDir, 'node_modules/dep'), { recursive: true });
  writeFileSync(join(projectDir, 'node_modules/dep/index.js'), 'export {};\n');
  const { config, preparationId, gates, cliSeats, session } = await prepareFixture(projectDir);
  const bus = createEventBus();
  const output = new PassThrough();
  bus.subscribe(createStdoutJsonSink({ output }));
  const implementer = await createImplementer(config, {
    preparedConfig: config,
    preparationId,
    gates,
    cliSeats,
    slot: { role: 'implementer', profile: 'default' },
    publisher: createImplementerPublisher(bus),
  });

  const result = await implementer.implement({
    task: makeTask({ action: 'modify', suggestedFiles: ['.gitignore', DEPENDENCY_README] }),
    projectDir,
    config,
    context: { name: FEATURE, dir: projectDir },
    onOutput: () => {},
    sessionId: session.ref.sessionId,
    changeDetection: 'git-status',
    phase: 'implementing',
  });
  expect(result.success).toBe(true);
  const records = String(output.read())
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(records.find((record) => record.data?.type === 'implementer_generate_done')).toMatchObject(
    {
      data: {
        files: ['.gitignore', DEPENDENCY_README],
        diff: `.gitignore\n- node_modules\n${DEPENDENCY_README}\n+ New dependency documentation`,
        linesAdded: 1,
        linesRemoved: 1,
      },
    },
  );
});
