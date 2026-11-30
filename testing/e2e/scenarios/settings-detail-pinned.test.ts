import { expect, it, vi } from 'vitest';
import { writeConfig } from '#testing/helpers/config-io.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { withHelpTerminal } from '../helpers/help-terminal.js';
import { moveCursorTo } from '../helpers/move-cursor.js';

const viewport = { cols: 80, rows: 24 };
/** The panel closes with a blank row and its bottom border, so its last content row is above them. */
const LAST_CONTENT_ROW = viewport.rows - 3;
const runner = { kind: 'shell', command: '/usr/bin/true' } as const;

it('keeps the Settings legend on the bottom row and the help block over it as the selection moves', async (context) => {
  const result = await withHelpTerminal(
    {
      name: 'settings-detail-pinned',
      viewport,
      requirement: process.env.SPLITBRIEF_REQUIRE_PTY === '1' ? 'required' : 'optional',
      // A review seat keeps End-of-run checks open to change, so its help is its description.
      prepareProject: (projectDir) =>
        writeConfig(
          projectDir,
          makeConfig({
            planner: runner,
            implementer: { ...runner, model: 'fixture' },
            reviewer: runner,
          }),
        ),
    },
    async (child, text) => {
      const write = (keys: string) => child.write(keys);
      const shows = (line: RegExp, timeout = 10_000) =>
        vi.waitFor(() => expect(text()).toMatch(line), { timeout });
      const rowOf = (line: RegExp) =>
        text()
          .split('\n')
          .findIndex((row) => line.test(row));
      await shows(/Describe your feature/, 30_000);
      write('/settings');
      await shows(/▌ \/settings/);
      write('\r');
      await shows(/│\s+Settings\s+│/);
      write('\x1b[F');
      await shows(/▌ Test command/);
      await moveCursorTo(text, write, '\x1b[A', /▌ End-of-run checks/);
      await shows(/End-of-run checks ─{3,}/);

      const legend = rowOf(/↑↓ select · space toggle · esc close/);
      const rule = rowOf(/End-of-run checks ─{3,}/);
      expect(legend).toBe(LAST_CONTENT_ROW);
      expect(text().split('\n')[rule + 1]).toContain('SPLITBRIEF runs the end-of-run checks');

      await moveCursorTo(text, write, '\x1b[A', /▌ Review cadence/);
      await shows(/Review cadence ─{3,}/);

      expect(rowOf(/↑↓ select/)).toBe(legend);
      expect(rowOf(/Review cadence ─{3,}/)).toBe(rule);
      // Review cadence has the tallest help, so its text fills the block to the legend.
      expect(text().split('\n')[legend - 1]).toMatch(/│\s+\S.*│/);
    },
  );
  if (result?.status === 'skipped') context.skip(result.reason);
});
