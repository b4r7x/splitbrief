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

it('cuts a help that runs past the block on its own line, so the options of the row stay off it, at 60x18', async (context) => {
  const result = await withHelpTerminal(
    {
      name: 'settings-detail-cut-line',
      viewport: { cols: 60, rows: 18 },
      requirement: process.env.SPLITBRIEF_REQUIRE_PTY === '1' ? 'required' : 'optional',
    },
    async (child, text) => {
      const write = (keys: string) => child.write(keys);
      const shows = (line: RegExp, timeout = 10_000) =>
        vi.waitFor(() => expect(text()).toMatch(line), { timeout });
      await shows(/Describe your feature/, 30_000);
      write('/settings');
      await shows(/▌ \/settings/);
      write('\r');
      await shows(/│\s+Settings\s+│/);
      write('isolation');
      await shows(/▌ Isolation/);
      await shows(/Isolation ─{3,}/);

      const rows = text().split('\n');
      const rule = rows.findIndex((row) => /Isolation ─{3,}/.test(row));
      const legend = rows.findIndex((row) => row.includes('esc close'));
      const help = rows
        .slice(rule + 1, legend)
        .map((row) => row.slice(row.indexOf('│') + 1, row.lastIndexOf('│')).trim());
      expect(help).toEqual(['Where the build seat writes its changes; worktree', 'by default…']);
    },
  );
  if (result?.status === 'skipped') context.skip(result.reason);
});
