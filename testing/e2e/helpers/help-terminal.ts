import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { writeConfig } from '../../../src/core/config/load/io.js';
import type { PtyExitEvent, PtyProcess } from '../../integration/cli/pty/capability.js';
import type { PtyRequirement } from '../../integration/cli/pty/contract.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { forwardTerminalReplies } from './terminal-replies.js';
import { wholeFrames } from './whole-frames.js';

export function withHelpTerminal(
  options: {
    name: string;
    viewport: { cols: number; rows: number };
    requirement: PtyRequirement;
    prepareProject?: (projectDir: string) => void;
  },
  observe: (child: PtyProcess, screen: () => string) => Promise<void>,
) {
  const { name, viewport, requirement, prepareProject } = options;
  return withTempDir(name, async (dir) => {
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
    prepareProject?.(projectDir);
    const offlinePath = join(dir, 'offline.mjs');
    writeFileSync(
      offlinePath,
      "globalThis.fetch = async () => { throw new Error('Network disabled in replay'); };\n",
    );

    return runWithPtyChild(
      {
        requirement,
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
        const screen = () => {
          const buffer = terminal.buffer.active;
          return Array.from(
            { length: viewport.rows },
            (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? '',
          ).join('\n');
        };
        const exited = Promise.withResolvers<PtyExitEvent>();
        const frames = wholeFrames((data) => terminal.write(data));
        const replies = forwardTerminalReplies(terminal, child);
        const data = child.onData(frames.feed);
        const exit = child.onExit((event) => {
          frames.flush();
          exited.resolve(event);
        });
        try {
          await observe(child, screen);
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
}
