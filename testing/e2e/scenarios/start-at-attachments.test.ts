import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachmentFailureText } from '../../../src/core/attachments/failure.js';
import { loadConfig, writeConfig } from '../../../src/core/config/load/io.js';
import { configPath } from '../../../src/core/config/load/document.js';
import {
  PLAN_JSON_FILE,
  sessionDir,
  sessionsRoot,
  SPLITBRIEF_DIR,
} from '../../../src/core/paths.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import { sha256Hex } from '../../../src/utils/sha256.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import {
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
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
