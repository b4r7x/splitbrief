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

const text = (frame: string | undefined): string =>
  stripTerminalControls(frame ?? '', { preserveLineBreaks: true });

const solid = (value: string): string => value.replace(/[\s│▌]+/gu, '');

it('review F2 (pre-existing part): a one-row action window shows the whole consequence of Skip brief', async () => {
  const scenario = findVisualScenario('workflow-recovery-long-question-draft');
  const checkpoint = scenario?.checkpoints[0];
  if (scenario === undefined || checkpoint === undefined) throw new Error('No draft halt');
  const handle = await mountGalleryScenario({
    scenario,
    checkpoint,
    viewport: viewport({ cols: 60, rows: 18 }),
  });
  try {
    await handle.waitForCheckpoint();
    handle.stdin.write('\t');
    await flushEffects();
    handle.stdin.write(DOWN);
    await flushEffects();
    handle.stdin.write(DOWN);
    await flushEffects();
    const frame = text(handle.lastFrame());
    const row = frame.split('\n').find((line) => line.includes('Skip brief')) ?? '';
    expect(row, frame).not.toBe('');
    expect(solid(frame), `the action row reads "${row.trim()}"`).toContain(
      solid('undoes brief file changes and ends with nothing built'),
    );
  } finally {
    await handle.unmount();
  }
});
