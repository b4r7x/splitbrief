import { expect, it, vi } from 'vitest';
import { stripTerminalControls } from '../../../src/utils/display-text/sanitize.js';
import { findVisualScenario } from '../../visual/catalog.js';
import { viewport } from '../../visual/contracts/geometry.js';
import { mountGalleryScenario } from '../../visual/gallery/mount.js';
import { requireCheckpoint } from '../../visual/locators/scenario-locators.js';
import { flushEffects } from '#testing/helpers/ink.js';

const plain = (frame: string): string[] =>
  stripTerminalControls(frame, { preserveLineBreaks: true }).split('\n');

it('review rr2-vr2 F1: ↓ in the 60x12 stop sheet keeps the run header on every painted frame', async () => {
  const scenario = findVisualScenario('workflow-stop-sheet-short');
  if (scenario === undefined) throw new Error('Missing short stop sheet scenario.');
  const handle = await mountGalleryScenario({
    scenario,
    checkpoint: requireCheckpoint(scenario),
    viewport: viewport({ cols: 60, rows: 12 }),
  });
  try {
    const header = plain(await handle.waitForCheckpoint())[0] ?? '';
    expect(header).toMatch(/PLAN claude/u);
    const start = handle.frameHistory().length;
    handle.stdin.write('\u001B[B');
    await vi.waitFor(
      async () => {
        await flushEffects();
        expect(plain(handle.lastFrame() ?? '').join('\n')).toMatch(/▌ Pause after this brief/u);
      },
      { timeout: 5_000 },
    );
    const headless = handle
      .frameHistory()
      .slice(start)
      .map(plain)
      .filter((lines) => !(lines[0] ?? '').includes('PLAN claude'))
      .map((lines) => lines.join('\n'));
    expect(headless, 'frames painted after ↓ with the run header pushed off the screen').toEqual(
      [],
    );
  } finally {
    await handle.unmount();
  }
});
