import { expect, it, vi } from 'vitest';
import { withHelpTerminal } from '../helpers/help-terminal.js';

const viewport = { cols: 120, rows: 40 };

it('finds Settings from Help on a legacy terminal and opens it by command', async (context) => {
  const result = await withHelpTerminal(
    {
      name: 'help-settings-terminal',
      viewport,
      requirement: process.env.SPLITBRIEF_REQUIRE_PTY === '1' ? 'required' : 'optional',
    },
    async (child, text) => {
      const shows = (line: RegExp, timeout = 10_000) =>
        vi.waitFor(() => expect(text()).toMatch(line), { timeout });
      await shows(/Describe your feature/, 30_000);
      child.write('\x1f');
      await shows(/Help · commands & shortcuts/);
      await shows(/\/settings\s+Crew, fallback, validation, workflow/);
      expect(text()).not.toContain('ctrl+,');
      child.write('\x1b');
      await shows(/Describe your feature/);
      child.write('/settings');
      await shows(/▌ \/settings/);
      child.write('\r');
      await shows(/│\s+Settings\s+│/);
    },
  );
  if (result?.status === 'skipped') context.skip(result.reason);
});
