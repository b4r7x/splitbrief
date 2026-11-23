import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { createDraftDocument } from '../../../src/core/composer/document.js';
import { withHelpTerminal } from '../helpers/help-terminal.js';

it('recalls an intact prompt with Up when the history file is missing its final brace', async () => {
  const wait = { timeout: 10_000 };
  await withHelpTerminal(
    {
      name: 'truncated-prompt-history',
      viewport: { cols: 100, rows: 30 },
      requirement: 'required',
      prepareProject: (project) => {
        const directory = join(dirname(project), '.splitbrief');
        const draft = createDraftDocument('Restore the printer settings');
        const content = JSON.stringify({ entries: [draft], version: 1 }).slice(0, -1);
        mkdirSync(directory, { recursive: true });
        writeFileSync(join(directory, 'history'), content);
      },
    },
    async (child, screen) => {
      await expect.poll(screen, wait).toContain('Describe your feature');
      child.write('\x1b[A');
      await expect.poll(screen, wait).toContain('› Restore the printer settings');
    },
  );
});
