import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { taskId } from '../../../src/core/schemas/task.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { plainUserMessage } from '../../../src/core/types/user-input.js';
import { detectAvailableCliTools } from '../../../src/engine/detection/detect.js';
import { recordSteerCorrection } from '../../../src/engine/orchestrator/queue/build-corrections.js';
import { enqueueUserMessage } from '../../../src/engine/orchestrator/queue/enqueue.js';
import { createRecoveryBus } from '../../../src/engine/orchestrator/recovery/bus.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { rememberDetectedTools } from '#testing/helpers/factories/detection.js';
import { seedSignInFile } from '#testing/helpers/sign-in-home.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { expectCallImagePath } from '#testing/helpers/user-message.js';
import { passingVerdict } from '#testing/helpers/typed-planner.js';
import { installPlannerClaude } from '../helpers/claude-plan-seat.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import { readSteeringLog } from '../helpers/steer-e2e-workflow.js';
import {
  cli,
  createStopContinueFixture,
  escapingImplementerScript,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  readState,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

function screenshot(dir: string, id: string) {
  const path = join(dir, id + '.png');
  writeFileSync(path, 'image');
  return { id, kind: 'image' as const, path, mimeType: 'image/png', sizeBytes: 5 };
}

async function haltedRun(
  target: StopContinueFixture,
  reason: 'checkout-changed' | 'seat-protocol-error',
) {
  const start = await cli(target, ['start', 'smoke']);
  expect(start.exitCode, start.stderr).toBe(1);
  const sessionId = readActive(target.projectDir);
  if (!sessionId) throw new Error('Expected an active session');
  const ref = { projectDir: target.projectDir, sessionId };
  const state = readState(target, sessionId);
  expect(state.pendingRecovery?.reason).toBe(reason);
  return {
    ...ref,
    state,
    bus: createRecoveryBus(ref),
    config: loadConfig(target.projectDir).config,
  };
}

it('rr-r14 F1: continue reports one readable path on first delivery of a saved correction', async () => {
  const imagePrefix = '[image:visible] = ';
  const target = createStopContinueFixture(
    (projectDir) => {
      const capture = join(dirname(projectDir), 'build-input.txt');
      const opened = join(dirname(projectDir), 'image-opened');
      return (
        `import { appendFileSync, readFileSync } from 'node:fs';
process.stdin.on('data', (data) => appendFileSync(${JSON.stringify(capture)}, data));
process.stdin.on('end', () => {
  const prefix = ${JSON.stringify(imagePrefix)};
  const line = readFileSync(${JSON.stringify(capture)}, 'utf8').split('\\n')
    .find((line) => line.startsWith(prefix));
  if (line !== undefined) {
    writeFileSync(${JSON.stringify(opened)}, readFileSync(line.slice(prefix.length)));
  }
});
` + escapingImplementerScript(projectDir)
      );
    },
    { builtCli: true },
  );
  try {
    const ref = await haltedRun(target, 'checkout-changed');
    const visible = screenshot(target.tmpDir, 'visible');
    const missing = screenshot(target.tmpDir, 'removed');
    // Replay a stop after saving the steer and before its first BUILD dispatch.
    recordSteerCorrection({
      ...ref,
      taskId: taskId('T001'),
      message: { ...plainUserMessage('Check the screenshots'), images: [visible, missing] },
    });
    unlinkSync(missing.path);
    const retry = await cli(target, ['continue', ref.sessionId, '--action', 'retry']);
    expect(retry.exitCode, retry.stderr).toBe(0);
    const received = readFileSync(join(target.tmpDir, 'build-input.txt'), 'utf8');
    const imageLine = received.split('\n').find((line) => line.startsWith(imagePrefix));
    const copy = expectCallImagePath(imageLine?.slice(imagePrefix.length), visible.path);
    expect(readFileSync(join(target.tmpDir, 'image-opened'))).toEqual(readFileSync(visible.path));
    expect(existsSync(copy)).toBe(false);
    expect(received).toContain('Could not attach removed.png.');
    const counts = readSteeringLog(ref.projectDir, ref.sessionId).flatMap((entry) =>
      entry.kind === 'event' && entry.type === 'build_images_as_paths' ? [entry.data.count] : [],
    );
    expect(counts).toEqual([1]);
  } finally {
    cleanupTempDir(target.tmpDir);
  }
});

it('rr-r14 F2: REVIEW continues if the carried screenshot disappears at the transport read', async () => {
  const target = createStopContinueFixture(
    () => `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
`,
    { builtCli: true },
  );
  const home = useTrustHome('review-image-read');
  const bin = join(target.tmpDir, 'bin');
  mkdirSync(bin);
  const restore = activateSafeCliShimPath(bin);
  try {
    seedSignInFile(home.home, 'claude-code');
    const calls = join(target.tmpDir, 'claude-calls.jsonl');
    const installReviewer = (review: unknown) =>
      installPlannerClaude(bin, calls, {
        plan: {},
        consult: {},
        review,
        refusal: 'none',
      });
    installReviewer({});
    writeConfig(target.projectDir, {
      ...loadConfig(target.projectDir).config,
      reviewer: { kind: 'cli', tool: 'claude-code', model: 'sonnet' },
    });
    await rememberDetectedTools(
      target.projectDir,
      await detectAvailableCliTools({
        projectDir: target.projectDir,
        tools: ['claude-code'],
      }),
    );
    const ref = await haltedRun(target, 'seat-protocol-error');
    installReviewer(passingVerdict({ kind: 'final', taskIds: ['T001'], criterionIds: ['C1'] }));
    const image = screenshot(target.tmpDir, 'layout');
    const message = { ...plainUserMessage('Compare the saved layout.'), images: [image] };
    enqueueUserMessage({ ...ref, message, phase: 'final-review', reviewNone: false });
    // Schedule a real unlink at the filesystem read without changing its result or timing a sleep.
    const preload = join(target.tmpDir, 'remove-screenshot.mjs');
    writeFileSync(
      preload,
      `import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const read = fs.readFile.bind(fs);
const target = ${JSON.stringify(image.path)};
let removed = false;
fs.readFile = async (path, ...args) => {
  if (path === target && !removed) {
    removed = true;
    await fs.unlink(path);
  }
  return read(path, ...args);
};
syncBuiltinESMExports();
`,
    );
    const retry = await spawnCli({
      args: [
        '--import',
        preload,
        'dist/cli.js',
        'continue',
        ref.sessionId,
        '--action',
        'retry',
        '--allow-repo-runners',
        '--plain',
        '--project',
        target.projectDir,
      ],
      stateHome: target.stateHome,
      timeoutMs: 60_000,
    });
    expect(existsSync(image.path), retry.stderr + retry.stdout).toBe(false);
    expect(retry.exitCode, retry.stderr + retry.stdout).toBe(0);
    const received = readFileSync(calls, 'utf8');
    expect(received).toContain(message.text);
    expect(received.match(/Could not attach layout\.png\./g)).toHaveLength(1);
  } finally {
    restore();
    home.restore();
    cleanupTempDir(target.tmpDir);
  }
});

it('rr-r14b F1: continue gives Codex REVIEW the prepared bytes when the source disappears at its image read', async () => {
  const target = createStopContinueFixture(
    () => `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
`,
    { builtCli: true },
  );
  const home = useTrustHome('codex-review-image-read');
  const bin = join(target.tmpDir, 'bin');
  mkdirSync(bin);
  const restore = activateSafeCliShimPath(bin);
  try {
    seedSignInFile(home.home, 'codex');
    const source = join(target.tmpDir, 'layout.png');
    const receipt = join(target.tmpDir, 'image-read.txt');
    const verdict = passingVerdict({ kind: 'final', taskIds: ['T001'], criterionIds: ['C1'] });
    writeFakeNodeCli(
      bin,
      'codex',
      `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('codex ${CLI_TOOL_CATALOG.codex.compatibility.testedVersion}');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  console.log('Logged in using ChatGPT');
  process.exit(0);
}
if (!args.includes('exec')) throw new Error('Unexpected Codex invocation');
fs.readFileSync(0);
const flag = args.indexOf('--image');
if (flag !== -1) {
  fs.unlinkSync(${JSON.stringify(source)});
  try {
    fs.writeFileSync(${JSON.stringify(receipt)}, fs.readFileSync(args[flag + 1]));
  } catch (err) {
    fs.writeFileSync(${JSON.stringify(receipt)}, String(err));
    throw err;
  }
}
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message',
  text: flag === -1 ? '{}' : ${JSON.stringify(JSON.stringify(verdict))} } }));
console.log(JSON.stringify({ type: 'turn.completed' }));
`,
    );
    writeConfig(target.projectDir, {
      ...loadConfig(target.projectDir).config,
      reviewer: { kind: 'cli', tool: 'codex' },
    });
    await rememberDetectedTools(
      target.projectDir,
      await detectAvailableCliTools({
        projectDir: target.projectDir,
        tools: ['codex'],
      }),
    );
    const ref = await haltedRun(target, 'seat-protocol-error');
    const bytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
      'base64',
    );
    writeFileSync(source, bytes);
    const image = {
      id: 'layout',
      kind: 'image' as const,
      path: source,
      mimeType: 'image/png',
      sizeBytes: bytes.length,
    };
    enqueueUserMessage({
      ...ref,
      phase: 'final-review',
      reviewNone: false,
      message: { ...plainUserMessage('Compare the saved layout.'), images: [image] },
    });
    const result = await cli(target, ['continue', ref.sessionId, '--action', 'retry']);
    const opened = readFileSync(receipt);
    expect(opened.equals(bytes), result.stdout + result.stderr + opened.toString()).toBe(true);
    expect(result.exitCode, result.stderr).toBe(0);
  } finally {
    restore();
    home.restore();
    cleanupTempDir(target.tmpDir);
  }
});

