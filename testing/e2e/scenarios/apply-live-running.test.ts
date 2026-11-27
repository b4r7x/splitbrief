import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import XtermHeadless from '@xterm/headless';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { createInitialState } from '../../../src/core/state/machine.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../src/lib/terminal/typeahead-grace.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { seedApplyingRun } from '../helpers/applying-run.js';
import {
  createStopContinueFixture,
  readState,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

let fixture: StopContinueFixture | undefined;
let home: ReturnType<typeof useTrustHome> | undefined;

afterEach(() => {
  home?.restore();
  home = undefined;
  if (fixture !== undefined) cleanupTempDir(fixture.tmpDir);
  fixture = undefined;
});

/**
 * While the hold file exists, the call that moves b.txt's temporary into place waits. The
 * preload writes the blocked file first, which is what the test waits on.
 */
function writeBlockingPreload(target: StopContinueFixture, holdPath: string, blockedPath: string) {
  const preload = join(target.tmpDir, 'apply-hold.mjs');
  writeFileSync(
    preload,
    `import fs from 'node:fs/promises';
import { existsSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
globalThis.fetch = async () => { throw new Error('Network disabled in Apply E2E'); };
for (const call of ['link', 'rename']) {
  const original = fs[call];
  fs[call] = async (...args) => {
    const path = String(args[0]);
    if (dirname(path) === ${JSON.stringify(realpathSync(target.projectDir))} &&
        basename(path).startsWith('.b.txt.tmp.')) {
      writeFileSync(${JSON.stringify(blockedPath)}, String(process.pid));
      while (existsSync(${JSON.stringify(holdPath)})) await delay(50);
    }
    return original(...args);
  };
}
syncBuiltinESMExports();
`,
  );
  return preload;
}

interface HeldCli {
  screen: () => string;
  write: (keys: string) => void;
  waitForText: (text: string) => Promise<void>;
}

/**
 * Continues the run cut off inside Apply, takes Re-run Apply, and hands the screen on once the
 * Re-run Apply is held writing b.txt. The hold is released when `drive` returns or throws.
 */
async function rerunApplyWhileHeld<T>(
  target: StopContinueFixture,
  ref: { sessionId: string },
  homeDir: string,
  drive: (cli: HeldCli, release: () => void) => Promise<T>,
): Promise<T> {
  const env: Readonly<Record<string, string>> = {
    ...safeChildEnvironment(homeDir),
    XDG_STATE_HOME: target.stateHome,
  };
  await trustDeclaredRunners({
    projectDir: target.projectDir,
    config: loadConfig(target.projectDir).config,
    pathEnv: env.PATH ?? '',
  });
  const holdPath = join(target.tmpDir, 'hold-apply');
  const blockedPath = join(target.tmpDir, 'apply-blocked');
  writeFileSync(holdPath, '');
  const preload = writeBlockingPreload(target, holdPath, blockedPath);
  const viewport = { cols: 120, rows: 40 };
  const result = await runWithPtyChild(
    {
      requirement: 'required',
      argv: [
        '--import',
        preload,
        'dist/cli.js',
        'continue',
        ref.sessionId,
        '--allow-repo-runners',
        '--project',
        target.projectDir,
      ],
      spawnOptions: {
        name: 'xterm-256color',
        ...viewport,
        cwd: resolve(import.meta.dirname, '../../..'),
        env,
      },
    },
    async (child) => {
      const terminal = new XtermHeadless.Terminal({
        ...viewport,
        allowProposedApi: true,
        logLevel: 'off',
      });
      const exited = Promise.withResolvers<PtyExitEvent>();
      const screen = () =>
        Array.from(
          { length: viewport.rows },
          (_, row) =>
            terminal.buffer.active
              .getLine(terminal.buffer.active.viewportY + row)
              ?.translateToString(true) ?? '',
        ).join('\n');
      const data = child.onData((chunk) => terminal.write(chunk));
      const exit = child.onExit((event) => exited.resolve(event));
      const waitForText = async (text: string) => {
        await vi.waitFor(() => expect(screen()).toContain(text), { timeout: 30_000 });
      };
      try {
        await waitForText('Needs you · Apply stopped part way');
        await delay(PROMPT_TYPEAHEAD_GRACE_MS);
        child.write('\r');
        await vi.waitFor(() => expect(existsSync(blockedPath), screen()).toBe(true), {
          timeout: 30_000,
        });
        await waitForText('Applying to your checkout');
        return {
          value: await drive({ screen, write: (keys) => child.write(keys), waitForText }, () =>
            rmSync(holdPath),
          ),
        };
      } finally {
        rmSync(holdPath, { force: true });
        await terminatePtyProcessGroup(child, exited.promise);
        data.dispose();
        exit.dispose();
        terminal.dispose();
      }
    },
  );
  if (!('value' in result)) throw new Error(result.reason);
  return result.value;
}

// A run cut off inside Apply is continued and Re-run Apply runs live, in the process that drives
// the run. While it writes, the byline says so with its clock, and Escape waits for it rather than
// offering a stop.
it('says Apply is writing while a live Re-run Apply writes, and Esc goes home only once it finishes', async () => {
  const target = createStopContinueFixture(() => '', { isolation: 'staged-copy' });
  fixture = target;
  const { ref } = await seedApplyingRun(target, 'interrupted');
  home = useTrustHome('apply-live-home');
  const { applying, held, heldState } = await rerunApplyWhileHeld(
    target,
    ref,
    home.home,
    async ({ screen, write, waitForText }, release) => {
      const applying = screen();
      write('\x1b');
      await delay(PROMPT_TYPEAHEAD_GRACE_MS);
      write('\x1b');
      await waitForText('Returns home when Apply finishes');
      const held = screen();
      const heldState = readState(target, ref.sessionId);
      release();
      await vi.waitFor(
        () => {
          expect(screen()).toContain('Describe your feature');
          expect(screen()).toContain('applied');
        },
        { timeout: 30_000 },
      );
      return { applying, held, heldState };
    },
  );

  expect(applying).toContain('/ for a command · ⏎ for home when Apply finishes…');
  expect(applying).not.toContain('esc stop options');
  expect(held).toContain('Applying to your checkout');
  expect(held).toContain('Returns home when Apply finishes');
  expect(held).toContain('/ for a command…');
  expect(held).not.toContain('⏎ for home');
  for (const screen of [applying, held]) {
    expect(screen).not.toContain('Stop now');
    expect(screen).not.toContain('End run');
    expect(screen).not.toContain('Session options');
    expect(screen).not.toContain('Stopping');
  }
  expect(heldState.closed).toBeUndefined();
  expect(readState(target, ref.sessionId).closed).toMatchObject({ as: 'applied' });
  expect(readFileSync(join(target.projectDir, 'b.txt'), 'utf8')).toBe('run result\n');
});

// Nothing can stop Apply, so a pick in the sessions list names Apply as the reason it refuses,
// not the run on screen.
it('names Apply when the sessions list refuses a pick while a live Re-run Apply writes', async () => {
  const target = createStopContinueFixture(() => '', { isolation: 'staged-copy' });
  fixture = target;
  const { ref } = await seedApplyingRun(target, 'interrupted');
  saveState(
    { projectDir: target.projectDir, sessionId: 'other-run' },
    createInitialState('Another run'),
  );
  home = useTrustHome('apply-live-home');
  const refused = await rerunApplyWhileHeld(
    target,
    ref,
    home.home,
    async ({ screen, write, waitForText }) => {
      write('/sessions');
      await waitForText('/sessions');
      await delay(PROMPT_TYPEAHEAD_GRACE_MS);
      write('\r');
      await waitForText('Sessions · 2');
      await delay(PROMPT_TYPEAHEAD_GRACE_MS);
      write('Another');
      await waitForText('▌ ◌ Another run');
      await delay(PROMPT_TYPEAHEAD_GRACE_MS);
      write('\r');
      await waitForText('Cannot open "Another run"');
      return screen();
    },
  );

  expect(refused).toContain('Apply is still writing to your checkout. Cannot open "Another run".');
  expect(refused).not.toContain('Stop the run on screen first');
  expect(refused).toContain('Sessions · 2');
});
