import { join } from 'node:path';
import XtermHeadless, { type IBuffer } from '@xterm/headless';
import type { PtyExitEvent, PtyProcess } from '../../integration/cli/pty/capability.js';
import type { PtyRequirement } from '../../integration/cli/pty/contract.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild } from '../../integration/cli/pty/run.js';
import { forwardTerminalReplies } from './terminal-replies.js';
import { wholeFrames } from './whole-frames.js';

export function withBuiltCliTerminal(
  {
    viewport,
    requirement,
    argv,
    env,
  }: {
    viewport: { cols: number; rows: number };
    requirement: PtyRequirement;
    argv: readonly string[];
    env: Readonly<Record<string, string>>;
  },
  observe: (child: PtyProcess, screen: () => string, buffer: () => IBuffer) => Promise<void>,
) {
  return runWithPtyChild(
    {
      requirement,
      argv,
      spawnOptions: {
        name: 'xterm-256color',
        ...viewport,
        cwd: join(import.meta.dirname, '../../..'),
        env,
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
        await observe(child, screen, () => terminal.buffer.active);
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
}
