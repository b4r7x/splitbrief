import { expect, it } from 'vitest';
import { findVisualScenario } from './catalog.js';
import { frameArtifactKey } from './contracts/artifact-identity.js';
import { viewport } from './contracts/geometry.js';
import { mountGalleryScenario, type GalleryCaptureHandle } from './gallery/mount.js';
import { checkListRowEnds } from './list-row-end-rule.js';
import { parseTerminalFrame } from './terminal/parse.js';

const TAB = '\t';
const DOWN = '\u001b[B';
const REASON_ROW = 'Confirm with a reason';
const PAGE_KEY = /\bpg(?:up|dn)\b/u;
/** The bar of the highlight on the Confirm row, once Tab gives the gate the keys. */
const SELECTED_CONFIRM = /▌\s+Confirm · /u;
// One panel row, where Confirm with a reason keeps the whole warning and no readable page.
const SIZES = [viewport({ cols: 65, rows: 8 }), viewport({ cols: 66, rows: 8 })];

async function keyThenFrame(
  handle: GalleryCaptureHandle,
  input: string,
  reached: (frame: string) => boolean,
): Promise<string> {
  handle.stdin.write(input);
  return handle.waitForCheckpoint({ predicate: ({ output }) => reached(output) });
}

it.each(SIZES)(
  'ends the list mark of the selected reason row at the highlight edge in a one-row confirm panel at $cols x $rows',
  async (size) => {
    const catalogued = findVisualScenario('workflow-approval-confirm-over-draft');
    if (catalogued === undefined) throw new Error('no over-draft gate in the catalog');
    const scenario = { ...catalogued, viewports: [size] };
    const [checkpoint] = scenario.checkpoints;
    if (checkpoint === undefined) throw new Error('no over-draft checkpoint');
    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport: size });
    try {
      await handle.waitForCheckpoint({
        predicate: ({ output }) => output.includes('Confirm · ') && PAGE_KEY.test(output),
      });
      await keyThenFrame(handle, TAB, (frame) => SELECTED_CONFIRM.test(frame));
      const ansi = await keyThenFrame(handle, DOWN, (frame) => frame.includes(REASON_ROW));
      const provenance = {
        scenarioId: scenario.id,
        scenarioTitle: scenario.title,
        fixtureVersion: scenario.fixtureVersion,
        checkpointId: checkpoint.id,
        viewport: size,
      };
      const grid = await parseTerminalFrame({
        ansi,
        identity: {
          kind: 'frame',
          key: frameArtifactKey(provenance),
          provenance,
          elementId: null,
          parentFrameKey: null,
        },
        projectRoot: handle.projectRoot ?? process.cwd(),
      });
      const lines = grid.cells.map((row) => row.map((cell) => cell.grapheme).join(''));
      const row = lines.find((line) => line.includes(REASON_ROW)) ?? '';
      expect(
        lines.filter((line) => line.includes('Confirm')),
        lines.join('\n'),
      ).toHaveLength(1);
      expect(row, lines.join('\n')).not.toMatch(PAGE_KEY);
      expect(checkListRowEnds(grid.cells).failures, lines.join('\n')).toEqual([]);
    } finally {
      await handle.unmount();
    }
  },
);
