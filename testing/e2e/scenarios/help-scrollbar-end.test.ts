import { expect, it } from 'vitest';
import { withHelpTerminal } from '../helpers/help-terminal.js';

const wait = { timeout: 10_000 };

it('draws the Help scrollbar beside the list rows only, down to the last row at the end', async () => {
  await withHelpTerminal(
    { name: 'help-scrollbar-end', viewport: { cols: 80, rows: 24 }, requirement: 'required' },
    async (child, screen) => {
      await expect.poll(screen, { timeout: 30_000 }).toContain('Describe your feature');
      child.write('\x1f');
      await expect.poll(screen, wait).toContain('Help · commands & shortcuts');
      child.write('\x1b[F');
      await expect
        .poll(() => /↑ more/u.test(screen()) && !/↓ (?:\d+ )?more/u.test(screen()), wait)
        .toBe(true);

      const lines = screen().split('\n');
      const mark = lines.findIndex((line) => line.includes('↑ more'));
      const legend = lines.findIndex((line) => line.includes('esc close'));
      const barCells = lines
        .slice(mark, legend)
        .map((line) => Array.from(line.trimEnd()).at(-3) ?? '')
        .join('');
      expect(barCells).toMatch(/^ [│█]*█$/u);
    },
  );
});
