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

/** The long question halt at 60x18 with a typed correction: the composer holds the keys. */
async function openDraftHalt() {
  const scenario = findVisualScenario('workflow-recovery-long-question-draft');
  const checkpoint = scenario?.checkpoints[0];
  if (scenario === undefined || checkpoint === undefined) throw new Error('No draft halt');
  const handle = await mountGalleryScenario({
    scenario,
    checkpoint,
    viewport: viewport({ cols: 60, rows: 18 }),
  });
  return { handle, first: text(await handle.waitForCheckpoint()) };
}

it('review F1: the composer legend names ↑↓ select only when ↓ moves the action row', async () => {
  const { handle, first } = await openDraftHalt();
  try {
    const legend = first.split('\n').find((row) => row.includes('tab back to the actions')) ?? '';
    expect(legend).not.toBe('');
    expect(first).toMatch(/Try again.*↓ more/u);
    handle.stdin.write(DOWN);
    await flushEffects();
    const moved = text(handle.lastFrame()).includes('Decide for me');
    expect(
      legend.includes('↑↓ select') && !moved,
      `the legend "${legend.trim()}" names ↑↓ select, but ↓ left Try again as the only action row`,
    ).toBe(false);
  } finally {
    await handle.unmount();
  }
});

it('review F2: a one-row action window shows the whole consequence of Decide for me', async () => {
  const { handle } = await openDraftHalt();
  try {
    handle.stdin.write('\t');
    await flushEffects();
    handle.stdin.write(DOWN);
    await flushEffects();
    const frame = text(handle.lastFrame());
    const row = frame.split('\n').find((line) => line.includes('Decide for me')) ?? '';
    expect(row, frame).not.toBe('');
    expect(solid(frame), `the action row reads "${row.trim()}"`).toContain(
      solid('lets the implementer decide'),
    );
  } finally {
    await handle.unmount();
  }
});

it.each(['', ' '])('omits Try again on Enter for a blank draft %j at 60x12', async (draft) => {
  const scenario = findVisualScenario('workflow-recovery-short');
  const checkpoint = scenario?.checkpoints[0];
  if (scenario === undefined || checkpoint === undefined) throw new Error('No short halt');
  const handle = await mountGalleryScenario({
    scenario,
    checkpoint,
    viewport: viewport({ cols: 60, rows: 12 }),
  });
  try {
    await handle.waitForCheckpoint();
    handle.stdin.write('\t');
    await flushEffects();
    if (draft !== '') {
      handle.stdin.write(draft);
      await flushEffects();
    }
    const legend = text(handle.lastFrame())
      .split('\n')
      .find((row) => row.includes('tab back to the actions'));
    expect(legend).toBeDefined();
    handle.stdin.write('\r');
    await flushEffects();
    expect(text(handle.lastFrame())).toContain('Nothing to send');
    expect(legend).not.toContain('⏎ Try again');
  } finally {
    await handle.unmount();
  }
});
