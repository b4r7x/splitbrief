import { expect, it } from 'vitest';
import type { PtyProcess } from '../../integration/cli/pty/capability.js';
import { withHelpTerminal } from '../helpers/help-terminal.js';

async function openHelp(child: PtyProcess, screen: () => string) {
  await expect.poll(screen, { timeout: 30_000 }).toContain('Describe your feature');
  child.write('/help');
  await expect.poll(screen).toMatch(/▌\s*\/help/u);
  child.write('\r');
  await expect.poll(screen).toContain('Help · commands & shortcuts');
}

function legend(screen: string): string | undefined {
  return screen
    .split('\n')
    .find((row) => row.includes('esc close'))
    ?.replace(/[│|]/gu, '')
    .trim();
}

it('scrolls /help on every Down press before the end at 60x18', async () => {
  const wait = { timeout: 1_500 };
  await withHelpTerminal(
    { name: 'help-scroll', viewport: { cols: 60, rows: 18 }, requirement: 'required' },
    async (child, screen) => {
      await openHelp(child, screen);
      expect(legend(screen())).toBe('↓ scroll · esc close');

      const hasMore = /↓ (?:\d+ )?more/u;
      let before = screen();
      let presses = 0;
      while (hasMore.test(before) && presses < 80) {
        child.write('\x1b[B');
        presses += 1;
        await expect.poll(screen, { ...wait, message: `Down press ${presses}` }).not.toBe(before);
        before = screen();
        if (hasMore.test(before)) expect(legend(before)).toBe('↑↓ scroll · esc close');
      }
      expect(presses).toBeGreaterThan(10);
      expect(before).not.toMatch(hasMore);
      expect(before).toContain('project files');
      expect(legend(before)).toBe('↑ scroll · esc close');
    },
  );
});

it('names no scroll key when the whole of /help fits at 160x60', async () => {
  await withHelpTerminal(
    { name: 'help-fits', viewport: { cols: 160, rows: 60 }, requirement: 'required' },
    async (child, screen) => {
      await openHelp(child, screen);
      expect(screen()).not.toMatch(/[↑↓] (?:\d+ )?more/u);
      expect(legend(screen())).toBe('esc close');
    },
  );
});
