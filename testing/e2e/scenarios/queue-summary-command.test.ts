import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { sessionsRoot } from '../../../src/core/paths.js';
import { isQueuedMessagePendingFirstDelivery } from '../../../src/core/queue/state.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { ptyScreen } from '../helpers/pty-screen.js';
import { STEERING_WAIT } from '../helpers/steer-e2e-workflow.js';
import { createStopContinueFixture, endImplementerHold } from '../helpers/stop-continue-fixture.js';
import { forwardTerminalReplies } from '../helpers/terminal-replies.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const VIEWPORT = { cols: 120, rows: 40 };
const MESSAGE = 'Keep this BUILD correction pending';
const SUMMARY = '1 queued for BUILD on T001';

it('reads a nonempty queue from the composer and palette before explicitly clearing it', async () => {
  const fixture = createStopContinueFixture(undefined, { isolation: 'none' });
  const home = useTrustHome('queue-summary-home');
  try {
    const env: Readonly<Record<string, string>> = {
      ...safeChildEnvironment(home.home),
      XDG_STATE_HOME: fixture.stateHome,
    };
    await trustDeclaredRunners({
      projectDir: fixture.projectDir,
      config: loadConfig(fixture.projectDir).config,
      pathEnv: env.PATH ?? '',
    });
    const offline = join(fixture.tmpDir, 'offline.mjs');
    writeFileSync(
      offline,
      "globalThis.fetch = async () => { throw new Error('Network disabled in queue replay'); };\n",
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
          fixture.projectDir,
        ],
        spawnOptions: {
          name: 'xterm-256color',
          ...VIEWPORT,
          cwd: REPO_ROOT,
          env,
        },
      },
      async (child) => {
        const display = ptyScreen(child, VIEWPORT);
        const { terminal, screen } = display;
        const exited = Promise.withResolvers<PtyExitEvent>();
        const replies = forwardTerminalReplies(terminal, child);
        const exit = child.onExit((event) => {
          exited.resolve(event);
        });
        try {
          await expect.poll(() => existsSync(fixture.implementerPidPath), STEERING_WAIT).toBe(true);
          const [sessionId] = readdirSync(sessionsRoot(fixture.projectDir));
          if (sessionId === undefined) throw new Error('BUILD started without a run session');
          const ref = { projectDir: fixture.projectDir, sessionId };
          const pending = () =>
            loadState(ref)?.messageQueue.filter(isQueuedMessagePendingFirstDelivery);
          const summaryCount = () => screen().split(SUMMARY).length - 1;

          await display.until(
            () => expect(screen()).toContain('Message BUILD on T001'),
            STEERING_WAIT,
          );
          child.write(MESSAGE);
          await display.until(() => expect(screen()).toContain(MESSAGE), STEERING_WAIT);
          child.write('\r');
          await display.until(() => expect(summaryCount()).toBe(1), STEERING_WAIT);
          const queued = pending();
          expect(queued).toHaveLength(1);

          child.write('/queue');
          await display.until(
            () => expect(screen()).toContain('Show or clear the message queue'),
            STEERING_WAIT,
          );
          child.write('\r');
          await display.until(() => expect(summaryCount()).toBe(2), STEERING_WAIT);
          expect(pending()).toEqual(queued);
          await display.until(() => expect(summaryCount()).toBe(1), STEERING_WAIT);

          child.write('/palette');
          await display.until(() => expect(screen()).toContain('/palette'), STEERING_WAIT);
          child.write('\r');
          await display.until(() => expect(screen()).toContain('Type a command…'), STEERING_WAIT);
          child.write('queue');
          await display.until(
            () => expect(screen()).toMatch(/▌\s+\/queue\s+Show or clear/u),
            STEERING_WAIT,
          );
          child.write('\r');
          await display.until(() => expect(screen()).toContain('› /queue'), STEERING_WAIT);
          await display.until(
            () => expect(screen()).not.toContain('Type a command…'),
            STEERING_WAIT,
          );
          child.write('\r');
          await display.until(
            () =>
              expect(summaryCount() === 2 || screen().includes('Cleared 1 queued message')).toBe(
                true,
              ),
            STEERING_WAIT,
          );
          expect(pending()).toEqual(queued);
          expect(summaryCount()).toBe(2);
          await display.until(() => expect(summaryCount()).toBe(1), STEERING_WAIT);

          child.write('/queue ');
          const rows = () =>
            screen()
              .split('\n')
              .map((row) => row.replace(/[│|▌]/gu, '').trim());
          await display.until(() => expect(rows()).toContain('clear'), STEERING_WAIT);
          expect(rows()).not.toContain('show');
          child.write('clear');
          await display.until(() => expect(screen()).toContain('/queue clear'), STEERING_WAIT);
          child.write('\r');
          await display.until(
            () => expect(screen()).toContain('Cleared 1 queued message'),
            STEERING_WAIT,
          );
          expect(pending()).toEqual([]);
        } catch (cause) {
          throw new Error(`Queue command replay failed\n${screen()}`, { cause });
        } finally {
          try {
            await terminatePtyProcessGroup(child, exited.promise);
          } finally {
            exit.dispose();
            replies.dispose();
            display.dispose();
          }
        }
      },
    );
  } finally {
    try {
      await endImplementerHold(fixture);
    } finally {
      home.restore();
      cleanupTempDir(fixture.tmpDir);
    }
  }
});
