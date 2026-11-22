import { lstatSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { createDraftDocument } from '../../../src/core/composer/document.js';
import { withHelpTerminal } from '../helpers/help-terminal.js';

const prompt = 'Add a printer status check';
const wait = { timeout: 10_000 };

it('recalls a newly submitted prompt after restarting with linked history', async () => {
  await withTempDir('linked-prompt-history', async (home) => {
    const target = join(home, 'prompts.json');
    writeFileSync(
      target,
      JSON.stringify({ version: 1, entries: [createDraftDocument('An earlier prompt')] }),
      { mode: 0o600 },
    );
    const options = {
      name: 'linked-prompt-terminal',
      viewport: { cols: 100, rows: 30 },
      requirement: 'required',
      prepareProject: (project: string) => {
        const history = join(dirname(project), '.splitbrief', 'history');
        mkdirSync(dirname(history), { recursive: true });
        symlinkSync(target, history);
      },
    } as const;

    await withHelpTerminal(options, async (child, screen) => {
      await expect.poll(screen, wait).toContain('Describe your feature');
      child.write(prompt);
      await expect.poll(screen, wait).toContain(prompt);
      child.write('\r');
      await expect.poll(screen, wait).toMatch(/no commits|make the first commit/iu);

      let code: number | undefined;
      const listener = child.onExit(({ exitCode }) => {
        code = exitCode;
      });
      try {
        child.write('\x11');
        await expect.poll(() => code, wait).toBe(0);
      } finally {
        listener.dispose();
      }
    });

    expect(lstatSync(target).isFile()).toBe(true);
    await withHelpTerminal(options, async (child, screen) => {
      await expect.poll(screen, wait).toContain('Describe your feature');
      child.write('\x1b[A');
      await expect.poll(screen, wait).toContain(prompt);
    });
  });
});
