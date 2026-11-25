import { expect, it } from 'vitest';
import { withHelpTerminal } from '../helpers/help-terminal.js';

it('scrolls /help on every Down press before the end at 60x18', async () => {
  const wait = { timeout: 1_500 };
  await withHelpTerminal(
    { name: 'help-scroll', viewport: { cols: 60, rows: 18 }, requirement: 'required' },
    async (child, screen) => {
      await expect.poll(screen, { timeout: 30_000 }).toContain('Describe your feature');
      child.write('/help');
      await expect.poll(screen).toMatch(/▌\s*\/help/u);
      child.write('\r');
      await expect.poll(screen).toContain('Help · commands & shortcuts');

      const hasMore = /↓ (?:\d+ )?more/u;
      let before = screen();
      let presses = 0;
      while (hasMore.test(before) && presses < 80) {
        child.write('\x1b[B');
        presses += 1;
        await expect.poll(screen, { ...wait, message: `Down press ${presses}` }).not.toBe(before);
        before = screen();
      }
      expect(presses).toBeGreaterThan(10);
      expect(before).not.toMatch(hasMore);
      expect(before).toContain('project files');
    },
  );
});
