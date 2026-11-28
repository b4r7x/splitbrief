import { describe, expect, it } from 'vitest';
import { listVisualScenarios } from './catalog.js';
import type { Cell, CellGrid } from './contracts/cells.js';
import { formatViewport } from './contracts/geometry.js';
import { mountGalleryScenario } from './gallery/mount.js';
import {
  createFrameGrid,
  SCENARIO_LOCATOR_SHARDS,
  scenarioLocatorShard,
} from './locators/scenario-locators.js';

const BOX_DRAWING = /^[─-╿]$/u;

const painted = (cell: Cell | undefined): boolean =>
  cell !== undefined && cell.background.kind !== 'default';

const borderOffGround = (cell: Cell | undefined): boolean =>
  cell !== undefined && BOX_DRAWING.test(cell.grapheme) && !painted(cell);

/**
 * The rule: a border drawn inside a panel stands on the panel's ground. A run of box-drawing cells
 * on the terminal's default ground with a painted cell on each side of it, in the same row, is a
 * border that cuts a dark ring out of the panel around it.
 */
export function findBordersOffPanelGround(grid: CellGrid): string[] {
  const found: string[] = [];
  grid.cells.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      if (!borderOffGround(row[x])) {
        x += 1;
        continue;
      }
      const start = x;
      while (borderOffGround(row[x])) x += 1;
      if (painted(row[start - 1]) && painted(row[x])) {
        const glyphs = row
          .slice(start, x)
          .map((cell) => cell.grapheme)
          .join('');
        found.push(`row ${y + 1}, cols ${start + 1}-${x}: ${glyphs}`);
      }
    }
  });
  return found;
}

/**
 * Renders every checkpoint of every scenario in `shard` at every viewport the scenario declares,
 * and checks the frame's cells, as the capture writes them, against the rule.
 */
export function describePanelGroundScenarios(shard: number): void {
  const frames = listVisualScenarios()
    .filter((_, index) => scenarioLocatorShard(index) === shard)
    .flatMap((scenario) =>
      scenario.checkpoints.flatMap((checkpoint) =>
        scenario.viewports.map((viewport) => ({
          scenario,
          checkpoint,
          viewport,
          label: `${scenario.id} › ${checkpoint.id} › ${formatViewport(viewport)}`,
        })),
      ),
    );
  describe(`borders inside a panel stand on its ground · shard ${shard} of ${SCENARIO_LOCATOR_SHARDS}`, () => {
    for (const { scenario, checkpoint, viewport, label } of frames) {
      it(label, async () => {
        const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
        try {
          const grid = await createFrameGrid(scenario, viewport, await handle.waitForCheckpoint());
          expect(findBordersOffPanelGround(grid)).toEqual([]);
        } finally {
          await handle.unmount();
        }
      });
    }
  });
}
