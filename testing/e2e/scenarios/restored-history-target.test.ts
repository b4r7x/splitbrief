import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { createDraftDocument } from '../../../src/core/composer/document.js';
import { withHelpTerminal } from '../helpers/help-terminal.js';

it('review F1: restart recalls a prompt restored while Home was open', async () => {
  await withTempDir('restore-history-target', async (dir) => {
    const target = join(dir, 'saved-history');
    const older = 'Restore the printer settings';
    const recent = 'Check the printer status';
    const wait = { timeout: 10_000 };
    const options = {
      name: 'restore-history-home',
      viewport: { cols: 100, rows: 30 },
      requirement: 'required',
      prepareProject: (project: string) => {
        const directory = join(dirname(project), '.splitbrief');
        mkdirSync(directory, { recursive: true });
        symlinkSync(target, join(directory, 'history'));
      },
    } as const;

    await withHelpTerminal(options, async (child, screen) => {
      await expect.poll(screen, wait).toContain('Describe your feature');
      writeFileSync(target, JSON.stringify({ version: 1, entries: [createDraftDocument(older)] }));
      child.write(recent);
      await expect.poll(screen, wait).toContain(recent);
      child.write('\r');
      await expect.poll(screen, wait).toMatch(/no commits|make the first commit/iu);
      const exit = Promise.withResolvers<number>();
      const listener = child.onExit(({ exitCode }) => exit.resolve(exitCode));
      try {
        child.write('\x11');
        expect(await exit.promise).toBe(0);
      } finally {
        listener.dispose();
      }
    });

    await withHelpTerminal(options, async (child, screen) => {
      await expect.poll(screen, wait).toContain('Describe your feature');
      child.write('\x1b[A');
      await expect.poll(screen, wait).toContain(recent);
      child.write('\x1b[A');
      await expect.poll(screen, wait).toContain(older);
    });
  });
});
