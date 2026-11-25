import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import type { Config } from '../../../src/core/schemas/config.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome as createTrustHome } from '#testing/helpers/trust-home.js';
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
import { forwardTerminalReplies } from '../helpers/terminal-replies.js';
import { wholeFrames } from '../helpers/whole-frames.js';

const VIEWPORT = { cols: 120, rows: 40 };
const WAIT = { timeout: 45_000, interval: 20 };
const WORDS = 'keep the greeting short';

/**
 * Keeps the prompt of each call as `prompt-<n>.txt` next to the project. The first call also adds a
 * branch to the checkout, so the run halts on a changed repository after it dispatched T001.
 */
function implementer(projectDir: string): string {
  const root = dirname(projectDir);
  return `import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const calls = ${JSON.stringify(join(root, 'calls.txt'))};
const n = (existsSync(calls) ? readFileSync(calls, 'utf8').split('\\n').filter(Boolean).length : 0) + 1;
appendFileSync(calls, 'implement\\n');
writeFileSync(${JSON.stringify(root)} + '/prompt-' + n + '.txt', Buffer.concat(chunks).toString('utf8'));
if (n === 1) spawnSync('git', ['-C', ${JSON.stringify(projectDir)}, 'branch', 'escaped']);
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
`;
}

// Try again runs the dispatched T001 again: the pre_task hook holds its second start, before the
// call whose prompt carries the queued words.
it('a message queued while a pre_task hook holds the brief that Try again runs again says in the row and the composer that its call starts', {
  timeout: 200_000,
}, async () => {
  const target = createStopContinueFixture(implementer);
  const { tmpDir, projectDir, stateHome } = target;
  const home = createTrustHome('try-again-hook-queued-words');
  const hook = join(tmpDir, 'hold-second-start.mjs');
  const offline = join(tmpDir, 'offline.mjs');
  try {
    writeFileSync(
      hook,
      `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const starts = ${JSON.stringify(join(tmpDir, 'starts.txt'))};
appendFileSync(starts, process.argv[2] + '\\n');
if (readFileSync(starts, 'utf8').split('\\n').filter((id) => id === 'T001').length === 2) {
  writeFileSync(${JSON.stringify(join(tmpDir, 'before-retry'))}, '');
  while (!existsSync(${JSON.stringify(join(tmpDir, 'start-retry'))})) await delay(25);
}
`,
    );
    writeFileSync(offline, "globalThis.fetch = async () => { throw new Error('offline'); };\n");
    const config = loadConfig(projectDir).config;
    const configured: Config = {
      ...config,
      hooks: {
        pre_task: [
          {
            command: 'node',
            args: [hook, `\${event.taskId}`],
            timeout_ms: 120_000,
            on_failure: 'block',
          },
        ],
      },
    };
    writeConfig(projectDir, configured);
    const env: Readonly<Record<string, string>> = {
      ...safeChildEnvironment(home.home),
      XDG_STATE_HOME: stateHome,
    };
    await trustDeclaredRunners({ projectDir, config: configured, pathEnv: env.PATH ?? '' });
    await runWithPtyChild(
      {
        requirement: 'required',
        argv: [
          '--import',
          offline,
          'dist/cli.js',
          'start',
          'Add a greeting helper',
          '--allow-repo-runners',
          '--allow-hooks',
          '--project',
          projectDir,
        ],
        spawnOptions: {
          name: 'xterm-256color',
          ...VIEWPORT,
          cwd: resolve(import.meta.dirname, '../../..'),
          env,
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
        const exit = Promise.withResolvers<PtyExitEvent>();
        const exitListener = child.onExit(exit.resolve);
        const frames = wholeFrames((data) => terminal.write(data));
        const dataListener = child.onData(frames.feed);
        const replyListener = forwardTerminalReplies(terminal, child);
        const screen = () =>
          Array.from(
            { length: VIEWPORT.rows },
            (_, row) => terminal.buffer.active.getLine(row)?.translateToString(true) ?? '',
          ).join('\n');
        const shows = (text: string) => vi.waitFor(() => expect(screen()).toContain(text), WAIT);
        try {
          await shows('Try again');
          await shows('⏎ confirm');
          child.write('\r');

          await expect.poll(() => existsSync(join(tmpDir, 'before-retry')), WAIT).toBe(true);
          await shows('Message BUILD on T001 · read when its call starts');

          child.write(WORDS);
          await shows(`› ${WORDS}`);
          child.write('\r');
          await vi.waitFor(
            () => expect(screen()).toMatch(/Queued for BUILD on T001(?! · read)/u),
            WAIT,
          );
          await shows('Message BUILD on T001');
          const held = screen();
          expect(held).toContain('Queued for BUILD on T001 · read when its call starts');
          expect(held).toContain('Message BUILD on T001 · read when its call starts');
          expect(held).not.toContain('read when its call ends');
          expect(held).not.toMatch(/ctrl\+(?:⏎|enter) sends now/u);

          writeFileSync(join(tmpDir, 'start-retry'), '');
          await expect.poll(() => existsSync(join(tmpDir, 'prompt-2.txt')), WAIT).toBe(true);
          expect(readFileSync(join(tmpDir, 'prompt-2.txt'), 'utf8')).toContain(WORDS);
        } catch (cause) {
          throw new Error(screen(), { cause });
        } finally {
          await terminatePtyProcessGroup(child, exit.promise);
          await reapOrphanRunners(projectDir);
          replyListener.dispose();
          dataListener.dispose();
          exitListener.dispose();
          terminal.dispose();
        }
      },
    );
  } finally {
    home.restore();
    cleanupTempDir(tmpDir);
  }
});
