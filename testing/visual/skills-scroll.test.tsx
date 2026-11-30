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

import { skillsStore } from '../../src/stores/project/skills.js';
import { ELLIPSIS } from '../../src/utils/display-text/truncate.js';
import { stripTerminalControls } from '../../src/utils/display-text/sanitize.js';
import { findVisualScenario } from './catalog.js';
import { viewport } from './contracts/geometry.js';
import { mountGalleryScenario } from './gallery/mount.js';
import { createFrameGrid } from './locators/scenario-locators.js';
import { checkOverlayBottom } from './overlay-bottom-rule.js';
import { checkSkillRows } from './skill-row-rule.js';

afterAll(() => {
  Date.now = realClock.now;
  if (realClock.tz === undefined) delete process.env.TZ;
  else process.env.TZ = realClock.tz;
});

const DOWN = '\u001b[B';
/** The rule row and the three text rows of the detail block at 80x24. */
const DETAIL_ROWS = 4;
/** The rule that heads the detail block: the skill's name, then a divider. */
const RULE_ROW = /^\S.* ─{3,}$/u;

/** The text inside the panel's side borders. */
const inner = (line: string): string =>
  line.slice(line.indexOf('│') + 1, line.lastIndexOf('│')).trim();

it('keeps each skill on one row and the list and its detail block in place while ↓ walks the Skills overlay at 80x24', async () => {
  const scenario = findVisualScenario('overlay-skills-long');
  const checkpoint = scenario?.checkpoints.find(({ id }) => id === 'ready');
  if (scenario === undefined || checkpoint === undefined) throw new Error('No long skills overlay');
  const size = viewport({ cols: 80, rows: 24 });
  const handle = await mountGalleryScenario({ scenario, checkpoint, viewport: size });
  try {
    const lines = () =>
      stripTerminalControls(handle.lastFrame() ?? '', { preserveLineBreaks: true }).split('\n');
    const selected = () => lines().find((line) => line.includes('▌')) ?? '';
    await handle.waitForCheckpoint();
    const skills = skillsStore.get().available;
    const steps = [];
    for (const [index, skill] of skills.entries()) {
      if (index > 0) {
        handle.stdin.write(DOWN);
        await vi.waitFor(() => expect(selected()).toContain(`▌ ${skill.name.slice(0, 12)}`));
      }
      const grid = await createFrameGrid(scenario, size, handle.lastFrame() ?? '');
      const shown = lines();
      const filter = shown.findIndex((line) => inner(line).startsWith('›'));
      steps.push({
        skill,
        shown,
        filter,
        legend: shown.findIndex((line) => line.includes('esc close')),
        rule: shown.findIndex((line) => RULE_ROW.test(inner(line))),
        rows: checkSkillRows(grid.cells, skills),
        bottom: checkOverlayBottom(grid.cells).failures,
      });
    }

    expect(steps.flatMap(({ rows }) => rows.failures)).toEqual([]);
    expect(steps.flatMap(({ bottom }) => bottom)).toEqual([]);
    expect(steps.every(({ rows }) => rows.rows > 0)).toBe(true);
    expect(new Set(steps.map(({ legend }) => legend)).size).toBe(1);
    const described = steps.filter(({ skill }) => skill.description !== '');
    expect(new Set(described.map(({ rule }) => rule)).size).toBe(1);
    expect(described.map(({ legend, rule }) => legend - rule)).toEqual(
      described.map(() => DETAIL_ROWS),
    );
    const [first] = described;
    const top = first?.rule ?? -1;
    const listRows = steps.map(
      ({ shown, filter }) =>
        shown.slice(filter + 2, top).filter((line) => inner(line) !== '').length,
    );
    expect(new Set(listRows).size).toBe(1);

    const text = first?.shown.slice(top + 1, top + DETAIL_ROWS).map(inner) ?? [];
    expect(first?.skill.description.startsWith(text[0] ?? ELLIPSIS)).toBe(true);
    expect(text.at(-1)?.endsWith(ELLIPSIS)).toBe(true);
    // A rule always heads text, so a skill with no description leaves the block's rows blank.
    const bare = steps.find(({ skill }) => skill.description === '');
    expect(bare?.rule).toBe(-1);
    expect(bare?.shown.slice(top, bare.legend).map(inner)).toEqual(['', '', '', '']);
  } finally {
    await handle.unmount();
  }
});
