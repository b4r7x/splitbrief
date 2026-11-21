import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { expect, it, vi } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { writeConfig } from '../../../src/core/config/load/io.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { forwardTerminalReplies } from '../helpers/terminal-replies.js';
import { wholeFrames } from '../helpers/whole-frames.js';

const viewport = { cols: 120, rows: 40 };

it('finds Settings from Help on a legacy terminal and opens it by command', async (context) => {
  const result = await withTempDir('help-settings-terminal', async (dir) => {
    const projectDir = join(dir, 'project');
    mkdirSync(join(projectDir, '.git', 'objects'), { recursive: true });
    mkdirSync(join(projectDir, '.git', 'refs', 'heads'), { recursive: true });
    writeFileSync(join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const runner = { kind: 'shell', command: '/usr/bin/true' } as const;
    writeConfig(
      projectDir,
      makeConfig({
        planner: runner,
        implementer: { ...runner, model: 'fixture' },
        reviewer: 'none',
      }),
    );
    const offlinePath = join(dir, 'offline.mjs');
    writeFileSync(
      offlinePath,
      "globalThis.fetch = async () => { throw new Error('Network disabled in replay'); };\n",
    );

    return runWithPtyChild(
      {
        requirement: process.env.SPLITBRIEF_REQUIRE_PTY === '1' ? 'required' : 'optional',
        argv: ['--import', offlinePath, 'dist/cli.js', '--project', projectDir],
        spawnOptions: {
          name: 'xterm-256color',
          ...viewport,
          cwd: join(import.meta.dirname, '../../..'),
          env: { ...safeChildEnvironment(dir), XDG_STATE_HOME: join(dir, 'state') },
        },
      },
      async (child) => {
        const terminal = new XtermHeadless.Terminal({
          ...viewport,
          allowProposedApi: true,
          logLevel: 'off',
        });
        const text = () =>
          Array.from({ length: viewport.rows }, (_, row) => {
            const buffer = terminal.buffer.active;
            return buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? '';
          }).join('\n');
        const shows = (line: RegExp, timeout = 10_000) =>
          vi.waitFor(() => expect(text()).toMatch(line), { timeout });
        const exited = Promise.withResolvers<PtyExitEvent>();
        const frames = wholeFrames((data) => terminal.write(data));
        const replies = forwardTerminalReplies(terminal, child);
        const data = child.onData(frames.feed);
        const exit = child.onExit((event) => {
          frames.flush();
          exited.resolve(event);
        });
        try {
          await shows(/Describe your feature/, 30_000);
          child.write('\x1f');
          await shows(/Help · commands & shortcuts/);
          await shows(/\/settings\s+Crew, fallback, validation, workflow/);
          expect(text()).not.toContain('ctrl+,');
          child.write('\x1b');
          await shows(/Describe your feature/);
          child.write('/settings');
          await shows(/▌ \/settings/);
          child.write('\r');
          await shows(/│\s+Settings\s+│/);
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
  });
  if (result?.status === 'skipped') context.skip(result.reason);
});
