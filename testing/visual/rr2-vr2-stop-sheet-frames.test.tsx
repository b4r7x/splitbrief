import { afterAll, expect, it, vi } from 'vitest';

// The fixtures read the clock and the zone when they load, so both are pinned before they load.
const realClock = await vi.hoisted(async () => {
  const { FIXED_CLOCK } = await import('./gallery/environment.js');
  const saved = { now: Date.now, tz: process.env.TZ };
  const pinned = Date.parse(FIXED_CLOCK);
  process.env.TZ = 'UTC';
  Date.now = () => pinned;
  return saved;
});

import { stripTerminalControls } from '../../src/utils/display-text/sanitize.js';
import { findVisualScenario } from './catalog.js';
import { viewport } from './contracts/geometry.js';
import { mountGalleryScenario } from './gallery/mount.js';
import { flushEffects } from '#testing/helpers/ink.js';

afterAll(() => {
  Date.now = realClock.now;
  if (realClock.tz === undefined) delete process.env.TZ;
  else process.env.TZ = realClock.tz;
});

const plain = (frame: string): string[] =>
  stripTerminalControls(frame, { preserveLineBreaks: true }).split('\n');

function transcriptRows(frame: string): number {
  const lines = plain(frame);
  const above = lines.findIndex((row) => /\b\d+ lines? above\b/u.test(row));
  const divider = lines.findIndex((row) => /^─+$/u.test(row));
  expect(above, frame).toBeGreaterThanOrEqual(0);
  expect(divider, frame).toBeGreaterThan(above);
  return divider - above - 1;
}

it.each([
  {
    menu: 'stop sheet',
    scenarioId: 'workflow-stop-sheet-short',
    initial: /▌ Stop now/u,
    nextActions: [/▌ Pause after this brief/u, /▌ End run/u],
  },
  {
    menu: 'result menu',
    scenarioId: 'workflow-ready-to-apply',
    initial: /▌ Apply/u,
    nextActions: [/▌ Show diff/u, /▌ Discard/u],
  },
])(
  'keeps the transcript row count while ↓ moves through the $menu at 60x12',
  async ({ scenarioId, initial, nextActions }) => {
    const scenario = findVisualScenario(scenarioId);
    const checkpoint = scenario?.checkpoints[0];
    if (scenario === undefined || checkpoint === undefined)
      throw new Error(`Missing ${scenarioId}`);
    const handle = await mountGalleryScenario({
      scenario,
      checkpoint,
      viewport: viewport({ cols: 60, rows: 12 }),
    });
    try {
      await handle.waitForCheckpoint();
      const frame = () => handle.lastFrame() ?? '';
      expect(plain(frame()).join('\n')).toMatch(initial);
      const initialCount = transcriptRows(frame());
      const counts = [initialCount];
      for (const action of nextActions) {
        handle.stdin.write('\u001B[B');
        await vi.waitFor(async () => {
          await flushEffects();
          expect(plain(frame()).join('\n')).toMatch(action);
        });
        counts.push(transcriptRows(frame()));
      }
      expect(counts).toEqual(Array<number>(counts.length).fill(initialCount));
    } finally {
      await handle.unmount();
    }
  },
);

it('review rr2-vr2 F1: moving the stop selection at 60x12 never paints a frame without the run header', async () => {
  const scenario = findVisualScenario('workflow-stop-sheet-short');
  const checkpoint = scenario?.checkpoints[0];
  if (scenario === undefined || checkpoint === undefined) throw new Error('No short stop sheet');
  const handle = await mountGalleryScenario({
    scenario,
    checkpoint,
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
