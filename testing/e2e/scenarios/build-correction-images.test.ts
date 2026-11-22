import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { isQueuedMessagePendingFirstDelivery } from '../../../src/core/queue/state.js';
import { sessionsRoot } from '../../../src/core/paths.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { detectAvailableCliTools } from '../../../src/engine/detection/detect.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import { seedSignInFile } from '#testing/helpers/sign-in-home.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import {
  detectionPresentation,
  rememberDetectedTools,
} from '#testing/helpers/factories/detection.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome as createTrustHome } from '#testing/helpers/trust-home.js';
import { readSteeringLog as readLog } from '../helpers/steer-e2e-workflow.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import {
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
} from '../helpers/stop-continue-fixture.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const CORRECTION = 'QUEUE_CORRECTION_FOR_T001';
const WAIT = { timeout: 45_000, interval: 20 };

const CaptureSchema = z.object({
  call: z.number(),
  cwd: z.string(),
  prompt: z.string(),
  args: z.array(z.string()),
  imageMisses: z.array(z.string()),
  imageReads: z.array(z.object({ path: z.string(), bytes: z.string() })),
});

const BUILD_CASES = [
  { tool: 'cursor', isolation: 'none', disappears: false, removedAtOpen: false },
  { tool: 'cursor', isolation: 'worktree', disappears: false, removedAtOpen: false },
  { tool: 'cursor', isolation: 'none', disappears: true, removedAtOpen: false },
  { tool: 'codex', isolation: 'none', disappears: false, removedAtOpen: false },
  { tool: 'codex', isolation: 'none', disappears: false, removedAtOpen: true },
] as const;

it.each(BUILD_CASES)(
  '$tool BUILD reads its correction image ($isolation, disappears=$disappears, removedAtOpen=$removedAtOpen)',
  runBuildScenario,
);

