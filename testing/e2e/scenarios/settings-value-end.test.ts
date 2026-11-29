import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IBuffer } from '@xterm/headless';
import { expect, it } from 'vitest';
import { withHelpTerminal } from '../helpers/help-terminal.js';

const wait = { timeout: 10_000 };

/** A cell's ground as one comparable number; -1 is the terminal's own colour. */
function groundAt(buffer: IBuffer, row: number, column: number): number {
  const cell = buffer.getLine(buffer.viewportY + row)?.getCell(column);
  if (cell === undefined) throw new Error(`The screen has no cell at ${row}:${column}`);
  return cell.isBgDefault() ? -1 : cell.getBgColorMode() * 2 ** 24 + cell.getBgColor();
}

/** The last ink of the highlighted row and of another row, with the highlight's last column. */
function valueEnds(lines: readonly string[], buffer: IBuffer, selected: number, other: number) {
  expect(selected).toBeGreaterThanOrEqual(0);
  expect(other).toBeGreaterThanOrEqual(0);
  const bar = lines[selected]?.indexOf('▌') ?? -1;
  const highlight = groundAt(buffer, selected, bar);
  expect(highlight).not.toBe(-1);
  let edge = bar;
  while (groundAt(buffer, selected, edge + 1) === highlight) edge += 1;

  const lastInk = (row: number) => {
    const cells = Array.from(lines[row] ?? '').slice(0, edge + 1);
    return cells.findLastIndex((cell) => cell.trim() !== '');
  };
  return { edge, selected: lastInk(selected), other: lastInk(other) };
}

it('ends the values of the selected and the other Settings rows two cells before the highlight edge', async () => {
  await withHelpTerminal(
    { name: 'settings-value-end', viewport: { cols: 80, rows: 24 }, requirement: 'required' },
    async (child, screen, buffer) => {
      await expect.poll(screen, { timeout: 30_000 }).toContain('Describe your feature');
      child.write('/settings');
      await expect.poll(screen, wait).toMatch(/▌ \/settings/u);
      child.write('\r');
      await expect.poll(screen, wait).toMatch(/│\s+Settings\s+│/u);
      child.write('\x1b[F');
      await expect.poll(screen, wait).toMatch(/▌ Test command\s+\S/u);

      const lines = screen().split('\n');
      const { edge, ...ends } = valueEnds(
        lines,
        buffer(),
        lines.findIndex((line) => line.includes('▌ Test command')),
        lines.findIndex((line) => /^\s*│\s+Isolation\s+worktree\b/u.test(line)),
      );
      expect(ends).toEqual({ selected: edge - 2, other: edge - 2 });
    },
  );
});

it('ends the attached status of the selected and the other skill in the command palette two cells before the highlight edge', async () => {
  await withHelpTerminal(
    {
      name: 'palette-skill-status-end',
      viewport: { cols: 80, rows: 24 },
      requirement: 'required',
      prepareProject: (projectDir) => {
        const skills = join(projectDir, '.splitbrief', 'skills');
        mkdirSync(skills, { recursive: true });
        for (const [id, name] of [
          ['grid-layout', 'Grid layout'],
          ['row-layout', 'Row layout'],
        ]) {
          writeFileSync(
            join(skills, `${id}.md`),
            `---\nname: ${name}\ndescription: Help with spacing\n---\nKeep the columns even.\n`,
          );
        }
      },
    },
    async (child, screen, buffer) => {
      await expect.poll(screen, { timeout: 30_000 }).toContain('Describe your feature');
      child.write('/skills');
      await expect.poll(screen, wait).toMatch(/▌ \/skills/u);
      child.write('\r');
      await expect.poll(screen, wait).toContain('Skills for every seat · 0 selected');
      child.write('\x01');
      await expect.poll(screen, wait).toContain('Skills for every seat · 2 selected');
      child.write('\r');
      await expect.poll(screen, wait).not.toContain('Skills for every seat');
      child.write('\x10');
      await expect.poll(screen, wait).toMatch(/›\s+Type a command/u);
      child.write('layout');
      await expect.poll(screen, wait).toMatch(/▌ Skill · Grid layout/u);

      const lines = screen().split('\n');
      const { edge, ...ends } = valueEnds(
        lines,
        buffer(),
        lines.findIndex((line) => line.includes('▌ Skill · Grid layout')),
        lines.findIndex((line) => /│\s+Skill · Row layout\b/u.test(line)),
      );
      expect(lines.filter((line) => line.includes('Skill · ')).join('\n')).toMatch(
        /Grid layout.*attached[\s\S]*Row layout.*attached/u,
      );
      expect(ends).toEqual({ selected: edge - 2, other: edge - 2 });
    },
  );
});
