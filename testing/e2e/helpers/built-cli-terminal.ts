import { join } from 'node:path';
import type { IBuffer } from '@xterm/headless';
import type { PtyExitEvent, PtyProcess } from '../../integration/cli/pty/capability.js';
import type { PtyRequirement } from '../../integration/cli/pty/contract.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild } from '../../integration/cli/pty/run.js';
import { ptyScreen } from './pty-screen.js';
import { forwardTerminalReplies } from './terminal-replies.js';

export function withBuiltCliTerminal(
  {
    executable,
    viewport,
    requirement,
    argv,
    env,
  }: {
    viewport: { cols: number; rows: number };
    requirement: PtyRequirement;
    argv: readonly string[];
    executable?: string;
    env: Readonly<Record<string, string>>;
  },
  observe: (
    child: PtyProcess,
    screen: () => string,
    buffer: () => IBuffer,
    until: ReturnType<typeof ptyScreen>['until'],
    onFrame: ReturnType<typeof ptyScreen>['onFrame'],
  ) => Promise<void>,
) {
  return runWithPtyChild(
    {
      requirement,
      executable,
      argv,
      spawnOptions: {
        name: 'xterm-256color',
        ...viewport,
        cwd: join(import.meta.dirname, '../../..'),
        env,
      },
    },
    async (child) => {
      const display = ptyScreen(child, viewport);
      const exited = Promise.withResolvers<PtyExitEvent>();
      const replies = forwardTerminalReplies(display.terminal, child);
      const exit = child.onExit(exited.resolve);
      try {
        await observe(
          child,
          display.screen,
          () => display.terminal.buffer.active,
          display.until,
          display.onFrame,
        );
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
}
