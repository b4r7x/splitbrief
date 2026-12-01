import { expect, it } from 'vitest';
import { withHelpTerminal } from '../helpers/help-terminal.js';

const wait = { timeout: 10_000 };
const VIEWPORT = { cols: 80, rows: 8 };
/** The list gap, then the mark, then the end cells before the panel border. */
const MARK = ' {2}(?:↑↓|↑|↓)(?: more)? +│';

const rowOf = (screen: string, label: string) =>
  screen.split('\n').find((line) => line.includes(`▌ ${label}`)) ?? '';

async function openTestCommandRow(
  child: { write: (data: string) => void },
  screen: () => string,
): Promise<void> {
  await expect.poll(screen, { timeout: 30_000 }).toContain('Describe your feature');
  child.write('/settings');
  await expect.poll(screen, wait).toMatch(/▌ \/settings/u);
  child.write('\r');
  await expect.poll(screen, wait).toMatch(/│\s+Settings\s+│/u);
  child.write('\x1b[F');
  await expect.poll(screen, wait).toContain('▌ Test command');
}

it('shows the value of the setting that a one-row Settings list shows', async () => {
  await withHelpTerminal(
    { name: 'settings-one-row-value', viewport: VIEWPORT, requirement: 'required' },
    async (child, screen) => {
      await openTestCommandRow(child, screen);

      const row = rowOf(screen(), 'Test command');
      expect(screen()).not.toContain('Isolation');
      expect(row, screen()).toMatch(new RegExp(`npm test${MARK}`, 'u'));
    },
  );
});

it('shows the text typed into the setting that a one-row Settings list edits', async () => {
  await withHelpTerminal(
    { name: 'settings-one-row-edit', viewport: VIEWPORT, requirement: 'required' },
    async (child, screen) => {
      await openTestCommandRow(child, screen);
      child.write('\r');
      await expect.poll(screen, wait).toContain('⏎ confirm');

      const row = rowOf(screen(), 'Test command');
      expect(row, screen()).toMatch(new RegExp(String.raw`\[npm test\S\]${MARK}`, 'u'));
    },
  );
});
