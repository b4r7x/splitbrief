import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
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
import { STEERING_WAIT } from '../helpers/steer-e2e-workflow.js';
import { createStopContinueFixture, endImplementerHold } from '../helpers/stop-continue-fixture.js';
import { forwardTerminalReplies } from '../helpers/terminal-replies.js';
import { wholeFrames } from '../helpers/whole-frames.js';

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
        const terminal = new XtermHeadless.Terminal({
          ...VIEWPORT,
          allowProposedApi: true,
          logLevel: 'off',
        });
        const screen = () =>
          Array.from(
            { length: VIEWPORT.rows },
            (_, row) =>
              terminal.buffer.active
                .getLine(terminal.buffer.active.viewportY + row)
                ?.translateToString(true) ?? '',
          ).join('\n');
        const exited = Promise.withResolvers<PtyExitEvent>();
        const frames = wholeFrames((data) => terminal.write(data));
        const replies = forwardTerminalReplies(terminal, child);
        const data = child.onData(frames.feed);
        const exit = child.onExit((event) => {
          frames.flush();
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

          await expect.poll(screen, STEERING_WAIT).toContain('Message BUILD on T001');
          child.write(MESSAGE);
          await expect.poll(screen, STEERING_WAIT).toContain(MESSAGE);
          child.write('\r');
          await expect.poll(summaryCount, STEERING_WAIT).toBe(1);
          const queued = pending();
          expect(queued).toHaveLength(1);

          child.write('/queue');
          await expect.poll(screen, STEERING_WAIT).toContain('Show or clear the message queue');
          child.write('\r');
          await expect.poll(summaryCount, STEERING_WAIT).toBe(2);
          expect(pending()).toEqual(queued);
          await expect.poll(summaryCount, STEERING_WAIT).toBe(1);

          child.write('/palette');
          await expect.poll(screen, STEERING_WAIT).toContain('/palette');
          child.write('\r');
          await expect.poll(screen, STEERING_WAIT).toContain('Type a command…');
          child.write('queue');
          await expect.poll(screen, STEERING_WAIT).toMatch(/▌\s+\/queue\s+Show or clear/u);
          child.write('\r');
          await expect.poll(screen, STEERING_WAIT).toContain('› /queue');
          await expect.poll(screen, STEERING_WAIT).not.toContain('Type a command…');
          child.write('\r');
          await expect
            .poll(
              () => summaryCount() === 2 || screen().includes('Cleared 1 queued message'),
              STEERING_WAIT,
            )
            .toBe(true);
          expect(pending()).toEqual(queued);
          expect(summaryCount()).toBe(2);
          await expect.poll(summaryCount, STEERING_WAIT).toBe(1);

          child.write('/queue ');
          const rows = () =>
            screen()
              .split('\n')
              .map((row) => row.replace(/[│|▌]/gu, '').trim());
          await expect.poll(rows, STEERING_WAIT).toContain('clear');
          expect(rows()).not.toContain('show');
          child.write('clear');
          await expect.poll(screen, STEERING_WAIT).toContain('/queue clear');
          child.write('\r');
          await expect.poll(screen, STEERING_WAIT).toContain('Cleared 1 queued message');
          expect(pending()).toEqual([]);
        } catch (cause) {
          throw new Error(`Queue command replay failed\n${screen()}`, { cause });
        } finally {
          try {
            await terminatePtyProcessGroup(child, exited.promise);
          } finally {
            data.dispose();
            exit.dispose();
            replies.dispose();
            terminal.dispose();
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
