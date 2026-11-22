import { execFileSync } from 'node:child_process';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { detectAvailableCliTools } from '../../../src/engine/detection/detect.js';
import { cliDetectionState } from '../../../src/core/readiness/cli-remediation.js';
import { rememberDetectedTools } from '#testing/helpers/factories/detection.js';
import { seedSignInFile } from '#testing/helpers/sign-in-home.js';
import { TUI_SHOTS_PNG } from '#testing/helpers/tui-shots-renders.js';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { attachmentFailureText } from '../../../src/core/attachments/failure.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { configPath } from '../../../src/core/config/load/document.js';
import {
  PLAN_JSON_FILE,
  sessionDir,
  sessionsRoot,
  SPLITBRIEF_DIR,
} from '../../../src/core/paths.js';
import { sha256Hex } from '../../../src/utils/sha256.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { createInitialState, transition } from '../../../src/core/state/machine.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { plainUserMessage } from '../../../src/core/types/user-input.js';
import { enqueueUserMessage } from '../../../src/engine/orchestrator/queue/enqueue.js';
import { formatDrainedMessages } from '../../../src/engine/orchestrator/queue/prompt.js';
import { createEventBus } from '../../../src/engine/events/bus.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import {
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  PLAN_ANSWER,
  readState,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

let fixture: StopContinueFixture;
let trustHome: ReturnType<typeof useTrustHome>;
let promptsPath: string;

beforeEach(() => {
  fixture = createStopContinueFixture(
    () => `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
`,
    { isolation: 'none' },
  );
  trustHome = useTrustHome('e2e-start-attachments-home');
  promptsPath = join(fixture.tmpDir, 'planner-prompts.jsonl');
  const plannerPath = join(fixture.tmpDir, 'recording-planner.mjs');
  writeFileSync(
    plannerPath,
    `import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
appendFileSync(${JSON.stringify(promptsPath)}, JSON.stringify(prompt) + '\\n');
const reply = spawnSync(process.execPath, [${JSON.stringify(join(fixture.projectDir, 'tools/planner.mjs'))}], {
  input: prompt,
  encoding: 'utf8',
});
if (reply.status !== 0) throw new Error(reply.stderr);
process.stdout.write(reply.stdout);
`,
  );
  const config = loadConfig(fixture.projectDir).config;
  writeConfig(fixture.projectDir, {
    ...config,
    planner: { ...config.planner, kind: 'shell', command: 'node', args: [plannerPath] },
  });
  const offlinePath = join(fixture.tmpDir, 'offline.mjs');
  writeFileSync(
    offlinePath,
    "globalThis.fetch = async () => { throw new Error('Network disabled in attachment E2E'); };\n",
  );
  vi.stubEnv('NODE_OPTIONS', `--import=${offlinePath}`);
});

afterEach(() => {
  vi.unstubAllEnvs();
  trustHome.restore();
  cleanupTempDir(fixture.tmpDir);
});

