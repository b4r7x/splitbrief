import {
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { continueRunCommand } from '../../../src/core/recovery/resume-command.js';
import { movedProjectMessage } from '../../../src/core/sessions/moved-project.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import { terminalSequences } from '../../../src/lib/terminal/control.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { eventsStore } from '../../../src/stores/workflow/events/state.js';
import { stripTerminalControls } from '../../../src/utils/display-text/sanitize.js';
import { DEFAULT_REDACTION_MARKER } from '../../../src/utils/redact/secrets.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { flushEffects, type renderFeature } from '#testing/helpers/ink.js';
import { acrossNoticeEdges } from '#testing/helpers/notice-text.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import type { PtyExitEvent, PtyProcess } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import {
  ALPHA_FILE,
  consultFailureHaltFixture,
  plan,
  startToHalt,
} from '../helpers/consult-failure-halt.js';
import { openHaltedRun, settleOpenedRuns } from '../helpers/halted-run-screen.js';
import { ptyScreen } from '../helpers/pty-screen.js';
import {
  GREET_FILE,
  cli,
  continueRun,
  createStopContinueFixture,
  endImplementerHold,
  readState,
  startAndSignal,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const STARTED_IN = 'This run started in';
const WHAT_TO_DO =
  'Move the project back to that folder and start SPLITBRIEF there to continue the run, or end the run.';
const MOVED_BYLINE = 'Move the project back or end the run';
const RUN_CONTINUED = 'Run continued';

let fixture: StopContinueFixture | undefined;
let restorePath: (() => void) | undefined;
let trustHome: ReturnType<typeof useTrustHome> | undefined;
let ui: ReturnType<typeof renderFeature> | undefined;

beforeEach(() => resetAllStores());

afterEach(async () => {
  ui?.unmount();
  ui = undefined;
  await settleOpenedRuns();
  resetAllStores();
  restorePath?.();
  restorePath = undefined;
  vi.unstubAllEnvs();
  if (fixture !== undefined) {
    await endImplementerHold(fixture);
    cleanupTempDir(fixture.tmpDir);
  }
  fixture = undefined;
  trustHome?.restore();
  trustHome = undefined;
});

async function openMovedContinueInPty(
  home: string,
  afterRefusal: (context: {
    child: PtyProcess;
    display: ReturnType<typeof ptyScreen>;
    words: () => string;
    exit: Promise<PtyExitEvent>;
    outcome: () => PtyExitEvent | undefined;
    rawIo: () => string;
    originalDir: string;
    movedDir: string;
  }) => Promise<void>,
  { projectName = 'project', cols = 120 } = {},
): Promise<void> {
  fixture = createStopContinueFixture(undefined, { projectName, isolation: 'none' });
  const target = fixture;
  const parked = await startAndSignal(target, 'SIGINT', target.projectDir);
  expect(parked.exitCode).toBe(130);
  await endImplementerHold(target);
  const originalDir = realpathSync(target.projectDir);
  const movedDir = join(target.tmpDir, 'moved-project');
  renameSync(target.projectDir, movedDir);
  const env: Readonly<Record<string, string>> = {
    ...safeChildEnvironment(home),
    XDG_STATE_HOME: target.stateHome,
  };
  await trustDeclaredRunners({
    projectDir: movedDir,
    config: loadConfig(movedDir).config,
    pathEnv: env.PATH ?? '',
  });
  const viewport = { cols, rows: 40 };

  // The built CLI starts in the moved folder, as a user who moved the project starts it there.
  await runWithPtyChild(
    {
      requirement: 'required',
      argv: [join(REPO_ROOT, 'dist/cli.js'), 'continue', '--allow-repo-runners'],
      spawnOptions: { name: 'xterm-256color', ...viewport, cwd: movedDir, env },
    },
    async (child) => {
      const exit = Promise.withResolvers<PtyExitEvent>();
      let outcome: PtyExitEvent | undefined;
      let rawIo = '';
      const display = ptyScreen(child, viewport);
      const words = () => display.screen().replace(/[\s│]+/g, ' ');
      const dataListener = child.onData((chunk) => {
        rawIo += chunk;
      });
      const exitListener = child.onExit((event) => {
        outcome = event;
        exit.resolve(event);
      });
      try {
        await display.until(() => expect(words()).toContain(MOVED_BYLINE), {
          timeout: 120_000,
        });
        expect(words().split(STARTED_IN)).toHaveLength(2);
        expect(words()).toContain(WHAT_TO_DO);

        await afterRefusal({
          child,
          display,
          words,
          exit: exit.promise,
          outcome: () => outcome,
          rawIo: () => rawIo,
          originalDir,
          movedDir,
        });
      } finally {
        if (outcome === undefined) await terminatePtyProcessGroup(child, exit.promise);
        await reapOrphanRunners(movedDir);
        dataListener.dispose();
        exitListener.dispose();
        display.dispose();
      }
    },
  );
}

function logicalScreenText(display: ReturnType<typeof ptyScreen>): string {
  const buffer = display.terminal.buffer.active;
  const lines: string[] = [];
  for (let row = 0; row < display.terminal.rows; row++) {
    const line = buffer.getLine(buffer.viewportY + row);
    const text = line?.translateToString(true) ?? '';
    if (line?.isWrapped && lines.length > 0) {
      lines[lines.length - 1] += text;
    } else {
      lines.push(text);
    }
  }
  return lines.join('\n');
}

async function runCliInPty(
  input: Readonly<{
    argv: readonly string[];
    cwd: string;
    env: Readonly<Record<string, string>>;
    cols?: number;
    rows?: number;
  }>,
  drive: (context: {
    child: PtyProcess;
    display: ReturnType<typeof ptyScreen>;
    words: () => string;
    exit: Promise<PtyExitEvent>;
    outcome: () => PtyExitEvent | undefined;
    rawIo: () => string;
    quitAndReadTeardown: () => Promise<{ afterTeardown: string; restoredScreen: string }>;
  }) => Promise<void>,
): Promise<void> {
  const viewport = { cols: input.cols ?? 120, rows: input.rows ?? 40 };
  await runWithPtyChild(
    {
      requirement: 'required',
      argv: [join(REPO_ROOT, 'dist/cli.js'), ...input.argv],
      spawnOptions: { name: 'xterm-256color', ...viewport, cwd: input.cwd, env: input.env },
    },
    async (child) => {
      const exit = Promise.withResolvers<PtyExitEvent>();
      let outcome: PtyExitEvent | undefined;
      let rawIo = '';
      const display = ptyScreen(child, viewport);
      const words = () =>
        display
          .screen()
          .replace(/[\s│]+/g, ' ')
          .replace(/\/\s+/g, '/');
      const dataListener = child.onData((chunk) => {
        rawIo += chunk;
      });
      const exitListener = child.onExit((event) => {
        outcome = event;
        exit.resolve(event);
      });
      const quitAndReadTeardown = async () => {
        child.write('\x11');
        await vi.waitFor(() => expect(outcome, rawIo).toBeDefined(), { timeout: 15_000 });
        expect(await exit.promise).toMatchObject({ exitCode: 0 });
        await new Promise<void>((resolveWrite) => display.terminal.write('', resolveWrite));
        const exitAltIndex = rawIo.lastIndexOf(terminalSequences.exitAltBuffer);
        expect(exitAltIndex).toBeGreaterThan(rawIo.lastIndexOf(terminalSequences.enterAltBuffer));
        return {
          afterTeardown: stripTerminalControls(rawIo.slice(exitAltIndex)).replace(/\s+/g, ' '),
          restoredScreen: logicalScreenText(display),
        };
      };
      try {
        await drive({
          child,
          display,
          words,
          exit: exit.promise,
          outcome: () => outcome,
          rawIo: () => rawIo,
          quitAndReadTeardown,
        });
      } finally {
        if (outcome === undefined) await terminatePtyProcessGroup(child, exit.promise);
        await reapOrphanRunners(input.cwd);
        dataListener.dispose();
        exitListener.dispose();
        display.dispose();
      }
    },
  );
}

describe('e2e: the run screen of a run whose project folder moved', () => {
  it.each(['shop', 'acme-internal-billing-and-invoicing-service-v2-monorepo-workspace'])(
    'offers only End run and shows one refusal when Skip finds that %s moved',
    async (folder) => {
      ({ fixture, restorePath } = consultFailureHaltFixture(plan));
      const started = { ...fixture, projectDir: join(fixture.tmpDir, folder) };
      renameSync(fixture.projectDir, started.projectDir);
      await startToHalt(started);
      const moved = { ...fixture, projectDir: join(fixture.tmpDir, 'moved-project') };
      renameSync(started.projectDir, moved.projectDir);

      const opened = await openHaltedRun(moved, { heading: 'Seat down' });
      ui = opened.screen;
      const screen = opened.screen;
      terminalSizeStore.__testReset({ cols: 80, rows: 24, isSmall: true });
      await flushEffects();
      expect(stripAnsiStyles(screen.lastFrame())).toContain('Skip brief');

      screen.stdin.write('s');

      await vi.waitFor(
        () => {
          const refusals = eventsStore
            .get()
            .events.filter((event) => event.type === 'recovery_action_failed');
          expect(refusals).toMatchObject([{ message: expect.stringContaining(`/${folder}.`) }]);
        },
        { timeout: 30_000 },
      );
      for (const [cols, rows] of [
        [80, 24],
        [60, 18],
        [120, 40],
      ] as const) {
        terminalSizeStore.__testReset({ cols, rows, isSmall: cols < 120 });
        await flushEffects();
        const frame = stripAnsiStyles(screen.lastFrame());
        const words = acrossNoticeEdges(frame);
        expect.soft(frame.split('\n').length, frame).toBeLessThanOrEqual(rows);
        expect.soft(words.split(STARTED_IN), frame).toHaveLength(2);
        expect.soft(words, frame).toContain(WHAT_TO_DO);
        expect.soft(words, frame).toContain(MOVED_BYLINE);
        expect.soft(frame).toContain('End run');
        for (const action of ['Try again', 'Skip brief', 'type a correction']) {
          expect.soft(frame).not.toContain(action);
        }
      }
    },
  );

  it('shows where to continue and returns home on Enter when a run starts in the moved folder', async () => {
    trustHome = useTrustHome('moved-project-screen');
    await openMovedContinueInPty(trustHome.home, async ({ child, display, words }) => {
      child.write('\r');
      await display.until(() => expect(words()).toContain('Describe your feature'), {
        timeout: 30_000,
      });
    });
  });

  it('prints the move-back instruction and exits 0 when quitting directly from the refusal screen', async () => {
    trustHome = useTrustHome('moved-project-screen');
    await openMovedContinueInPty(
      trustHome.home,
      async ({ child, display, exit, outcome, rawIo, originalDir, movedDir }) => {
        child.write('\x03');
        await display.until(
          () => expect(display.screen()).toContain('Press ctrl+c again to quit'),
          { timeout: 5_000 },
        );
        child.write('\x03');
        await vi.waitFor(() => expect(outcome(), rawIo()).toBeDefined(), { timeout: 10_000 });
        expect(await exit).toMatchObject({ exitCode: 0 });
        await new Promise<void>((resolveWrite) => display.terminal.write('', resolveWrite));

        const io = rawIo();
        const exitAltIndex = io.lastIndexOf(terminalSequences.exitAltBuffer);
        expect(exitAltIndex).toBeGreaterThan(io.lastIndexOf(terminalSequences.enterAltBuffer));
        const afterTeardown = stripTerminalControls(io.slice(exitAltIndex)).replace(/\s+/g, ' ');
        const restoredScreen = logicalScreenText(display);
        const expected = String(movedProjectMessage(originalDir));

        expect(afterTeardown).toContain(expected);
        expect(afterTeardown).not.toContain('Continue this run with:');
        expect(afterTeardown).not.toContain(movedDir);
        expect(restoredScreen).toContain(expected);
        expect(restoredScreen).not.toContain('Continue this run with:');
        expect(restoredScreen).not.toContain(movedDir);
      },
    );
  });

  it('paints the continuation of a folder with a detached selector at 42 columns and prints its complete name on quit', async () => {
    const projectName =
      'Annual-financial-reports-and-forecasts \u{E0100} Quarterly-financial-statements-and-forecast';
    trustHome = useTrustHome('moved-project-screen');
    await openMovedContinueInPty(
      trustHome.home,
      async ({ child, display, exit, rawIo, originalDir }) => {
        const screen = display.screen();
        child.write('\x11');
        expect(await exit).toMatchObject({ exitCode: 0 });
        const io = rawIo();
        const teardown = io.lastIndexOf(terminalSequences.exitAltBuffer);
        expect(teardown).toBeGreaterThan(io.lastIndexOf(terminalSequences.enterAltBuffer));
        expect(stripTerminalControls(io.slice(teardown))).toContain(
          String(movedProjectMessage(originalDir)),
        );
        expect(screen).toMatch(
          /│ Annual-financial-reports-and-forecasts *\n\s*│ Quarterly-financial-statements-and-fo/u,
        );
        expect(screen).not.toContain('\uFFFD');
      },
      { projectName, cols: 42 },
    );
  });

  it.each(['sk-learn-classification-examples', 'Bearer Foundation', 'Reports', 'Reports · Europe'])(
    'prints the exact original path on refusal and quit for %s, and restores normal continuation after reopening from Sessions',
    async (folder) => {
      trustHome = useTrustHome('moved-project-screen');
      fixture = createStopContinueFixture(undefined, { projectName: folder, isolation: 'none' });
      const target = fixture;
      const parked = await startAndSignal(target, 'SIGINT', target.projectDir);
      expect(parked.exitCode).toBe(130);
      await endImplementerHold(target);

      const originalDir = realpathSync(target.projectDir);
      const movedDir = join(target.tmpDir, 'moved-project');
      const expectedRefusal = String(movedProjectMessage(originalDir));
      const expectedContinue = `Continue this run with: ${String(
        continueRunCommand({ projectDir: originalDir, sessionId: parked.sessionId }),
      )}`;
      const env: Readonly<Record<string, string>> = {
        ...safeChildEnvironment(trustHome.home),
        XDG_STATE_HOME: target.stateHome,
      };

      renameSync(target.projectDir, movedDir);
      if (folder === 'Reports') symlinkSync(movedDir, originalDir);
      await trustDeclaredRunners({
        projectDir: movedDir,
        config: loadConfig(movedDir).config,
        pathEnv: env.PATH ?? '',
      });

      await runCliInPty(
        {
          argv: ['continue', '--allow-repo-runners'],
          cwd: movedDir,
          env,
          cols: folder === 'Reports · Europe' ? originalDir.indexOf(' · Europe') + 4 : 120,
        },
        async ({ display, words, quitAndReadTeardown }) => {
          await display.until(
            () => expect(words()).toMatch(/Move the project back or end the run|to retry the step/),
            {
              timeout: 120_000,
            },
          );
          expect(words()).toContain(expectedRefusal);
          expect.soft(words(), display.screen()).not.toContain(RUN_CONTINUED);
          expect(words()).toContain(MOVED_BYLINE);
          expect(display.screen()).toContain('/ for a command');
          expect(words()).not.toContain('to retry the step');
          if (folder === 'Reports · Europe') {
            expect(display.screen()).toMatch(/Reports *\n\s*│ · Europe\./u);
          }
          expect(words()).toContain(originalDir);
          expect(words()).toContain(WHAT_TO_DO);
          expect(words()).not.toContain(DEFAULT_REDACTION_MARKER);

          const { afterTeardown, restoredScreen } = await quitAndReadTeardown();
          expect(afterTeardown).toContain(expectedRefusal);
          expect(afterTeardown).not.toContain(DEFAULT_REDACTION_MARKER);
          expect(afterTeardown).not.toContain('Continue this run with:');
          expect(afterTeardown).not.toContain(movedDir);
          expect(restoredScreen).toContain(expectedRefusal);
          expect(restoredScreen).not.toContain(DEFAULT_REDACTION_MARKER);
          expect(restoredScreen).not.toContain('Continue this run with:');
          expect(restoredScreen).not.toContain(movedDir);
        },
      );

      if (folder === 'Reports') unlinkSync(originalDir);
      renameSync(movedDir, originalDir);
      await trustDeclaredRunners({
        projectDir: originalDir,
        config: loadConfig(originalDir).config,
        pathEnv: env.PATH ?? '',
      });

      await runCliInPty(
        { argv: ['--allow-repo-runners'], cwd: originalDir, env },
        async ({ child, display, words, quitAndReadTeardown }) => {
          await display.until(() => expect(words()).toContain('Describe your feature'), {
            timeout: 60_000,
          });
          child.write('/sessions');
          await display.until(() => expect(words()).toContain('Browse past sessions'), {
            timeout: 15_000,
          });
          child.write('\r');
          await display.until(() => expect(words()).toContain('Sessions · 1'), {
            timeout: 15_000,
          });
          child.write('\r');
          await display.until(() => expect(words()).toContain('to retry the step'), {
            timeout: 30_000,
          });
          expect(words()).not.toContain(MOVED_BYLINE);
          expect(words()).toContain(originalDir);
          expect(words()).toContain(expectedRefusal);
          expect.soft(words(), display.screen()).not.toContain(RUN_CONTINUED);
          expect(words()).not.toContain(DEFAULT_REDACTION_MARKER);

          const { afterTeardown, restoredScreen } = await quitAndReadTeardown();
          expect(afterTeardown).toContain(expectedContinue);
          expect(afterTeardown).not.toContain(WHAT_TO_DO);
          expect(afterTeardown).not.toContain(DEFAULT_REDACTION_MARKER);
          expect(restoredScreen).toContain(expectedContinue);
          expect(restoredScreen).not.toContain(WHAT_TO_DO);
          expect(restoredScreen).not.toContain(DEFAULT_REDACTION_MARKER);
        },
      );

      const resumed = await continueRun({ ...target, projectDir: originalDir, builtCli: true });
      expect(resumed.exitCode, `${resumed.stdout}\n${resumed.stderr}`).toBe(0);
      expect(existsSync(join(originalDir, GREET_FILE))).toBe(true);
    },
  );

  it('prints the move-back instruction and preserves pending recovery and files when quitting directly after Skip brief refuses a moved project', async () => {
    trustHome = useTrustHome('moved-project-screen');
    ({ fixture, restorePath } = consultFailureHaltFixture(plan, { isolation: 'none' }));
    const target = fixture;
    const sessionId = await startToHalt(target);
    const originalDir = realpathSync(target.projectDir);
    const movedDir = join(target.tmpDir, 'moved-project');
    const expectedRefusal = String(movedProjectMessage(originalDir));

    renameSync(target.projectDir, movedDir);
    symlinkSync(movedDir, originalDir);
    const alphaBefore = readFileSync(join(movedDir, ALPHA_FILE), 'utf8');
    const stateBefore = readState({ ...target, projectDir: movedDir }, sessionId);
    expect(stateBefore.pendingRecovery).toBeDefined();
    expect(stateBefore.lastFailure).toBeUndefined();

    const env: Readonly<Record<string, string>> = {
      ...safeChildEnvironment(trustHome.home),
      XDG_STATE_HOME: target.stateHome,
    };
    await trustDeclaredRunners({
      projectDir: movedDir,
      config: loadConfig(movedDir).config,
      pathEnv: env.PATH ?? '',
    });

    await runCliInPty(
      { argv: ['continue', '--allow-repo-runners'], cwd: movedDir, env },
      async ({ child, display, words, quitAndReadTeardown }) => {
        await display.until(() => expect(words()).toContain('Skip brief'), {
          timeout: 120_000,
        });
        child.write('s');
        await display.until(
          () => {
            const text = words();
            expect(text).toContain(MOVED_BYLINE);
            expect(text).toContain(originalDir);
            expect(text).toContain('End run');
            expect(text).not.toContain('Try again');
            expect(text).not.toContain('Skip brief');
          },
          { timeout: 30_000 },
        );

        const { afterTeardown, restoredScreen } = await quitAndReadTeardown();
        expect(afterTeardown).toContain(expectedRefusal);
        expect(afterTeardown).not.toContain('Continue this run with:');
        expect(afterTeardown).not.toContain(movedDir);
        expect(restoredScreen).toContain(expectedRefusal);
        expect(restoredScreen).not.toContain('Continue this run with:');
        expect(restoredScreen).not.toContain(movedDir);
      },
    );

    const stateAfter = readState({ ...target, projectDir: movedDir }, sessionId);
    expect(stateAfter.pendingRecovery).toEqual(stateBefore.pendingRecovery);
    expect(stateAfter.tasks).toEqual(stateBefore.tasks);
    expect(stateAfter.closed).toBeUndefined();
    expect(readFileSync(join(movedDir, ALPHA_FILE), 'utf8')).toBe(alphaBefore);
    const { events } = await readRunEvents({ projectDir: movedDir, sessionId });
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'task_skipped' }));
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: 'recovery_resolved', outcome: 'skipped-current-task' }),
    );
  });

  it('refuses headless Skip while the old name is a symlink and accepts it after restoration', async () => {
    ({ fixture, restorePath } = consultFailureHaltFixture(plan, { isolation: 'none' }));
    const target = fixture;
    const sessionId = await startToHalt(target);
    const originalDir = realpathSync(target.projectDir);
    const moved: StopContinueFixture = {
      ...target,
      projectDir: join(target.tmpDir, 'moved-project'),
      builtCli: true,
    };
    const args = ['continue', sessionId, '--action', 'skip'];
    const before = readState(target, sessionId);
    const bytes = readFileSync(join(originalDir, ALPHA_FILE));
    renameSync(originalDir, moved.projectDir);
    symlinkSync(moved.projectDir, originalDir);

    const refused = await cli(moved, args);
    expect(refused.exitCode, refused.stdout + refused.stderr).toBe(1);
    expect(refused.stderr).toContain(String(movedProjectMessage(originalDir)));
    const after = readState(moved, sessionId);
    expect(after.pendingRecovery).toEqual(before.pendingRecovery);
    expect(after.tasks).toEqual(before.tasks);
    expect(after.closed).toBeUndefined();
    expect(readFileSync(join(moved.projectDir, ALPHA_FILE))).toEqual(bytes);
    const { events } = await readRunEvents({ projectDir: moved.projectDir, sessionId });
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'task_skipped' }));
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: 'recovery_resolved', outcome: 'skipped-current-task' }),
    );

    unlinkSync(originalDir);
    renameSync(moved.projectDir, originalDir);
    const skipped = await cli({ ...target, builtCli: true }, args);
    expect(skipped.exitCode, skipped.stderr).toBe(0);
    expect(readState(target, sessionId)).toMatchObject({
      closed: { as: 'ended' },
      tasks: [{ status: 'skipped' }],
    });
    expect(existsSync(join(originalDir, ALPHA_FILE))).toBe(false);
  });
});