async function runBuildScenario({
  tool,
  isolation,
  disappears,
  removedAtOpen,
}: (typeof BUILD_CASES)[number]) {
  const target = createStopContinueFixture(() => '', { isolation });
  const home = createTrustHome('e2e-build-queue-home');
  let restorePath: (() => void) | undefined;
  const received = join(target.tmpDir, 'received.jsonl');
  const started = join(target.tmpDir, 'build-started');
  const release = join(target.tmpDir, 'release-build');
  const corrected = join(target.tmpDir, 'build-corrected');
  const checks = join(target.tmpDir, 'checks.jsonl');
  const imageDir =
    isolation === 'worktree' ? realpathSync(target.projectDir) : realpathSync(target.tmpDir);
  const imagePath = join(disappears ? realpathSync(target.tmpDir) : imageDir, 'reference.png');
  const sibling = join(imageDir, 'sibling.png');
  const notePath = join(realpathSync(target.tmpDir), 'requirements.md');
  const note = 'Keep the greeting synchronous. IMAGE_CORRECTION_TEXT_ATTACHMENT';
  writeFileSync(
    imagePath,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
      'base64',
    ),
  );
  const bytes = readFileSync(imagePath);
  writeFileSync(sibling, bytes);
  writeFileSync(notePath, note);
  try {
    seedSignInFile(home.home, tool, { xdgConfigHome: home.home });
    if (tool === 'cursor')
      seedSignInFile(home.home, tool, { xdgConfigHome: join(home.home, 'xdg') });
    const bin = join(target.tmpDir, 'bin');
    mkdirSync(bin);
    writeFakeNodeCli(
      bin,
      tool === 'codex' ? 'codex' : 'cursor-agent',
      `
const codex = ${tool === 'codex'};
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') {
console.log((codex ? 'codex ' : '') + ${JSON.stringify(CLI_TOOL_CATALOG[tool].compatibility.testedVersion)}); process.exit(0);
}
if (codex && args[0] === 'login' && args[1] === 'status') { console.log('Logged in using ChatGPT'); process.exit(0); }
if (args[0] === 'status') { console.log('Logged in as fixture@example.com'); process.exit(0); }
if (args[0] === '--list-models') { console.log('auto - Auto'); process.exit(0); }
if (!args.includes(codex ? 'exec' : '--print')) throw new Error('Unexpected BUILD invocation');
const prompt = fs.readFileSync(0, 'utf8');
const done = (result) => {
  if (codex) {
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: result } }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }));
  } else {
    console.log(JSON.stringify({ type: 'assistant', message: { content: result } }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', result, is_error: false }));
  }
};
if (args.includes(codex ? 'read-only' : 'plan')) {
  const result = require('node:child_process').execFileSync(process.execPath, [${JSON.stringify(join(target.projectDir, 'tools', 'planner.mjs'))}], { input: prompt, encoding: 'utf8' });
  done(result);
  process.exit(0);
}
const received = ${JSON.stringify(received)};
const call = fs.existsSync(received) ? fs.readFileSync(received, 'utf8').trim().split('\\n').length + 1 : 1;
const list = prompt.split('\\nAttached image paths\\n').at(1);
const images = codex
  ? args.flatMap((arg, index) => arg === '--image' ? [args[index + 1]] : [])
  : list === undefined ? [] : JSON.parse(list);
if (call === 2 && ${removedAtOpen}) fs.unlinkSync(${JSON.stringify(imagePath)});
const imageReads = [];
const imageMisses = [];
const read = (path, call_id) => {
  const emit = (subtype, result) => console.log(JSON.stringify({
    type: 'tool_call', subtype, call_id,
    tool_call: { readToolCall: { args: { path }, result } },
  }));
  if (!codex) emit('started');
  let data;
  try {
    data = fs.readFileSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT' || !images.includes(path)) throw error;
    imageMisses.push(path);
    if (!codex) emit('completed', { error: { message: error.message } });
    return;
  }
  if (images.includes(path)) imageReads.push({ path, bytes: data.toString('hex') });
  if (!codex) emit('completed', { success: { path, fileSize: data.length } });
};
for (const path of images) read(path, 'image');
if (call === 2 && ${isolation === 'worktree'}) read(${JSON.stringify(sibling)}, 'sibling');
fs.appendFileSync(received, JSON.stringify({ call, cwd: process.cwd(), prompt, args, imageReads, imageMisses }) + '\\n');
fs.mkdirSync('src', { recursive: true });
fs.writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
fs.writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
const finish = () => done('Greeting complete');
if (call === 1) {
  fs.writeFileSync(${JSON.stringify(started)}, '');
  const release = ${JSON.stringify(release)};
  const finishAfterRelease = () => {
    if (!fs.existsSync(release)) return;
    fs.unwatchFile(release, finishAfterRelease);
    finish();
  };
  fs.watchFile(release, { interval: 20 }, finishAfterRelease);
  finishAfterRelease();
} else {
  if (!prompt.includes(${JSON.stringify(CORRECTION)})) throw new Error('Correction missing from running brief');
  fs.writeFileSync(${JSON.stringify(corrected)}, '');
  finish();
}
`,
    );
    restorePath = activateSafeCliShimPath(bin);
    writeFileSync(
      join(target.projectDir, 'tools', 'check.mjs'),
      `
import { appendFileSync, existsSync } from 'node:fs';
const corrected = existsSync(${JSON.stringify(corrected)});
appendFileSync(${JSON.stringify(checks)}, JSON.stringify({ corrected }) + '\\n');
if (!corrected) throw new Error('Checks ran before the BUILD correction pass');
`,
    );
    const config = loadConfig(target.projectDir).config;
    const seat = { kind: 'cli', tool, ...(tool === 'codex' && { model: 'gpt-5-codex' }) } as const;
    writeConfig(target.projectDir, {
      ...config,
      planner: seat,
      implementer: { ...seat, contextLength: 200_000 },
      validation: { ...config.validation, testCommand: 'node ./tools/check.mjs' },
    });
    const env: Readonly<Record<string, string>> = {
      ...safeChildEnvironment(home.home, [bin]),
      XDG_STATE_HOME: target.stateHome,
    };
    await trustDeclaredRunners({
      projectDir: target.projectDir,
      config: loadConfig(target.projectDir).config,
      pathEnv: env.PATH ?? '',
    });
    const tools = await detectAvailableCliTools({
      projectDir: target.projectDir,
      tools: [tool],
    });
    expect(detectionPresentation(tools[0])?.diagnostic.state).toBe('ready');
    await rememberDetectedTools(target.projectDir, tools);
    const offline = join(target.tmpDir, 'offline.mjs');
    writeFileSync(
      offline,
      "globalThis.fetch = async () => { throw new Error('Network disabled in queue E2E'); };\n",
    );
    await runWithPtyChild(
      {
        requirement: 'required',
        argv: [
          '--import',
          offline,
          'dist/cli.js',
          'start',
          'smoke',
          '--allow-repo-runners',
          '--project',
          target.projectDir,
        ],
        spawnOptions: {
          name: 'xterm-256color',
          cols: 100,
          rows: 30,
          cwd: REPO_ROOT,
          env,
        },
      },
      async (child) => {
        const exit = Promise.withResolvers<PtyExitEvent>();
        let outcome: PtyExitEvent | undefined;
        let terminal = '';
        const exitListener = child.onExit((event) => {
          outcome = event;
          exit.resolve(event);
        });
        const dataListener = child.onData((data) => {
          terminal += data;
        });
        try {
          await expect
            .poll(() => existsSync(started), { ...WAIT, message: 'BUILD never started' })
            .toBe(true);
          const sessionId = readdirSync(sessionsRoot(target.projectDir))[0];
          if (sessionId === undefined) throw new Error('BUILD started without a run session');
          const before = loadState({ projectDir: target.projectDir, sessionId });
          expect(before?.phase).toBe('implementing');
          await expect.poll(() => terminal, WAIT).toContain('Message BUILD on T001');
          child.write(`${CORRECTION} @${imagePath} @${notePath}`);
          await expect.poll(() => terminal, WAIT).toContain('requirements.md');
          child.write('\r');
          await expect
            .poll(
              () =>
                readLog(target.projectDir, sessionId).some(
                  (entry) => entry.kind === 'event' && entry.type === 'message_queued',
                ),
              WAIT,
            )
            .toBe(true);
          const queuedState = loadState({ projectDir: target.projectDir, sessionId });
          expect(
            queuedState?.messageQueue.filter(isQueuedMessagePendingFirstDelivery),
          ).toHaveLength(1);
          expect(existsSync(checks)).toBe(false);
          if (disappears) unlinkSync(imagePath);
          writeFileSync(release, '');
          await expect
            .poll(
              () =>
                readLog(target.projectDir, sessionId).some(
                  (entry) => entry.kind === 'event' && entry.type === 'workflow_complete',
                ),
              { ...WAIT, message: 'Workflow did not complete' },
            )
            .toBe(true);
          const log = readLog(target.projectDir, sessionId);
          const queuedIndex = log.findIndex(
            (entry) => entry.kind === 'event' && entry.type === 'message_queued',
          );
          const drainedIndex = log.findIndex(
            (entry) => entry.kind === 'event' && entry.type === 'queue_drained',
          );
          expect(drainedIndex).toBeGreaterThan(queuedIndex);
          const queued = log[queuedIndex];
          const drained = log[drainedIndex];
          expect(queued).toMatchObject({
            taskId: 'T001',
            data: { seat: 'build' },
          });
          expect(queued).not.toMatchObject({ data: { steerable: true } });
          expect(drained).toMatchObject({ taskId: 'T001', data: { seat: 'build', count: 1 } });
          const state = loadState({ projectDir: target.projectDir, sessionId });
          expect(state?.phase).toBe('complete');
          expect(state?.tasks).toMatchObject([{ id: 'T001', status: 'done' }]);
          expect(state?.messageQueue).toHaveLength(1);
          expect(state?.messageQueue.filter(isQueuedMessagePendingFirstDelivery)).toHaveLength(0);
          expect(state?.messageQueue[0]?.deliveredTo?.implementer).toBeDefined();
          const queuedId = state?.messageQueue[0]?.id;
          expect(queued).toMatchObject({ data: { id: queuedId } });
          expect(drained).toMatchObject({ data: { ids: [queuedId] } });
          const calls = readFileSync(received, 'utf8')
            .trim()
            .split('\n')
            .map((line) => CaptureSchema.parse(JSON.parse(line)));
          expect(calls).toHaveLength(2);
          const [first, correction] = calls;
          if (first === undefined || correction === undefined)
            throw new Error('Missing BUILD calls');
          expect(first.prompt).not.toContain(CORRECTION);
          expect(first.args).not.toContain('--image');
          expect(correction.prompt).toContain(CORRECTION);
          expect(correction.prompt).toContain(note);
          expect(correction.prompt).toContain(notePath);
          if (tool === 'codex') {
            expect(correction.args.indexOf('--image')).toBeGreaterThan(-1);
            expect(correction.args[correction.args.indexOf('--image') + 1]).toBe(
              correction.imageReads[0]?.path,
            );
            expect(correction.args.filter((arg) => arg === '--image')).toHaveLength(1);
          } else {
            expect(correction.args).not.toContain('--image');
          }
          expect(first.imageReads).toEqual([]);
          expect(correction.imageMisses).toEqual([]);
          if (disappears) {
            expect(correction.prompt.match(/Could not attach reference\.png\./g)).toHaveLength(1);
            expect(correction.prompt.match(/reference\.png/g)).toHaveLength(1);
          }
          expect(correction.imageReads).toEqual(
            disappears
              ? []
              : [
                  {
                    path: expect.stringContaining('/.splitbrief/clipboard/'),
                    bytes: bytes.toString('hex'),
                  },
                ],
          );
          const outsideReads = log.filter(
            (entry) =>
              entry.kind === 'event' &&
              entry.type === 'warning' &&
              typeof entry.data.message === 'string' &&
              entry.data.message.includes('with read'),
          );
          for (const { path } of correction.imageReads) {
            expect(
              outsideReads.some((entry) => JSON.stringify(entry).includes(basename(path))),
            ).toBe(false);
          }
          if (isolation === 'worktree') {
            expect(
              outsideReads.some((entry) => JSON.stringify(entry).includes('sibling.png')),
            ).toBe(true);
          }
          expect(correction.args).not.toContain(notePath);
          expect(state?.messageQueue[0]?.images).toMatchObject([
            { path: imagePath, mimeType: 'image/png' },
          ]);
          expect(state?.lineages?.T001?.correctionImages).toEqual(state?.messageQueue[0]?.images);
          expect(
            log.filter(
              (entry) =>
                entry.kind === 'event' &&
                entry.type === 'queue_drained' &&
                Array.isArray(entry.data.ids) &&
                entry.data.ids.includes(queuedId),
            ),
          ).toHaveLength(1);
          expect(calls.map((call) => call.cwd)).toEqual([first.cwd, first.cwd]);
          expect(readdirSync(sessionsRoot(target.projectDir))).toEqual([sessionId]);
          const checkCalls = readFileSync(checks, 'utf8')
            .trim()
            .split('\n')
            .map((line) => z.object({ corrected: z.boolean() }).parse(JSON.parse(line)));
          expect(checkCalls).toEqual([{ corrected: true }]);
          child.write('\x11');
          await expect
            .poll(() => outcome, { ...WAIT, message: 'Quit did not exit after cleanup' })
            .toBeDefined();
          expect(outcome?.exitCode, terminal).toBe(0);
        } catch (cause) {
          throw new Error(`Queue E2E failed; CLI exit: ${outcome?.exitCode}\n${terminal}`, {
            cause,
          });
        } finally {
          writeFileSync(release, '');
          try {
            if (outcome === undefined) await terminatePtyProcessGroup(child, exit.promise);
            await reapOrphanRunners(target.projectDir);
          } finally {
            dataListener.dispose();
            exitListener.dispose();
          }
        }
      },
    );
  } finally {
    restorePath?.();
    home.restore();
    cleanupTempDir(target.tmpDir);
  }
}
