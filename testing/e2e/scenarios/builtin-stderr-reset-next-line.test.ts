import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { afterEach, expect, it, vi } from 'vitest';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome as createTrustHome } from '#testing/helpers/trust-home.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import type { SessionRef } from '../../../src/core/types/session-ref.js';
import { HeadlessJsonRecordSchema } from '../../../src/engine/events/public-json.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import { moveCursorTo } from '../helpers/move-cursor.js';
import {
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  readState,
} from '../helpers/stop-continue-fixture.js';
import { wholeFrames } from '../helpers/whole-frames.js';

const PRIMARY = 'gpt-5-codex';
const FALLBACK = 'gpt-6.1-sol';
const TOOL = 'OpenAI Codex CLI';
const VIEWPORT = { cols: 120, rows: 40 };
const OBSERVE = { timeout: 30_000 };
const CLI_TIMEOUT = 60_000;

afterEach(() => vi.unstubAllEnvs());

async function prepareFixture(
  isolation: 'none' | 'worktree',
  { withFallback = false, relativeReset = false } = {},
) {
  const target = createStopContinueFixture(() => '', { isolation });
  const home = createTrustHome('e2e-split-line-reset');
  const cleanup = () => {
    home.restore();
    cleanupTempDir(target.tmpDir);
  };
  try {
    const bin = join(target.tmpDir, 'bin');
    const codexHome = join(home.home, '.codex');
    mkdirSync(bin);
    mkdirSync(codexHome);
    writeFileSync(join(codexHome, 'auth.json'), '{"fixture":true}\n');
    const reset = new Date((Math.floor(Date.now() / 60_000) + 2 * 24 * 60) * 60_000);
    const resetAt = reset.toISOString();
    const clock = new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(reset);
    const resetWords = `resets ${clock}, ${resetAt.slice(11, 16)}`;
    const diagnostic = relativeReset
      ? 'Usage limit reached. Please try again in a few minutes.\nTry again in 2 hours.'
      : [
          'HTTP 429 on first attempt',
          'Retry-After: 5',
          ...Array.from({ length: 60 }, () => 'progress'),
          'Usage limit reached',
          `Retry-After: ${reset.toUTCString()}`,
        ].join('\n');
    const calls = join(target.tmpDir, 'build-models');
    writeFileSync(calls, '');
    writeFakeNodeCli(
      bin,
      'codex',
      `
const { appendFileSync, mkdirSync, readFileSync, writeFileSync, writeSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('codex ${CLI_TOOL_CATALOG.codex.compatibility.testedVersion}');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  console.log('Logged in using ChatGPT');
  process.exit(0);
}
if (!args.includes('exec')) throw new Error('Unexpected Codex invocation: ' + args.join(' '));
readFileSync(0, 'utf8');
const model = args[args.indexOf('--model') + 1];
appendFileSync(${JSON.stringify(calls)}, model + '\\n');
if (model === ${JSON.stringify(PRIMARY)}) {
  writeSync(2, ${JSON.stringify(diagnostic)});
  process.exit(1);
}
if (model !== ${JSON.stringify(FALLBACK)}) throw new Error('Unexpected model: ' + model);
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Implemented the greeting helper.' } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 40 } }));
`,
    );
    const config = loadConfig(target.projectDir).config;
    if (config.planner.kind !== 'shell') throw new Error('Expected the fixture shell planner');
    const plannerScript = join(target.tmpDir, 'planner.mjs');
    copyFileSync(join(target.projectDir, 'tools/planner.mjs'), plannerScript);
    writeConfig(target.projectDir, {
      ...config,
      planner: { ...config.planner, args: [plannerScript] },
      implementer: {
        kind: 'cli',
        tool: 'codex',
        model: PRIMARY,
        contextLength: 200_000,
        ...(withFallback && { fallback: { tool: 'codex', model: FALLBACK } }),
      },
    });
    const offline = join(target.tmpDir, 'offline.mjs');
    writeFileSync(
      offline,
      "globalThis.fetch = async () => { throw new Error('Network disabled in replay'); };\n",
    );
    const childEnv = safeChildEnvironment(home.home, [bin]);
    const env = { ...childEnv, XDG_STATE_HOME: target.stateHome };
    vi.stubEnv('PATH', childEnv.PATH);
    vi.stubEnv('TZ', 'UTC');
    vi.stubEnv('XDG_STATE_HOME', target.stateHome);
    await trustDeclaredRunners({
      projectDir: target.projectDir,
      config: loadConfig(target.projectDir).config,
      pathEnv: process.env.PATH ?? '',
    });
    return {
      target,
      env,
      resetAt,
      resetWords,
      argv: ['--import', 'tsx', '--import', offline, 'src/cli.ts'],
      models: () => readFileSync(calls, 'utf8').trim().split('\n'),
      cleanup,
    };
  } catch (cause) {
    cleanup();
    throw cause;
  }
}

