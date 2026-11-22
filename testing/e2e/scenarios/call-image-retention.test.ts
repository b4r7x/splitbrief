import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { rememberDetectedTools } from '#testing/helpers/factories/detection.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { seedSignInFile } from '#testing/helpers/sign-in-home.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { TUI_SHOTS_PNG } from '#testing/helpers/tui-shots-renders.js';
import { storeCallImage } from '../../../src/core/attachments/clipboard-image.js';
import {
  pruneClipboardImages,
  registerClipboardProject,
} from '../../../src/core/attachments/clipboard-retention.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { detectAvailableCliTools } from '../../../src/engine/detection/detect.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import {
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  PLAN_ANSWER,
} from '../helpers/stop-continue-fixture.js';

let fixture: ReturnType<typeof createStopContinueFixture>;
let home: ReturnType<typeof useTrustHome>;
let bin: string;
let source: string;
let receipt: string;
let restorePath: () => void;

beforeEach(() => {
  fixture = createStopContinueFixture(
    () => `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});`,
    { isolation: 'none' },
  );
  home = useTrustHome('call-image-cleanup');
  bin = join(fixture.tmpDir, 'bin');
  mkdirSync(bin);
  restorePath = activateSafeCliShimPath(bin);
  source = join(realpathSync(fixture.tmpDir), 'layout.png');
  writeFileSync(source, TUI_SHOTS_PNG);
  receipt = join(fixture.tmpDir, 'opened-path');
});

afterEach(() => {
  restorePath();
  home.restore();
  cleanupTempDir(fixture.tmpDir);
});

async function runWithImage(tool: 'cursor' | 'codex' | 'command-code', signal?: AbortSignal) {
  const descriptor = CLI_TOOL_CATALOG[tool];
  const model = tool === 'command-code' ? 'fixture/vision' : undefined;
  seedSignInFile(home.home, tool);
  writeFakeNodeCli(
    bin,
    descriptor.command,
    `
const fs = require('node:fs');
const args = process.argv.slice(2);
const tool = ${JSON.stringify(tool)};
if (args.includes('--version')) { console.log((tool === 'codex' ? 'codex ' : '') + ${JSON.stringify(descriptor.compatibility.testedVersion)}); process.exit(0); }
if (args.includes('status')) {
  console.log(tool === 'command-code' ? '{"authenticated":true,"user":"fixture"}' : tool === 'cursor' ? 'Logged in as fixture@example.com' : 'Logged in using ChatGPT');
  process.exit(0);
}
if (args.includes('--list-models')) { console.log('auto - Auto'); process.exit(0); }
const prompt = fs.readFileSync(0, 'utf8');
const path = tool === 'codex' ? args[args.indexOf('--image') + 1] : JSON.parse(prompt.split('\\nAttached image paths\\n')[1])[0];
if (!fs.readFileSync(path).equals(fs.readFileSync(${JSON.stringify(source)}))) throw new Error('Image bytes changed');
fs.writeFileSync(${JSON.stringify(receipt + '.tmp')}, path);
fs.renameSync(${JSON.stringify(receipt + '.tmp')}, ${JSON.stringify(receipt)});
const result = ${JSON.stringify(JSON.stringify(PLAN_ANSWER))};
if (tool === 'command-code') {
  const { port1, port2 } = new (require('node:worker_threads').MessageChannel)();
  port1.on('message', () => port2.close());
} else if (tool === 'cursor') {
  console.log(JSON.stringify({ type: 'tool_call', subtype: 'completed', call_id: 'read-image',
    tool_call: { readToolCall: { args: { path }, result: { success: { path, fileSize: fs.statSync(path).size } } } } }));
  console.log(JSON.stringify({ type: 'assistant', message: { content: result } }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', result, is_error: false }));
} else {
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: result } }));
  console.log(JSON.stringify({ type: 'turn.completed' }));
}
`,
  );
  const config = loadConfig(fixture.projectDir).config;
  writeConfig(fixture.projectDir, {
    ...config,
    planner: { kind: 'cli', tool, ...(model && { model }), contextLength: 200_000 },
    reviewer: config.planner,
  });
  const tools = await detectAvailableCliTools({ projectDir: fixture.projectDir, tools: [tool] });
  await rememberDetectedTools(
    fixture.projectDir,
    tools,
    model ? [{ tool, models: [{ id: model, supportsImages: true }], probedAt: Date.now() }] : [],
  );
  await trustDeclaredRunners({
    projectDir: fixture.projectDir,
    config: loadConfig(fixture.projectDir).config,
    pathEnv: process.env.PATH ?? '',
  });
  return spawnCli({
    args: [
      'dist/cli.js',
      'start',
      'smoke',
      '@' + source,
      '--plain',
      '--allow-repo-runners',
      '--project',
      fixture.projectDir,
    ],
    stateHome: fixture.stateHome,
    reapProjectDir: fixture.projectDir,
    timeoutMs: 60_000,
    signal,
  });
}

function openedPath() {
  const path = readFileSync(receipt, 'utf8');
  expect(path).not.toBe(source);
  return path;
}

async function sweepAfterExit() {
  await registerClipboardProject(realpathSync(fixture.projectDir));
  const control = await storeCallImage(
    {
      path: source,
      kind: 'image',
      id: 'control',
      mimeType: 'image/png',
      sizeBytes: TUI_SHOTS_PNG.length,
    },
    TUI_SHOTS_PNG,
  );
  await pruneClipboardImages(() => true);
  expect(existsSync(control), 'retention must reclaim an unreferenced control image').toBe(false);
}

it('review F1: a clean headless exit reclaims the Codex call copy', async () => {
  const result = await runWithImage('codex');
  expect(result.exitCode, result.stderr + result.stdout).toBe(0);
  const path = openedPath();
  expect(existsSync(path), path).toBe(false);
});

it('review F2: retention reclaims the private Command Code copy after the owner dies', async () => {
  const controller = new AbortController();
  const run = runWithImage('command-code', controller.signal);
  try {
    await expect.poll(() => existsSync(receipt), { timeout: 45_000 }).toBe(true);
    expect(readFileSync(openedPath())).toEqual(TUI_SHOTS_PNG);
  } finally {
    controller.abort();
    await run;
  }
  await sweepAfterExit();
  const path = openedPath();
  expect(existsSync(path), path).toBe(false);
});

it('review F3: a saved Cursor read event lets retention reclaim the finished call copy', async () => {
  const result = await runWithImage('cursor');
  expect(result.exitCode, result.stderr + result.stdout).toBe(0);
  await sweepAfterExit();
  const path = openedPath();
  expect(existsSync(path), path).toBe(false);
});
