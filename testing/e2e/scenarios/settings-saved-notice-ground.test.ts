import type { IBuffer } from '@xterm/headless';
import { expect, it } from 'vitest';
import { writeConfig } from '#testing/helpers/config-io.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { withHelpTerminal } from '../helpers/help-terminal.js';

const wait = { timeout: 10_000 };

/** A cell's ground as one comparable number; -1 is the terminal's own colour. */
function groundAt(buffer: IBuffer, row: number, column: number): number {
  const cell = buffer.getLine(buffer.viewportY + row)?.getCell(column);
  if (cell === undefined) throw new Error(`The screen has no cell at ${row}:${column}`);
  return cell.isBgDefault() ? -1 : cell.getBgColorMode() * 2 ** 24 + cell.getBgColor();
}

it('paints the frame of a saved-setting notice in the Settings panel colour at 80x24', async () => {
  await withHelpTerminal(
    {
      name: 'settings-saved-notice-ground',
      viewport: { cols: 80, rows: 24 },
      requirement: 'required',
      prepareProject: (projectDir) => {
        const runner = { kind: 'shell', command: '/usr/bin/true' } as const;
        writeConfig(
          projectDir,
          makeConfig({
            planner: runner,
            implementer: { ...runner, model: 'fixture' },
            reviewer: runner,
          }),
        );
      },
    },
    async (child, screen, buffer) => {
      await expect.poll(screen, { timeout: 30_000 }).toContain('Describe your feature');
      child.write('/settings');
      await expect.poll(screen, wait).toMatch(/▌ \/settings/u);
      child.write('\r');
      await expect.poll(screen, wait).toMatch(/│\s+Settings\s+│/u);
      child.write('\x1b[F');
      await expect.poll(screen, wait).toMatch(/▌ Test command/u);
      child.write('\x1b[A');
      await expect.poll(screen, wait).toMatch(/▌ End-of-run checks/u);
      child.write(' ');
      await expect
        .poll(screen, wait)
        .toMatch(/│ Saved End-of-run checks · \w+ to \.splitbrief\/config\.yaml │/u);

      const lines = screen().split('\n');
      const title = lines.findIndex((line) => /│\s+Settings\s+│/u.test(line));
      const saved = lines.findIndex((line) => line.includes('Saved End-of-run checks'));
      const left = lines[title]?.indexOf('│') ?? -1;
      const right = lines[title]?.lastIndexOf('│') ?? -1;
      const panel = groundAt(buffer(), title, left + 1);
      expect(panel).not.toBe(-1);

      const rows = [saved - 1, saved, saved + 1].map((row) =>
        Array.from({ length: right - left - 1 }, (_, index) =>
          groundAt(buffer(), row, left + 1 + index) === panel ? 'P' : '.',
        ).join(''),
      );
      expect(lines[saved - 1]).toMatch(/╭─+╮/u);
      expect(lines[saved + 1]).toMatch(/╰─+╯/u);
      expect(rows).toEqual(rows.map((row) => 'P'.repeat(row.length)));
    },
  );
});
