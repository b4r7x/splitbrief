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
import { ruleRows } from '#testing/helpers/rule-rows.js';

afterAll(() => {
  Date.now = realClock.now;
  if (realClock.tz === undefined) delete process.env.TZ;
  else process.env.TZ = realClock.tz;
});

const solid = (value: string): string => value.replace(/[\s│▌█]+/gu, '');

/** The sheet rows: under the last rule, above the composer box. */
function sheetRows(frame: string, cols: number): string[] {
  const lines = stripTerminalControls(frame, { preserveLineBreaks: true }).split('\n');
  const rule = ruleRows(lines, cols).at(-1);
  if (rule === undefined) throw new Error(`No rule over the sheet:\n${lines.join('\n')}`);
  const composer = lines.findIndex((line, index) => index > rule && /^\s*╭/u.test(line));
  return lines.slice(rule + 1, composer);
}

it('the 40x12 stop sheet never cuts the selected action or hides actions without a mark', async () => {
  const scenario = findVisualScenario('workflow-stop-sheet-short');
  const checkpoint = scenario?.checkpoints[0];
  if (scenario === undefined || checkpoint === undefined) throw new Error('No short stop sheet');
  const handle = await mountGalleryScenario({
    scenario,
    checkpoint,
    viewport: viewport({ cols: 40, rows: 12 }),
  });
  try {
    const rows = sheetRows(await handle.waitForCheckpoint(), 40);
    const shown = solid(rows.join(''));
    const marked = rows.some((row) => /[↑↓] more/u.test(row));
    expect(rows.join('\n')).toMatch(/▌ Stop now/u);
    expect(
      shown.includes(solid('End run')) || marked,
      `End run is hidden and no ↓ more names it:\n${rows.join('\n')}`,
    ).toBe(true);
    expect(
      shown.includes(solid('stop execution; keep partial changes')) || marked,
      `the selected Stop now loses words with no mark:\n${rows.join('\n')}`,
    ).toBe(true);
  } finally {
    await handle.unmount();
  }
});

it.each([
  { rows: 11, consequence: /stop execution;\s+keep\s+partial\s+changes/u, clipped: false },
  { rows: 10, consequence: /…$/u, clipped: true },
])('fits Stop now and its mark at 40x$rows', async ({ rows, consequence, clipped }) => {
  const catalogued = findVisualScenario('workflow-stop-sheet-short');
  const checkpoint = catalogued?.checkpoints[0];
  if (catalogued === undefined || checkpoint === undefined) throw new Error('No short stop sheet');
  const size = viewport({ cols: 40, rows });
  // The fit is read on both sides of the cut, and the catalog renders only the cut side.
  const scenario = { ...catalogued, viewports: [size] };
  const handle = await mountGalleryScenario({ scenario, checkpoint, viewport: size });
  try {
    const sheet = sheetRows(await handle.waitForCheckpoint(), 40);
    const action = sheet
      .filter((line) => !line.includes('↓ more'))
      .map((line) => line.replace(/[│█░]+\s*$/u, '').trim())
      .join(' ')
      .trim();
    expect(action).toMatch(/▌ Stop now/u);
    expect(action, sheet.join('\n')).toMatch(consequence);
    expect(action.endsWith('…')).toBe(clipped);
    expect(sheet.at(-1)).toContain('↓ more');
  } finally {
    await handle.unmount();
  }
});

it('keeps all three result actions and their consequences at 60x12', async () => {
  const scenario = findVisualScenario('workflow-ready-to-apply');
  const checkpoint = scenario?.checkpoints[0];
  if (scenario === undefined || checkpoint === undefined) throw new Error('No result menu');
  const handle = await mountGalleryScenario({
    scenario,
    checkpoint,
    viewport: viewport({ cols: 60, rows: 12 }),
  });
  try {
    const rows = sheetRows(await handle.waitForCheckpoint(), 60);
    const menu = solid(rows.join(''));
    expect(menu).toContain(solid('write the run’s changes into your checkout; close the run'));
    expect(menu).toContain(solid('Show diff open the run’s changes as a patch'));
    expect(menu).toContain(solid('Discard close the run; save its changes in run.patch'));
    expect(menu).not.toContain('…');
  } finally {
    await handle.unmount();
  }
});
