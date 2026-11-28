import { describe, expect, it } from 'vitest';
import { findVisualScenario } from './catalog.js';
import type { Cell, CellGrid } from './contracts/cells.js';
import { viewport } from './contracts/geometry.js';
import { mountGalleryScenario } from './gallery/mount.js';
import { createFrameGrid, requireCheckpoint } from './locators/scenario-locators.js';

const painted = (cell: Cell | undefined): cell is Cell =>
  cell !== undefined && cell.background.kind !== 'default';

/**
 * What is wrong with the input frame inside the panel: its first `╭` on a painted row, down to
 * its `╰`. Each row between holds a `│` under each corner, the frame holds `rows` rows, and every
 * frame cell has the ground of the panel cell left of it.
 */
function inputFrameProblems(grid: CellGrid, rows: number): string[] {
  const top = grid.cells.findIndex((row) =>
    row.some((cell, x) => cell.grapheme === '╭' && painted(row[x - 1])),
  );
  const topRow = grid.cells[top] ?? [];
  const left = topRow.findIndex((cell, x) => cell.grapheme === '╭' && painted(topRow[x - 1]));
  const right = topRow.findIndex((cell, x) => x > left && cell.grapheme === '╮');
  if (top < 0 || right < 0) return ['no input frame inside a painted panel'];
  const bottom = grid.cells.findIndex((row, y) => y > top && row[left]?.grapheme === '╰');
  if (bottom < 0) return ['the input frame has no bottom corner'];

  const problems: string[] = [];
  if (bottom - top - 1 !== rows) problems.push(`${bottom - top - 1} input rows, not ${rows}`);
  for (let y = top; y <= bottom; y += 1) {
    const row = grid.cells[y] ?? [];
    const ground = row[left - 1]?.background;
    const edge = y === top || y === bottom;
    const frameCells = edge
      ? row.slice(left, right + 1).map((cell, offset) => ({ cell, x: left + offset }))
      : [
          { cell: row[left], x: left },
          { cell: row[right], x: right },
        ];
    for (const { cell, x } of frameCells) {
      if (!edge && cell?.grapheme !== '│') {
        problems.push(`row ${y + 1}, col ${x + 1}: "${cell?.grapheme ?? ''}", not the side`);
      } else if (JSON.stringify(cell?.background) !== JSON.stringify(ground)) {
        problems.push(
          `row ${y + 1}, col ${x + 1}: "${cell?.grapheme ?? ''}" on ${JSON.stringify(cell?.background)}, not the panel ground ${JSON.stringify(ground)}`,
        );
      }
    }
  }
  return problems;
}

describe('the input frame of a picker entry', () => {
  it.each([
    { scenarioId: 'overlay-picker-custom-model', rows: 1 },
    { scenarioId: 'overlay-picker-custom-command', rows: 3 },
  ])('stands on the panel ground in $scenarioId at 80x24', async ({ scenarioId, rows }) => {
    const scenario = findVisualScenario(scenarioId);
    if (scenario === undefined) throw new Error(`Missing scenario ${scenarioId}`);
    const size = viewport({ cols: 80, rows: 24 });
    const handle = await mountGalleryScenario({
      scenario,
      checkpoint: requireCheckpoint(scenario),
      viewport: size,
    });
    try {
      const grid = await createFrameGrid(scenario, size, await handle.waitForCheckpoint());
      expect(inputFrameProblems(grid, rows)).toEqual([]);
    } finally {
      await handle.unmount();
    }
  });
});
