import { expect, it } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { withHelpTerminal } from '../helpers/help-terminal.js';

const wait = { timeout: 10_000 };

it('ends the Settings scrollbar on the last row at the end of the list, at every height', async () => {
  const misses: string[] = [];
  let endsWithBar = 0;
  for (let rows = 24; rows <= 32; rows += 1) {
    await withHelpTerminal(
      {
        name: `settings-scrollbar-${rows}`,
        viewport: { cols: 80, rows },
        requirement: 'required',
        prepareProject: (projectDir) =>
          writeConfig(
            projectDir,
            makeConfig({ planner: { kind: 'shell', command: '/usr/bin/true' } }),
          ),
      },
      async (child, screen) => {
        await expect.poll(screen, { timeout: 30_000 }).toContain('Describe your feature');
        child.write('/settings');
        await expect.poll(screen, wait).toMatch(/▌ \/settings/u);
        child.write('\r');
        await expect.poll(screen, wait).toMatch(/│\s+Settings\s+│/u);
        child.write('\x1b[F');
        await expect.poll(screen, wait).toMatch(/▌ Test command/u);

        const lines = screen().split('\n');
        const barCells = lines.map((line) => {
          const cells = Array.from(line.trimEnd());
          const cell = cells.at(-2) === ' ' && cells.at(-1) === '│' ? cells.at(-3) : undefined;
          return cell === '│' || cell === '█' ? cell : '';
        });
        const marks = lines.flatMap((line, index) =>
          /[↑↓] (?:\d+ )?more/u.test(line) ? [index] : [],
        );
        const lastBarRow = barCells.findLastIndex((cell) => cell !== '');
        if (marks.some((index) => barCells[index] !== ''))
          misses.push(`${rows} rows: bar on a mark`);
        if (lastBarRow >= 0 && !lines.some((line) => /↓ (?:\d+ )?more/u.test(line))) {
          endsWithBar += 1;
          if (barCells[lastBarRow] !== '█') misses.push(`${rows} rows: thumb above the last row`);
        }
      },
    );
  }
  expect(misses).toEqual([]);
  expect(endsWithBar).toBeGreaterThan(0);
});