describe('e2e: start @file attachments', () => {
  it.each(['plain', 'json'] as const)(
    'a protected clipboard path works from another checkout — --%s',
    async (mode) => {
      const firstProject = realpathSync(fixture.tmpDir);
      const secondProject = realpathSync(fixture.projectDir);
      const kept = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1X8AAAAASUVORK5CYII=',
        'base64',
      );
      const discarded = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
        'base64',
      );
      const paths = [kept, discarded].map((bytes) =>
        join(trustHome.home, SPLITBRIEF_DIR, 'clipboard', sha256Hex(bytes) + '.png'),
      );
      const [keptPath, orphanPath] = paths;
      if (keptPath === undefined || orphanPath === undefined)
        throw new Error('Expected two clipboard paths');
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
import cp from 'node:child_process';
import { mkdirSync, symlinkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
Object.defineProperty(process, 'platform', { value: 'darwin' });
const bytes = ${JSON.stringify([kept, discarded].map((image) => image.toString('base64')))};
const exec = cp.execFile;
cp.execFile = (command, args, options, callback) => {
  if (command !== '/usr/bin/osascript') return exec(command, args, options, callback);
  const stdin = new PassThrough();
  stdin.resume();
  stdin.on('finish', () => callback(null, bytes.shift(), ''));
  return { stdin };
};
syncBuiltinESMExports();
const { registerClipboardProject } = await import('./dist/core/attachments/clipboard-retention.js');
const { readClipboardImage } = await import('./dist/core/attachments/clipboard-image.js');
const { createTuiCleanup } = await import('./dist/cli/render/process-lifecycle.js');
const { writeSessionDraft } = await import('./dist/core/sessions/draft.js');
const { sessionDir } = await import('./dist/core/paths.js');
const projectDir = ${JSON.stringify(secondProject)};
await registerClipboardProject(projectDir);
await registerClipboardProject(${JSON.stringify(firstProject)});
const image = await readClipboardImage({ signal: new AbortController().signal });
const orphan = await readClipboardImage({ signal: new AbortController().signal });
if (!image.ok || !orphan.ok) throw new Error('Could not stage the fixture clipboard');
const ref = { projectDir, sessionId: 'saved-reference' };
mkdirSync(sessionDir(ref.projectDir, ref.sessionId), { recursive: true });
symlinkSync(image.path, projectDir + "/.splitbrief/Sam's.png");
writeSessionDraft(ref, { version: 1, parts: [{ kind: 'text', text: "Use @.splitbrief/Sam's.png" }] });
await createTuiCleanup({ restore() {} })('orderly-quit');
`,
        ],
        { stdio: 'pipe' },
      );
      expect(readFileSync(keptPath)).toEqual(kept);
      expect(existsSync(orphanPath), 'discarded clipboard image survived orderly exit').toBe(false);

      const path = realpathSync(keptPath);
      const run = await spawnCli({
        args: [
          'dist/cli.js',
          'start',
          'smoke',
          `@${path}`,
          `--${mode}`,
          '--allow-repo-runners',
          '--project',
          secondProject,
        ],
        stateHome: fixture.stateHome,
        timeoutMs: 60_000,
      });
      expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(0);
      if (mode === 'plain') {
        expect(run.stdout.split('\n')).toContain(`attached files: ${path} (image)`);
      } else {
        const events = run.stdout
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'event',
            data: expect.objectContaining({
              type: 'user_message',
              attachedInputs: [{ kind: 'image', path }],
            }),
          }),
        );
      }
    },
  );

  it('reaps stale claims when headless start refuses an attachment', async () => {
    const claims = join(trustHome.home, SPLITBRIEF_DIR, 'clipboard-retention', 'owners');
    for (const description of ['first headless run', 'second headless run']) {
      const run = await spawnCli({
        args: [
          'dist/cli.js',
          'start',
          description,
          '@missing.png',
          '--plain',
          '--project',
          fixture.projectDir,
        ],
        stateHome: fixture.stateHome,
        timeoutMs: 60_000,
      });
      expect(run.exitCode, run.stderr).toBe(2);
      expect(run.stderr).toContain('@missing.png: file not found.');
      expect(readdirSync(claims).filter((name) => name.endsWith('.sqlite'))).toHaveLength(1);
    }
  });

  it('reports a retired codebase setting and plans with the attached text', async () => {
    appendFileSync(configPath(fixture.projectDir), '\ncodebase:\n  enabled: true\n');
    const path = join(fixture.tmpDir, 'outside-notes.md');
    const marker = `outside-attachment-${fixture.tmpDir}`;
    const content = `The greeting helper must preserve this marker: ${marker}.\n`;
    writeFileSync(path, content);

    const run = await cli(fixture, ['start', 'smoke', `@${path}`]);
    expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(0);
    expect(run.stdout.split('\n')).toContain(`attached files: ${realpathSync(path)} (text)`);
    expect(run.stdout).toContain('done: 1 tasks');

    const prompts: string[] = readFileSync(promptsPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain('Final Implementation Review');
    expect(prompts[1]).toContain('Final Implementation Review');
    for (const prompt of prompts) expect(prompt).toContain(content);

    const sessions = readdirSync(sessionsRoot(fixture.projectDir));
    expect(sessions).toHaveLength(1);
    const state = readState(fixture, sessions[0] ?? '');
    expect(state.phase).toBe('complete');
    expect(state.plannerContext).toContain(content);
    expect(readFileSync(fixture.greetPath, 'utf8')).toBe(GREET_SOURCE);
    expect(
      existsSync(join(sessionDir(fixture.projectDir, sessions[0] ?? ''), PLAN_JSON_FILE)),
    ).toBe(true);
    expect(run.stderr.split('\n').filter((line) => line.includes('codebase was retired'))).toEqual([
      'codebase was retired and is ignored. Delete codebase.',
    ]);
  });

  it('says on stderr under --plain that a planner which takes no images dropped the image', async () => {
    const path = join(realpathSync(fixture.tmpDir), 'sketch.png');
    writeFileSync(
      path,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
        'base64',
      ),
    );

    const run = await cli(fixture, ['start', 'smoke', `@${path}`]);
    expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(0);
    expect(run.stdout.split('\n')).toContain(`attached files: ${path} (image)`);
    expect(run.stderr.split('\n')).toContain('1 image dropped: the planner takes no images.');
    expect(run.stdout).toContain('done: 1 tasks');
  });

  it('keeps @word and @scope/pkg inside the feature as text without attaching files', async () => {
    const feature = 'Implement @word in comments and upgrade @scope/pkg';
    const run = await cli(fixture, ['start', feature]);

    expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(0);
    expect(run.stdout).not.toContain('attached files:');
    const prompts: string[] = readFileSync(promptsPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain(feature);
    for (const prompt of prompts) expect(prompt).not.toContain('<user-context>');

    const sessions = readdirSync(sessionsRoot(fixture.projectDir));
    expect(sessions).toHaveLength(1);
    const state = readState(fixture, sessions[0] ?? '');
    expect(state.feature).toBe(feature);
    expect(state.plannerContext).toBeUndefined();
  });

  describe('refusals from separate arguments', () => {
    it.each([
      { reason: 'not-found', name: 'missing.md' },
      { reason: 'not-a-file', name: 'directory' },
      { reason: 'not-text', name: 'archive.zip' },
    ] as const)('refuses $reason with exit 2 before any planner call', async ({ reason, name }) => {
      const path = join(fixture.tmpDir, name);
      if (reason === 'not-a-file') mkdirSync(path);
      if (reason === 'not-text') writeFileSync(path, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]));

      const run = await cli(fixture, ['start', 'smoke', `@${path}`]);
      expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(2);
      expect(run.stderr.split('\n')).toContain(`  @${path}: ${attachmentFailureText(reason)}`);
      expect(existsSync(promptsPath)).toBe(false);
      expect(existsSync(sessionsRoot(fixture.projectDir))).toBe(false);
    });
  });
});

it.each([
  { mode: 'TUI', isolation: 'none' },
  { mode: 'headless', isolation: 'worktree' },
] as const)(
  'a path PLAN seat receives a selected image ($mode, $isolation)',
  async ({ mode, isolation }) => {
    const path = join(realpathSync(fixture.tmpDir), 'outside-design.png');
    const received = join(fixture.tmpDir, 'opened-image.jsonl');
    writeFileSync(path, TUI_SHOTS_PNG);
    const bin = join(fixture.tmpDir, 'bin');
    mkdirSync(bin);
    seedSignInFile(trustHome.home, 'cursor', { xdgConfigHome: trustHome.home });
    seedSignInFile(trustHome.home, 'cursor', { xdgConfigHome: join(trustHome.home, 'xdg') });
    writeFakeNodeCli(
      bin,
      'cursor-agent',
      String.raw`
const { appendFileSync, readFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log(${JSON.stringify(CLI_TOOL_CATALOG.cursor.compatibility.testedVersion)}); process.exit(0); }
if (args.includes('status')) { console.log('Logged in as fixture@example.com'); process.exit(0); }
if (args.includes('--list-models')) { console.log('auto - Auto'); process.exit(0); }
if (!args.includes('--print')) throw new Error('Unexpected Cursor invocation');
const prompt = readFileSync(0, 'utf8');
const list = prompt.split('\nAttached image paths\n').at(1);
const images = list === undefined ? [] : JSON.parse(list);
for (const path of images) {
  appendFileSync(${JSON.stringify(received)}, JSON.stringify({
    path, bytes: readFileSync(path).toString('hex'), args,
    references: prompt.match(/^\[image:.* = attached image \d+$/gm),
  }) + '\n');
}
const build = args.includes('--force');
const script = build
  ? ${JSON.stringify(join(fixture.projectDir, 'tools', 'implementer.mjs'))}
  : ${JSON.stringify(join(fixture.projectDir, 'tools', 'planner.mjs'))};
const output = execFileSync(process.execPath, [script], { input: prompt, encoding: 'utf8' });
const result = build ? 'Greeting complete' : output;
if (!build && images.length > 0) {
  const read = (subtype, call_id, path, result) => console.log(JSON.stringify({
    type: 'tool_call', subtype, call_id,
    tool_call: { readToolCall: { args: { path }, result } },
  }));
  read('completed', 'read-text', 'README.md', { success: { content: 'fixture README read', fileSize: 19 } });
  read('completed', 'read-empty', 'empty.txt', { success: { isEmpty: true, content: '' } });
  read('completed', 'read-limit', 'large.txt', { success: { exceededLimit: true, fileSize: 9000 } });
  read('completed', 'read-denied', 'denied.txt', { error: { message: 'Permission denied' } });
  read('completed', 'read-missing', 'missing.txt', { error: { message: 'File not found' } });
  read('completed', 'read-image', images[0], {
    success: { path: images[0], fileSize: 68, dataBlobId: 'fixture-blob', content: 'fixture-image-bytes' },
  });
  read('started', 'read-cut', 'cut.txt');
  read('interrupted', 'read-cut', 'cut.txt');
}
console.log(JSON.stringify({ type: 'assistant', message: { content: result } }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', result, is_error: false }));
`,
    );
    const restorePath = activateSafeCliShimPath(bin);
    try {
      const config = loadConfig(fixture.projectDir).config;
      writeConfig(fixture.projectDir, {
        ...config,
        planner: { kind: 'cli', tool: 'cursor' },
        ...(mode === 'TUI'
          ? { implementer: { kind: 'cli', tool: 'cursor', contextLength: 200_000 } }
          : { reviewer: config.planner }),
        workflow: { ...config.workflow, isolation },
      });
      const tools = await detectAvailableCliTools({
        projectDir: fixture.projectDir,
        tools: ['cursor'],
      });
      expect(tools.map(cliDetectionState)).toEqual(['ready']);
      await rememberDetectedTools(fixture.projectDir, tools);
      await trustDeclaredRunners({
        projectDir: fixture.projectDir,
        config: loadConfig(fixture.projectDir).config,
        pathEnv: process.env.PATH ?? '',
      });
      if (mode === 'TUI') {
        await submitImageOnHome(path, bin);
      } else {
        const run = await cli({ ...fixture, builtCli: true }, ['start', 'smoke', `@${path}`]);
        expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(0);
        expect(run.stderr).not.toContain('the planner takes no images');
      }
      const [sessionId] = readdirSync(sessionsRoot(fixture.projectDir));
      if (sessionId === undefined) throw new Error('Missing run session');
      const { events } = await readRunEvents({ projectDir: fixture.projectDir, sessionId });
      expect(
        events.flatMap((event) =>
          event.type === 'runner_call_tool_use' && event.stage === 'done' ? [event.toolUse] : [],
        ),
      ).toEqual([
        expect.objectContaining({
          id: 'read-text',
          output: { success: { content: 'fixture README read', fileSize: 19 } },
        }),
        expect.objectContaining({
          id: 'read-empty',
          output: { success: { isEmpty: true, content: '' } },
        }),
        expect.objectContaining({
          id: 'read-limit',
          output: { success: { exceededLimit: true, fileSize: 9000 } },
        }),
        expect.objectContaining({
          id: 'read-denied',
          output: { error: { message: 'Permission denied' } },
        }),
        expect.objectContaining({
          id: 'read-missing',
          output: { error: { message: 'File not found' } },
        }),
        expect.objectContaining({
          id: 'read-image',
          output: {
            success: { path: expect.stringContaining('/.splitbrief/clipboard/'), fileSize: 68 },
          },
        }),
      ]);
      expect(
        readFileSync(received, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line)),
      ).toEqual([
        {
          path: expect.stringContaining('/.splitbrief/clipboard/'),
          bytes: TUI_SHOTS_PNG.toString('hex'),
          args: expect.not.arrayContaining(['--image']),
          references: [expect.stringMatching(/^\[image:[^\]]+\] = attached image 1$/)],
        },
      ]);
    } finally {
      restorePath();
    }
  },
);

it('reports the review budget shortfall after a screenshot enters the review queue', async () => {
  writeFileSync(
    join(fixture.tmpDir, 'offline.mjs'),
    `globalThis.fetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin === 'http://localhost:1234') {
    if (url.pathname === '/api/v1/models') {
      return Response.json({ models: [{ key: 'fixture-review', type: 'llm',
        capabilities: { vision: true }, max_context_length: 8192,
        loaded_instances: [{ id: 'fixture-review', context_length: 8192 }] }] });
    }
    if (url.pathname === '/v1/models') return Response.json({ data: [{ id: 'fixture-review' }] });
  }
  throw new Error('Unexpected fetch: ' + url);
};
`,
  );
  const config = loadConfig(fixture.projectDir).config;
  writeConfig(fixture.projectDir, {
    ...config,
    reviewer: {
      kind: 'api',
      provider: 'lm-studio',
      service: 'lm-studio',
      offering: 'local',
      apiBase: 'http://localhost:1234/v1',
      model: 'fixture-review',
      contextLength: 4_000,
    },
  });
  const run = (args: string[]) =>
    spawnCli({
      args: [
        'dist/cli.js',
        ...args,
        '--plain',
        '--allow-repo-runners',
        '--project',
        fixture.projectDir,
      ],
      stateHome: fixture.stateHome,
      timeoutMs: 60_000,
      reapProjectDir: fixture.projectDir,
    });
  const first = await run(['start', 'Add a greeting helper']);
  expect(first.exitCode, `${first.stdout}\n${first.stderr}`).toBe(1);
  const [sessionId] = readdirSync(sessionsRoot(fixture.projectDir));
  if (sessionId === undefined) throw new Error('The run saved no session');
  const ref = { projectDir: fixture.projectDir, sessionId };
  const state = readState(fixture, sessionId);
  expect(state.pendingRecovery).toMatchObject({
    reason: 'review-failed',
    facts: {
      apiContextCause: 'input-budget',
      apiContextMissingSectionsJson: '[]',
    },
  });

  const path = join(realpathSync(fixture.tmpDir), 'greeting.png');
  writeFileSync(path, TUI_SHOTS_PNG);
  const queued = enqueueUserMessage({
    ...ref,
    state,
    phase: 'final-review',
    bus: createEventBus(),
    reviewNone: false,
    message: {
      ...plainUserMessage('Check the greeting against this screenshot.'),
      images: [
        {
          id: 'greeting',
          kind: 'image',
          path,
          mimeType: 'image/png',
          sizeBytes: TUI_SHOTS_PNG.length,
        },
      ],
      attachedInputs: [{ kind: 'image', path }],
    },
  });
  expect(queued.result.status).toBe('accepted');

  const retried = await run(['continue', sessionId, '--action', 'retry']);
  const output = `${retried.stdout}\n${retried.stderr}`;
  expect(retried.exitCode, output).toBe(1);
  const afterRetry = readState(fixture, sessionId);
  expect(afterRetry.messageQueue).toContainEqual(
    expect.objectContaining({
      id: queued.message?.id,
      deliveredTo: expect.objectContaining({
        reviewer: expect.any(String),
      }),
    }),
  );
  expect(output).toContain('The required material does not fit the seat’s context window.');
  expect(output).not.toContain('Missing: attached image references');
  expect(afterRetry.pendingRecovery?.facts?.apiContextMissingSectionsJson).toBe('[]');
});

async function submitImageOnHome(path: string, bin: string): Promise<void> {
  const env = safeChildEnvironment(trustHome.home, [bin]);
  await runWithPtyChild(
    {
      requirement: 'required',
      argv: [
        '--import',
        join(fixture.tmpDir, 'offline.mjs'),
        'dist/cli.js',
        '--project',
        fixture.projectDir,
      ],
      spawnOptions: {
        name: 'xterm-256color',
        cols: 170,
        rows: 40,
        cwd: resolve(import.meta.dirname, '../../..'),
        env: { ...env, XDG_STATE_HOME: fixture.stateHome },
      },
    },
    async (child) => {
      let terminal = '';
      let didExit = false;
      const exited = Promise.withResolvers<PtyExitEvent>();
      const data = child.onData((chunk) => {
        terminal += chunk;
      });
      const exit = child.onExit((event) => {
        didExit = true;
        exited.resolve(event);
      });
      const wait = { timeout: 30_000 };
      try {
        await expect.poll(() => terminal, wait).toContain('Describe your feature');
        child.write(`/image ${path}`);
        await expect.poll(() => terminal, wait).toContain('/image ');
        child.write(PTY_SUBMIT_INPUT);
        await expect.poll(() => terminal, wait).toMatch(/Attached:|PLAN seat cannot see images/);
        expect(terminal).toContain('Attached:');
        child.write('smoke');
        await expect.poll(() => terminal, wait).toContain('smoke');
        child.write(PTY_SUBMIT_INPUT);
        await expect
          .poll(() => stripVTControlCharacters(terminal), wait)
          .toContain('Final review passed');
      } finally {
        if (!didExit) await terminatePtyProcessGroup(child, exited.promise);
        data.dispose();
        exit.dispose();
      }
    },
  );
}

it.each([
  { supportsImages: false, source: 'pending queue' },
  { supportsImages: true, source: 'pending queue' },
  { supportsImages: false, source: 'older saved correction' },
  { supportsImages: true, source: 'older saved correction' },
  { supportsImages: false, source: 'saved correction' },
  { supportsImages: true, source: 'saved correction' },
  { supportsImages: true, source: 'correction removed during clarification' },
] as const)(
  'a resumed PLAN gates an image from $source for pinned model vision=$supportsImages',
  async ({ supportsImages, source }) => {
    const disappears = source === 'correction removed during clarification';
    const config = loadConfig(fixture.projectDir).config;
    const firstPlanner = join(fixture.tmpDir, 'planner-question.mjs');
    writeFileSync(
      firstPlanner,
      `
for await (const chunk of process.stdin) void chunk;
console.log(JSON.stringify({ result: { kind: 'questions', questions: [
  { id: 'q1', text: 'Which greeting?', choices: null, default: 'hello' },
] } }));
`,
    );
    writeConfig(fixture.projectDir, {
      ...config,
      planner: { kind: 'shell', command: 'node', args: [firstPlanner] },
      reviewer: config.planner,
    });
    const first = disappears ? undefined : await cli(fixture, ['start', 'smoke']);
    const sessionId = disappears
      ? 'missing-correction'
      : readdirSync(sessionsRoot(fixture.projectDir))[0];
    if (sessionId === undefined) throw new Error(first?.stderr ?? 'Missing run');
    const ref = { projectDir: fixture.projectDir, sessionId };
    const state = disappears
      ? transition(createInitialState('smoke'), { type: 'START' })
      : loadState(ref);
    if (state === null)
      throw new Error(`Missing planning state\n${first?.stdout}\n${first?.stderr}`);
    expect(state.phase).toBe('planning');
    if (disappears) saveState(ref, state);
    const path = join(
      realpathSync(disappears ? fixture.tmpDir : fixture.projectDir),
      'queued-design.png',
    );
    writeFileSync(path, TUI_SHOTS_PNG);
    const example =
      'Images referenced above, in attachment order:\n[image:example] = attached image 1';
    const bus = createEventBus();
    const enqueued = enqueueUserMessage({
      ...ref,
      bus,
      state,
      phase: 'planning',
      reviewNone: false,
      message: {
        ...plainUserMessage(`Keep the design references.\n\n${example}`),
        images: [
          {
            id: 'queued-design',
            kind: 'image',
            path,
            mimeType: 'image/png',
            sizeBytes: TUI_SHOTS_PNG.length,
          },
        ],
        attachedInputs: [{ kind: 'image', path }],
      },
    });
    const queued = loadState(ref);
    if (queued === null) throw new Error('Missing queued state');
    const retry = transition(queued, { type: 'RESOLVE_PENDING_RECOVERY' });
    let ready = transition(retry, { type: 'CLEAR_PLANNER_CONVERSATION' });
    if (source !== 'pending queue') {
      const message = enqueued.message;
      if (message === undefined) throw new Error('The correction did not enter the queue');
      ready = transition(ready, { type: 'DRAIN_QUEUE', ids: [message.id] });
      ready =
        source === 'older saved correction'
          ? {
              ...ready,
              rewindPending: { target: 'plan', comment: formatDrainedMessages([message]).trim() },
            }
          : transition(transition(ready, { type: 'PLAN_DONE', tasks: ready.tasks }), {
              type: 'CORRECT_PLAN',
              comment: message.text,
              messageIds: [message.id],
            });
    }
    saveState(ref, ready);
    const bin = join(fixture.tmpDir, 'bin');
    mkdirSync(bin);
    seedSignInFile(trustHome.home, 'command-code');
    const captured = join(fixture.tmpDir, 'queued-image-prompts.jsonl');
    const repair = source === 'pending queue' && supportsImages;
    const clarification = JSON.stringify({
      result: {
        kind: 'questions',
        questions: [
          {
            id: 'accent',
            text: 'Which accent should stay?',
            choices: null,
            default: 'Keep the blue accent.',
          },
        ],
      },
    });
    const model = supportsImages ? 'fixture/vision' : 'fixture/text';
    const rejected = {
      result: {
        ...PLAN_ANSWER.result,
        criteria: [
          ...PLAN_ANSWER.result.criteria,
          { id: 'C2', text: 'The greeting handles a missing name', checkIds: ['T001-K1'] },
        ],
      },
    };
    writeFakeNodeCli(
      bin,
      'cmd',
      `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log(${JSON.stringify(CLI_TOOL_CATALOG['command-code'].compatibility.testedVersion)}); process.exit(0); }
if (args.includes('status')) { console.log(JSON.stringify({ authenticated: true, user: 'fixture' })); process.exit(0); }
const prompt = fs.readFileSync(0, 'utf8');
const first = prompt !== '' && !fs.existsSync(${JSON.stringify(captured)});
const paths = JSON.parse(prompt.split('\\nAttached image paths\\n')[1] ?? '[]');
const opened = paths.map(path => ({ path, bytes: fs.readFileSync(path).toString('hex') }));
if (${disappears} && first) {
  if (opened.length !== 1 || opened[0].bytes !== fs.readFileSync(${JSON.stringify(path)}).toString('hex')) {
    throw new Error('The opening call did not receive the correction file');
  }
  fs.unlinkSync(${JSON.stringify(path)});
}
if (prompt !== '') fs.appendFileSync(${JSON.stringify(captured)}, JSON.stringify({ prompt, opened }) + '\\n');
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  finalText: ${disappears} && first ? ${JSON.stringify(clarification)} : ${repair} && first
    ? ${JSON.stringify(JSON.stringify(rejected))}
    : ${JSON.stringify(JSON.stringify(PLAN_ANSWER))},
}));
`,
    );
    const restorePath = activateSafeCliShimPath(bin);
    try {
      writeConfig(fixture.projectDir, {
        ...config,
        planner: { kind: 'cli', tool: 'command-code', model, contextLength: 200_000 },
        reviewer: config.planner,
      });
      const tools = await detectAvailableCliTools({
        projectDir: fixture.projectDir,
        tools: ['command-code'],
      });
      await rememberDetectedTools(fixture.projectDir, tools, [
        {
          tool: 'command-code',
          probedAt: Date.now(),
          models: [{ id: model, supportsImages }],
        },
      ]);
      await trustDeclaredRunners({
        projectDir: fixture.projectDir,
        config: loadConfig(fixture.projectDir).config,
        pathEnv: process.env.PATH ?? '',
      });
      const run = disappears
        ? await spawnCli({
            args: [
              'dist/cli.js',
              'continue',
              sessionId,
              '--json',
              '--allow-repo-runners',
              '--project',
              fixture.projectDir,
            ],
            stateHome: fixture.stateHome,
            timeoutMs: 60_000,
            reapProjectDir: fixture.projectDir,
          })
        : await cli(fixture, ['continue', sessionId]);
      expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(0);
      const calls: { prompt: string; opened: { path: string; bytes: string }[] }[] = readFileSync(
        captured,
        'utf8',
      )
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(calls).toHaveLength(repair || disappears ? 2 : 1);
      for (const [index, { prompt, opened }] of calls.entries()) {
        expect(prompt).toContain(`Keep the design references.\n\n${example}`);
        if (supportsImages && (!disappears || index === 0)) {
          expect(opened).toHaveLength(1);
          expect(opened[0]?.bytes).toBe(TUI_SHOTS_PNG.toString('hex'));
          const delivered = opened[0]?.path;
          if (delivered === undefined) throw new Error('The planner did not receive a screenshot');
          expect(delivered).toContain('/.splitbrief/clipboard/call-images-');
          expect(existsSync(delivered)).toBe(false);
          expect(prompt.match(/^\[image:queued-design\] = attached image \d+$/gm)).toEqual([
            '[image:queued-design] = attached image 1',
          ]);
        } else {
          expect(opened).toEqual([]);
          expect(prompt).not.toContain(path);
          if (disappears) expect(prompt).not.toContain('Attached image paths');
        }
      }
      if (disappears) {
        expect(calls[1]?.prompt).toContain('Keep the blue accent.');
        const { events } = await readRunEvents(ref);
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'warning',
            message: expect.stringMatching(/queued-design\.png.*file not found/i),
          }),
        );
      }
      if (supportsImages) {
        expect(run.stderr).not.toContain('image dropped');
      } else {
        expect(run.stderr.match(/1 image dropped: the planner takes no images\./g)).toHaveLength(1);
      }
    } finally {
      restorePath();
    }
  },
);
