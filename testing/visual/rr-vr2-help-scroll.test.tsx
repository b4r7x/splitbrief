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

import { flushEffects } from '#testing/helpers/ink.js';
import { stripTerminalControls } from '../../src/utils/display-text/sanitize.js';
import { findVisualScenario } from './catalog.js';
import { viewport } from './contracts/geometry.js';
import { mountGalleryScenario } from './gallery/mount.js';

afterAll(() => {
  Date.now = realClock.now;
  if (realClock.tz === undefined) delete process.env.TZ;
  else process.env.TZ = realClock.tz;
});

const DOWN = '\u001b[B';

it('review rr-vr2 F2: each ↓ in /help at 60x18 scrolls the list until its end', async () => {
  const scenario = findVisualScenario('overlay-help');
  const checkpoint = scenario?.checkpoints.find(({ id }) => id === 'ready');
  if (scenario === undefined || checkpoint === undefined) throw new Error('No help overlay');
  const handle = await mountGalleryScenario({
    scenario,
    checkpoint,
    viewport: viewport({ cols: 60, rows: 18 }),
  });
  try {
    const frame = () =>
      stripTerminalControls(handle.lastFrame() ?? '', { preserveLineBreaks: true });
    await handle.waitForCheckpoint();
    let before = frame();
    const moved: boolean[] = [];
    for (let press = 0; press < 60; press++) {
      handle.stdin.write(DOWN);
      await flushEffects();
      const after = frame();
      moved.push(after !== before);
      before = after;
    }
    const first = moved.indexOf(true);
    const last = moved.lastIndexOf(true);
    const dead = moved
      .map((changed, index) => (index > first && index < last && !changed ? index + 1 : 0))
      .filter((press) => press > 0);
    expect(first, 'no ↓ press scrolled /help').toBeGreaterThanOrEqual(0);
    expect(dead, `↓ presses that left /help unchanged mid-list: ${dead.join(', ')}`).toEqual([]);
  } finally {
    await handle.unmount();
  }
});
