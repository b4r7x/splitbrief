import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import sharp from 'sharp';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { buildConversationRows, rowText } from '#testing/helpers/event-rows.js';
import {
  detectionPresentation,
  rememberDetectedTools,
} from '#testing/helpers/factories/detection.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { expectCallImagePath, expectCopiedImage } from '#testing/helpers/user-message.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { groupEventsIntoSections } from '../../../src/core/sections/group.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { detectAvailableCliTools } from '../../../src/engine/detection/detect.js';
import { HeadlessJsonRecordSchema } from '../../../src/engine/events/public-json.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import {
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  PLAN_ANSWER,
} from '../helpers/stop-continue-fixture.js';
import { wholeFrames } from '../helpers/whole-frames.js';

const ROOT = resolve(import.meta.dirname, '../../..');
const SHARP_PATH = createRequire(import.meta.url).resolve('sharp');
const VIEWPORT = { cols: 160, rows: 46 };
const WAIT = { timeout: 20_000 };
const THREAD = 'codex-reported-image-thread';
const QUESTION = 'Which reference should the greeting follow?';
const DEFAULT = 'Follow the project style';
const FOLLOW_UP = 'How should the greeting handle empty names?';
const FOLLOW_UP_DEFAULT = 'Use a generic greeting';
const WORDS = 'Use this reference';
const FACT = 'Reference screenshot measures 1 by 1 pixel.';
const MISSING_FACT = 'The screenshot is unavailable, so the plan follows the written request.';
const CLEARED_FACT = 'The plan follows the written request.';

const CallSchema = z.object({ argv: z.array(z.string()), stdin: z.string(), cwd: z.string() });

function installCodex(
  bin: string,
  callLog: string,
  release: string,
  expectedImage: Buffer,
  replay: 'cold' | 'cleared' | 'continued' | 'fresh-turns',
) {
  writeFakeNodeCli(
    bin,
    'codex',
    `const fs = require('node:fs');
const argv = process.argv.slice(2);
if (argv[0] === '--version') {
  console.log('codex ${CLI_TOOL_CATALOG.codex.compatibility.testedVersion}');
  process.exit(0);
}
if (argv[0] === 'login' && argv[1] === 'status') {
  console.log('Logged in using ChatGPT');
  process.exit(0);
}
const exec = argv.indexOf('exec');
if (exec === -1) throw new Error('Unexpected Codex invocation: ' + argv.join(' '));
const stdin = fs.readFileSync(0, 'utf8');
const emit = (event) => console.log(JSON.stringify(event));
const finish = (text) => {
  emit({ type: 'item.completed', item: { type: 'agent_message', text } });
  emit({ type: 'turn.completed' });
};
if (argv.includes('workspace-write')) {
  fs.mkdirSync('src', { recursive: true });
  fs.writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
  fs.writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
  finish('Greeting complete.');
} else {
  const replay = ${JSON.stringify(replay)};
  const first = !fs.existsSync(${JSON.stringify(callLog)});
  fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify({ argv, stdin, cwd: process.cwd() }) + '\\n');
  const resumed = argv[exec + 1] === 'resume';
  if (!resumed && (replay === 'continued' || first)) {
    if (replay !== 'cold' && replay !== 'fresh-turns') {
      emit({ type: 'thread.started', thread_id: ${JSON.stringify(THREAD)} });
    }
    const release = ${JSON.stringify(release)};
    const ask = () => finish(JSON.stringify({ result: {
      kind: 'questions',
      questions: [{ id: 'reference', text: ${JSON.stringify(QUESTION)}, choices: null, default: ${JSON.stringify(DEFAULT)} }],
    } }));
    fs.watchFile(release, { interval: 25 }, () => {
      if (!fs.existsSync(release)) return;
      fs.unwatchFile(release);
      ask();
    });
    if (fs.existsSync(release)) {
      fs.unwatchFile(release);
      ask();
    }
  } else {
    if (replay === 'fresh-turns' && !stdin.includes(${JSON.stringify(FOLLOW_UP_DEFAULT)})) {
      finish(JSON.stringify({ result: {
        kind: 'questions',
        questions: [{ id: 'empty-name', text: ${JSON.stringify(FOLLOW_UP)}, choices: null, default: ${JSON.stringify(FOLLOW_UP_DEFAULT)} }],
      } }));
      return;
    }
    if (replay === 'cleared' && resumed) {
      emit({ type: 'turn.failed', error: { message: 'Session not found' } });
      process.exitCode = 1;
      return;
    }
    const thread = resumed ? argv.at(-2) : ${JSON.stringify(THREAD)};
    if (thread !== ${JSON.stringify(THREAD)} || argv.at(-1) !== '-') throw new Error('Wrong resume operands');
    if (replay !== 'fresh-turns') emit({ type: 'thread.started', thread_id: thread });
    if (replay === 'cleared') {
      const plan = ${JSON.stringify(PLAN_ANSWER.result)};
      plan.summary = ${JSON.stringify(CLEARED_FACT)};
      finish(JSON.stringify({ result: plan }));
      return;
    }
    const imageOption = argv.indexOf('--image');
    const imageName = 'reference screenshot.png';
    if (imageOption === -1 && stdin.includes(imageName) && stdin.includes(${JSON.stringify(WORDS)})) {
      const plan = ${JSON.stringify(PLAN_ANSWER.result)};
      plan.summary = ${JSON.stringify(MISSING_FACT)};
      finish(JSON.stringify({ result: plan }));
      return;
    }
    if (imageOption === -1) throw new Error('Resumed call did not receive --image');
    const image = fs.readFileSync(argv[imageOption + 1]);
    if (!image.equals(Buffer.from(${JSON.stringify(expectedImage.toString('base64'))}, 'base64'))) {
      throw new Error('Wrong reference image');
    }
    const sharp = require(${JSON.stringify(SHARP_PATH)});
    sharp(image).raw().toBuffer({ resolveWithObject: true }).then(({ info }) => {
      const plan = ${JSON.stringify(PLAN_ANSWER.result)};
      plan.summary = 'Reference screenshot measures ' + info.width + ' by ' + info.height + ' pixel.';
      finish(JSON.stringify({ result: plan }));
    }).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  }
}`,
  );
}