type Fixture = Awaited<ReturnType<typeof prepareFixture>>;

async function waitStarts(ref: SessionRef) {
  const { events } = await readRunEvents(ref);
  return events.filter((event) => event.type === 'seat_wait_started');
}

function jsonEvents(stdout: string) {
  return stdout
    .trim()
    .split('\n')
    .flatMap((line) => {
      const record = HeadlessJsonRecordSchema.parse(JSON.parse(line));
      return record.type === 'event' ? [record.data] : [];
    });
}

async function headlessUntilWaitOrExit(
  fixture: Fixture,
  args: readonly string[],
  previousStarts: number,
) {
  let pid: number | undefined;
  let exited = false;
  const abort = new AbortController();
  const run = spawnCli({
    args: [...fixture.argv, ...args, '--project', fixture.target.projectDir],
    stateHome: fixture.target.stateHome,
    reapProjectDir: fixture.target.projectDir,
    timeoutMs: CLI_TIMEOUT,
    signal: abort.signal,
    onSpawn: (spawned) => {
      pid = spawned;
    },
  }).then((result) => {
    exited = true;
    return result;
  });
  try {
    await vi.waitFor(async () => {
      if (exited) return;
      const { projectDir } = fixture.target;
      const sessionId = readActive(projectDir);
      expect(sessionId).not.toBeNull();
      if (sessionId === null) return;
      const waits = await waitStarts({ projectDir, sessionId });
      expect(waits).toHaveLength(previousStarts + 1);
      expect(readState(fixture.target, sessionId).seatWait).toMatchObject({
        resetAt: waits.at(-1)?.resetAt,
      });
      if (exited) return;
      if (pid === undefined) throw new Error('The CLI did not report a PID');
      process.kill(-pid, 'SIGINT');
    }, OBSERVE);
    return await run;
  } finally {
    if (!exited) abort.abort();
    await run;
  }
}

async function reopenAndContinue(fixture: Fixture, ref: SessionRef) {
  await runWithPtyChild(
    {
      requirement: 'required',
      argv: [...fixture.argv, '--project', fixture.target.projectDir],
      spawnOptions: {
        name: 'xterm-256color',
        ...VIEWPORT,
        cwd: resolve(import.meta.dirname, '../../..'),
        env: fixture.env,
      },
    },
    async (child) => {
      const terminal = new XtermHeadless.Terminal({
        ...VIEWPORT,
        allowProposedApi: true,
        convertEol: true,
        scrollback: 0,
        logLevel: 'off',
      });
      const screen = () =>
        Array.from(
          { length: VIEWPORT.rows },
          (_, row) => terminal.buffer.active.getLine(row)?.translateToString(true) ?? '',
        ).join('\n');
      const frames = wholeFrames((data) => terminal.write(data));
      const data = child.onData(frames.feed);
      const exited = Promise.withResolvers<PtyExitEvent>();
      const exit = child.onExit((event) => {
        frames.flush();
        exited.resolve(event);
      });
      const shows = (text: string) => expect.poll(screen, OBSERVE).toContain(text);
      const byline = `Waiting for ${TOOL} · ${fixture.resetWords}`;
      const showsByline = (expected = byline) =>
        expect.poll(() => screen().trimEnd().split('\n').at(-1), OBSERVE).toContain(expected);
      try {
        await shows('Describe your feature');
        child.write('/sessions');
        await shows('/sessions');
        child.write(PTY_SUBMIT_INPUT);
        await shows('Sessions · 1');
        child.write(PTY_SUBMIT_INPUT);
        await showsByline();
        expect(await waitStarts(ref)).toHaveLength(1);

        child.write('/resume');
        await shows('› /resume');
        child.write(PTY_SUBMIT_INPUT);
        await expect
          .poll(() => waitStarts(ref), OBSERVE)
          .toMatchObject([{ resetAt: fixture.resetAt }, { resetAt: fixture.resetAt }]);
        await showsByline(`○ ${byline}`);
        child.write('\x1b');
        await shows('Stop options');
        await moveCursorTo(screen, (keys) => child.write(keys), '\x1b[B', /▌ Stop now/);
        child.write('\r');
        await expect
          .poll(
            async () =>
              (await readRunEvents(ref)).events.filter((event) => event.type === 'seat_wait_ended'),
            OBSERVE,
          )
          .toMatchObject([{ kept: true }, { kept: true }]);
        await shows('Session options');
      } catch (cause) {
        throw new Error(`Seat wait replay stopped at this screen:\n${screen().trimEnd()}`, {
          cause,
        });
      } finally {
        await terminatePtyProcessGroup(child, exited.promise);
        await reapOrphanRunners(ref.projectDir);
        data.dispose();
        exit.dispose();
        terminal.dispose();
      }
    },
  );
}