it('continue gives Codex BUILD the prepared bytes when the source disappears at its image read', async () => {
  const target = createStopContinueFixture(() => '', { builtCli: true });
  const home = useTrustHome('codex-build-image-read');
  const bin = join(target.tmpDir, 'bin');
  mkdirSync(bin);
  const restore = activateSafeCliShimPath(bin);
  try {
    seedSignInFile(home.home, 'codex');
    const source = join(target.tmpDir, 'layout.png');
    const receipt = join(target.tmpDir, 'build-image-read.txt');
    writeFakeNodeCli(
      bin,
      'codex',
      `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('codex ${CLI_TOOL_CATALOG.codex.compatibility.testedVersion}');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  console.log('Logged in using ChatGPT');
  process.exit(0);
}
if (!args.includes('exec')) throw new Error('Unexpected Codex invocation');
fs.readFileSync(0);
const flag = args.indexOf('--image');
if (flag === -1) {
  require('node:child_process').spawnSync('git', ['-C', ${JSON.stringify(target.projectDir)}, 'branch', 'escaped']);
} else {
  fs.unlinkSync(${JSON.stringify(source)});
  try {
    fs.writeFileSync(${JSON.stringify(receipt)}, fs.readFileSync(args[flag + 1]));
  } catch (err) {
    fs.writeFileSync(${JSON.stringify(receipt)}, String(err));
    throw err;
  }
}
fs.mkdirSync('src', { recursive: true });
fs.writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
fs.writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Done' } }));
console.log(JSON.stringify({ type: 'turn.completed' }));
`,
    );
    writeConfig(target.projectDir, {
      ...loadConfig(target.projectDir).config,
      implementer: { kind: 'cli', tool: 'codex' },
    });
    await rememberDetectedTools(
      target.projectDir,
      await detectAvailableCliTools({ projectDir: target.projectDir, tools: ['codex'] }),
    );
    const ref = await haltedRun(target, 'checkout-changed');
    const image = screenshot(target.tmpDir, 'layout');
    const bytes = readFileSync(image.path);
    recordSteerCorrection({
      ...ref,
      taskId: taskId('T001'),
      message: { ...plainUserMessage('Compare the saved layout.'), images: [image] },
    });
    const result = await cli(target, ['continue', ref.sessionId, '--action', 'retry']);
    const opened = readFileSync(receipt);
    expect(opened.equals(bytes), result.stdout + result.stderr + opened.toString()).toBe(true);
    expect(result.exitCode, result.stderr).toBe(0);
  } finally {
    restore();
    home.restore();
    cleanupTempDir(target.tmpDir);
  }
});