type Tui = {
  screen: () => string;
  write: (keys: string) => void;
  quit: () => Promise<void>;
};

async function inTui(
  env: Readonly<Record<string, string>>,
  argv: readonly string[],
  drive: (tui: Tui) => Promise<void>,
) {
  await runWithPtyChild(
    {
      requirement: 'required',
      argv,
      spawnOptions: { name: 'xterm-256color', ...VIEWPORT, cwd: ROOT, env },
    },
    async (child) => {
      const exited = Promise.withResolvers<PtyExitEvent>();
      let outcome: PtyExitEvent | undefined;
      const terminal = new XtermHeadless.Terminal({
        ...VIEWPORT,
        allowProposedApi: true,
        logLevel: 'off',
      });
      const screen = () => {
        const buffer = terminal.buffer.active;
        return Array.from(
          { length: VIEWPORT.rows },
          (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? '',
        ).join('\n');
      };
      const frames = wholeFrames((data) => terminal.write(data));
      const dataListener = child.onData(frames.feed);
      const exitListener = child.onExit((result) => {
        frames.flush();
        outcome = result;
        exited.resolve(result);
      });
      try {
        await drive({
          screen,
          write: (keys) => child.write(keys),
          quit: async () => {
            child.write('\x11');
            await expect.poll(() => outcome, WAIT).toMatchObject({ exitCode: 0 });
          },
        });
      } catch (cause) {
        throw new Error(`Codex resume image scenario failed\n${screen()}`, { cause });
      } finally {
        try {
          if (outcome === undefined) await terminatePtyProcessGroup(child, exited.promise);
        } finally {
          dataListener.dispose();
          exitListener.dispose();
          terminal.dispose();
        }
      }
    },
  );
}

async function attach({ screen, write }: Tui, imagePath: string) {
  write(`${WORDS} `);
  await expect.poll(screen, WAIT).toContain(WORDS);
  write(`\x1b[200~"${imagePath}"\x1b[201~`);
  await expect.poll(screen, WAIT).toContain(`${WORDS} [image #1]`);
  write(PTY_SUBMIT_INPUT);
}

it.each([
  { source: 'the opening request after restart', isolation: 'none', mode: 'cold' },
  { source: 'a question answer', isolation: 'none', mode: 'answer' },
  { source: 'a queued turn', isolation: 'none', mode: 'queue' },
  {
    source: 'an earlier queued turn on successive fresh calls',
    isolation: 'none',
    mode: 'fresh-turns',
  },
  { source: 'a queued turn with a missing screenshot', isolation: 'none', mode: 'missing' },
  {
    source: 'a queued screenshot cleared before an expired-thread replay',
    isolation: 'none',
    mode: 'cleared',
  },
  { source: 'a continued steer', isolation: 'worktree', mode: 'continue' },
  { source: 'a continued steer', isolation: 'none', mode: 'continue' },
  { source: 'a queued turn continued headlessly', isolation: 'none', mode: 'headless' },
] as const)(
  'Codex handles the image attached to $source ($isolation)',
  async ({ isolation, mode }) => {
    const target = createStopContinueFixture(() => '', { isolation });
    const home = useTrustHome('codex-resume-images');
    const tmp = realpathSync(target.tmpDir);
    const projectDir = realpathSync(target.projectDir);
    const imagePath = join(tmp, 'reference screenshot.png');
    const release = join(tmp, 'show-question');
    const advanceClock = join(tmp, 'advance-clock');
    const advanceFollowUpClock = join(tmp, 'advance-follow-up-clock');
    const callLog = join(tmp, 'calls.jsonl');
    const preload = join(tmp, 'fixture.mjs');
    const bin = join(tmp, 'bin');
    let restorePath: (() => void) | undefined;
    try {
      mkdirSync(join(home.home, '.codex'), { recursive: true });
      writeFileSync(join(home.home, '.codex', 'auth.json'), '{"fixture":true}\n');
      const image = await sharp({
        create: { width: 1, height: 1, channels: 3, background: '#3468ab' },
      })
        .png()
        .toBuffer();
      writeFileSync(imagePath, image);
      writeFileSync(
        preload,
        `import { existsSync } from 'node:fs';
globalThis.fetch = async () => { throw new Error('Network disabled in Codex resume image E2E'); };
const now = Date.now;
Date.now = () =>
  now() +
  (existsSync(${JSON.stringify(advanceClock)}) ? 1000 : 0) +
  (existsSync(${JSON.stringify(advanceFollowUpClock)}) ? 1000 : 0);
`,
      );
      mkdirSync(bin);
      installCodex(
        bin,
        callLog,
        release,
        image,
        mode === 'cold' || mode === 'cleared' || mode === 'fresh-turns' ? mode : 'continued',
      );
      restorePath = activateSafeCliShimPath(bin);
      const config = loadConfig(projectDir).config;
      const runner = {
        kind: 'cli',
        tool: 'codex',
        model: 'gpt-5-codex',
        contextLength: 200_000,
      } as const;
      writeConfig(projectDir, {
        ...config,
        planner: runner,
        implementer: runner,
        reviewer: 'none',
        workflow: { ...config.workflow, approve: 'plan' },
      });
      const tools = await detectAvailableCliTools({ projectDir, tools: ['codex'] });
      expect(detectionPresentation(tools[0])?.diagnostic.state).toBe('ready');
      await rememberDetectedTools(projectDir, tools);
      const env = { ...safeChildEnvironment(home.home, [bin]), XDG_STATE_HOME: target.stateHome };
      const argv = (...words: string[]) => [
        '--import',
        preload,
        'dist/cli.js',
        ...words,
        '--project',
        projectDir,
      ];
      const calls = () =>
        existsSync(callLog)
          ? readFileSync(callLog, 'utf8')
              .trimEnd()
              .split('\n')
              .filter(Boolean)
              .map((line) => CallSchema.parse(JSON.parse(line)))
          : [];
      const ref = () => {
        const sessionId = readActive(projectDir);
        if (sessionId === null) throw new Error('The run did not save a session ID');
        return { projectDir, sessionId };
      };

      const assertResumedCall = async () => {
        await expect.poll(() => calls().length, WAIT).toBe(2);
        const [fresh, resumed] = calls();
        if (!fresh || !resumed) throw new Error('Expected two Codex PLAN calls');
        if (mode === 'cold') {
          expect(fresh.argv).toContain('--image');
          expect(resumed.argv).toContain('--image');
          expect(resumed.argv).not.toContain('resume');
          expect(resumed.stdin.split(WORDS)).toHaveLength(2);
          expect(resumed.stdin.match(/= attached image 1/g)).toHaveLength(1);
          return;
        }
        expect(fresh.argv).not.toContain('--image');
        expect(fresh.argv).not.toContain(THREAD);
        const exec = resumed.argv.indexOf('exec');
        if (mode === 'missing') {
          expect(resumed.argv).not.toContain('--image');
          expect(resumed.stdin.split(basename(imagePath))).toHaveLength(2);
          expect(resumed.stdin.split(WORDS)).toHaveLength(2);
        } else {
          expect(resumed.argv.slice(exec, exec + 3)).toEqual(['exec', 'resume', '--image']);
          const copy = expectCallImagePath(resumed.argv[exec + 3], imagePath);
          if (mode === 'headless') expect(existsSync(copy)).toBe(false);
        }
        expect(resumed.argv.slice(-2)).toEqual([THREAD, '-']);
        expect(resumed.stdin).toContain(WORDS);
        expect(resumed.cwd).toBe(fresh.cwd);
        if (isolation === 'none') expect(resumed.cwd).toBe(projectDir);
        else expect(resumed.cwd).toContain(realpathSync(target.isolationTreesDir));
      };

      const request = mode === 'cold' ? [WORDS, '@' + imagePath] : ['Add a greeting helper'];
      await inTui(env, argv('start', ...request), async (tui) => {
        await expect.poll(() => calls().length, WAIT).toBe(1);
        if (
          mode === 'queue' ||
          mode === 'headless' ||
          mode === 'missing' ||
          mode === 'cleared' ||
          mode === 'fresh-turns'
        ) {
          await attach(tui, imagePath);
          await expect
            .poll(() => loadState(ref())?.messageQueue[0]?.images?.[0]?.path, WAIT)
            .toBe(imagePath);
        }
        if (mode === 'cleared') {
          tui.write('/queue clear');
          await expect.poll(tui.screen, WAIT).toContain('› /queue clear');
          tui.write(PTY_SUBMIT_INPUT);
          await expect.poll(tui.screen, WAIT).toContain('Cleared 1 queued message');
          expect(loadState(ref())?.messageQueue).toEqual([]);
        }
        writeFileSync(release, '');
        await expect.poll(tui.screen, WAIT).toContain('Question 1 of 1');
        if (mode !== 'cold' && mode !== 'fresh-turns') {
          expect(loadState(ref())?.plannerSessionId).toBe(THREAD);
        }
        if (mode === 'continue' || mode === 'headless' || mode === 'cold' || mode === 'cleared') {
          await tui.quit();
          expect(loadState(ref())?.pendingPlannerConversation?.answered).toBe(false);
          return;
        }
        if (mode === 'missing') unlinkSync(imagePath);
        writeFileSync(advanceClock, '');
        if (mode === 'answer') {
          tui.write('\x1b');
          await expect.poll(tui.screen, WAIT).toContain('Type your answer');
          await attach(tui, imagePath);
        } else {
          tui.write(PTY_SUBMIT_INPUT);
        }
        if (mode === 'fresh-turns') {
          await expect.poll(tui.screen, WAIT).toContain(FOLLOW_UP);
          writeFileSync(advanceFollowUpClock, '');
          tui.write(PTY_SUBMIT_INPUT);
          await expect.poll(() => calls().length, WAIT).toBe(3);
          for (const { argv, stdin } of calls().slice(1)) {
            const exec = argv.indexOf('exec');
            expect(argv.slice(exec, exec + 2)).toEqual(['exec', '--image']);
            expectCopiedImage(argv[exec + 2], imagePath);
            expect(stdin.split(WORDS)).toHaveLength(2);
            expect(stdin.match(/= attached image 1/g)).toHaveLength(1);
          }
          expect(loadState(ref())?.plannerSessionId).toBeNull();
        } else {
          await assertResumedCall();
        }
        await expect.poll(tui.screen, WAIT).toContain(mode === 'missing' ? MISSING_FACT : FACT);
        await tui.quit();
      });

      const saved = ref();
      if (mode === 'continue') {
        await inTui(env, argv(), async (tui) => {
          await expect.poll(tui.screen, WAIT).toContain('Describe your feature');
          tui.write('/sessions');
          await expect.poll(tui.screen, WAIT).toContain('› /sessions');
          tui.write(PTY_SUBMIT_INPUT);
          await expect.poll(tui.screen, WAIT).toContain('Sessions · 1');
          tui.write('\r');
          await expect.poll(tui.screen, WAIT).toContain('to continue');
          expect(tui.screen()).toContain(QUESTION);
          expect(calls()).toHaveLength(1);
          await attach(tui, imagePath);
          await assertResumedCall();
          await expect.poll(tui.screen, WAIT).toContain(FACT);
          await tui.quit();
        });
      }
      if (mode === 'headless' || mode === 'cold' || mode === 'cleared') {
        const result = await spawnCli({
          args: argv('continue', saved.sessionId, '--json'),
          stateHome: target.stateHome,
          timeoutMs: 45_000,
          reapProjectDir: projectDir,
        });
        if (mode === 'cleared') {
          const [opening, expired, fresh] = calls();
          expect(calls()).toHaveLength(3);
          expect(opening?.argv).not.toContain('--image');
          expect(expired?.argv.slice(-2)).toEqual([THREAD, '-']);
          expect(expired?.argv).toContain('resume');
          expect(expired?.argv).not.toContain('--image');
          expect(fresh?.argv).not.toContain('resume');
          expect(fresh?.argv).not.toContain('--image');
          expect(fresh?.stdin.split(WORDS)).toHaveLength(2);
          expect(fresh?.stdin).not.toMatch(/= attached image \d+/);
        } else {
          await assertResumedCall();
        }
        expect(result.exitCode, result.stderr).toBe(0);
        const records = result.stdout
          .split('\n')
          .filter(Boolean)
          .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
        expect(records).toContainEqual({
          type: 'event',
          data: expect.objectContaining({
            type: 'plan_compiled',
            summary: mode === 'cleared' ? CLEARED_FACT : FACT,
          }),
        });
        if (mode === 'headless') {
          expect(records).toContainEqual({
            type: 'event',
            data: expect.objectContaining({ type: 'queue_drained', count: 1 }),
          });
        }
      }

      const { events } = await readRunEvents(saved);
      expect(
        events.filter(
          (event) => event.type === 'runner_call_session_id' && event.role === 'planner',
        ),
      ).toHaveLength(mode === 'cold' ? 1 : mode === 'fresh-turns' ? 0 : 2);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'plan_compiled',
          summary: mode === 'missing' ? MISSING_FACT : mode === 'cleared' ? CLEARED_FACT : FACT,
        }),
      );
      expect(
        events.filter((event) => event.type === 'user_message' && event.text.includes(WORDS)),
      ).toEqual([
        expect.objectContaining({ attachedInputs: [{ kind: 'image', path: imagePath }] }),
      ]);
      const { rows } = buildConversationRows({
        sections: groupEventsIntoSections(events),
        expandedDiffs: new Set(),
        expandedActivityBatches: new Set(),
        cols: 200,
        viewportHeight: 60,
        streaming: { taskId: null, lines: [], active: false },
      });
      expect(rows.map(rowText).join('\n')).toContain(basename(imagePath));
    } finally {
      try {
        writeFileSync(release, '');
        await reapOrphanRunners(projectDir);
      } finally {
        restorePath?.();
        home.restore();
        cleanupTempDir(tmp);
      }
    }
  },
);