it('persists the final split-line reset after an older retry and continues the same wait', async () => {
  const fixture = await prepareFixture('none');
  try {
    const started = await headlessUntilWaitOrExit(fixture, ['start', 'smoke', '--plain'], 0);
    expect(started.stdout, started.stderr).toContain(`waiting: ${TOOL} · ${fixture.resetWords}`);
    expect(started.exitCode).toBe(130);
    const { target, resetAt } = fixture;
    const sessionId = readActive(target.projectDir);
    if (sessionId === null) throw new Error('The stopped run left no active session');
    const ref = { projectDir: target.projectDir, sessionId };
    const parked = readState(target, sessionId);
    expect(parked.workspace?.kind).toBe('checkout');
    expect(parked.seatWait).toMatchObject({ seat: 'build', resetAt });
    expect(await waitStarts(ref)).toMatchObject([{ resetAt }]);

    await reopenAndContinue(fixture, ref);
    expect(readState(target, sessionId).seatWait).toEqual(parked.seatWait);

    const resumed = await headlessUntilWaitOrExit(fixture, ['continue', sessionId, '--json'], 2);
    expect(resumed.exitCode, resumed.stderr).toBe(130);
    expect(
      jsonEvents(resumed.stdout).filter((event) => event.type === 'seat_wait_started'),
    ).toMatchObject([{ seat: 'build', resetAt }]);
    expect(await waitStarts(ref)).toMatchObject([{ resetAt }, { resetAt }, { resetAt }]);
    expect(readState(target, sessionId).seatWait).toEqual(parked.seatWait);
    expect(fixture.models()).toEqual([PRIMARY]);
  } finally {
    fixture.cleanup();
  }
});

it('waits for the numeric reset after vague advice when there is no fallback', async () => {
  const fixture = await prepareFixture('none', { relativeReset: true });
  try {
    const before = Date.now();
    const run = await headlessUntilWaitOrExit(fixture, ['start', 'smoke', '--json'], 0);
    const waits = jsonEvents(run.stdout).filter((event) => event.type === 'seat_wait_started');
    expect(waits).toMatchObject([{ seat: 'build', resetAt: expect.any(String) }]);
    const delayMs = 2 * 60 * 60_000;
    const deadline = Date.parse(waits[0]?.resetAt ?? '');
    expect(deadline).toBeGreaterThanOrEqual(before + delayMs);
    expect(deadline).toBeLessThanOrEqual(Date.now() + delayMs);
    expect(run.exitCode, run.stderr).toBe(130);
    expect(fixture.models()).toEqual([PRIMARY]);
  } finally {
    fixture.cleanup();
  }
});

it('moves immediately to the eligible fallback on a split-line limit', async () => {
  const fixture = await prepareFixture('worktree', { withFallback: true, relativeReset: true });
  try {
    const run = await headlessUntilWaitOrExit(fixture, ['start', 'smoke', '--json'], 0);
    const events = jsonEvents(run.stdout);
    expect(events.filter((event) => event.type === 'seat_wait_started')).toEqual([]);
    expect(run.exitCode, run.stderr).toBe(0);
    expect(events.filter((event) => event.type === 'seat_switched')).toMatchObject([
      { seat: 'build', cause: 'runner-usage-limit', auto: true },
    ]);
    expect(fixture.models()).toEqual([PRIMARY, FALLBACK]);
    const sessionId = readActive(fixture.target.projectDir);
    if (sessionId === null) throw new Error('The worktree run left no active session');
    const state = readState(fixture.target, sessionId);
    expect(state.workspace?.kind).toBe('worktree');
    expect(state.seatWait).toBeUndefined();
  } finally {
    fixture.cleanup();
  }
});
