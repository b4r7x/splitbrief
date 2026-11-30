import { afterEach, beforeEach, expect, it } from 'vitest';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import type { SkillMeta } from '../../core/skills/types.js';
import { skillsStore } from '../../stores/project/skills.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { ELLIPSIS } from '../../utils/display-text/truncate.js';
import { SkillsPicker } from './skills.js';

const LONG =
  'Use when a Task Brief is drafted or reviewed. Keep every brief to one slice: the files it may touch, the gates it must pass and the evidence it leaves. Split a brief that names two behaviours.';

function skill(id: string, description: string): SkillMeta {
  return { id, name: id, description, path: `/tmp/${id}`, scope: 'global' };
}

/** The text inside the panel's side borders. */
const inner = (line: string): string => {
  const border = /[│|]/u;
  const start = line.search(border);
  const end = Math.max(line.lastIndexOf('│'), line.lastIndexOf('|'));
  return start < 0 || end <= start ? '' : line.slice(start + 1, end).trim();
};

beforeEach(() => resetAllStores());
afterEach(() => resetAllStores());

it.each([
  [60, 18],
  [100, 20],
])(
  'shows the start of a long skill description in the Skills detail block at %i x %i',
  async (cols, rows) => {
    terminalSizeStore.__testReset({ cols, rows, isSmall: false });
    skillsStore.setAvailable([
      skill('brief-discipline', LONG),
      skill('release-notes', 'Write the changelog lines.'),
    ]);
    const ui = renderFeature(<SkillsPicker />);
    await flushEffects();
    const lines = stripAnsiStyles(ui.lastFrame() ?? '')
      .split('\n')
      .map(inner);
    ui.unmount();
    const frame = lines.join('\n');

    expect(frame).toContain('Skills for every seat');
    const item = lines.find((line) => line.includes('brief-discipline'));
    expect(item?.endsWith(ELLIPSIS), frame).toBe(true);

    const rule = lines.findIndex((line) => /^brief-discipline [─-]{3,}$/u.test(line));
    const legend = lines.findIndex((line) => line.includes('esc close'));
    expect(rule, frame).toBeGreaterThan(0);
    const text = lines.slice(rule + 1, legend);
    expect(text.length, frame).toBeGreaterThan(0);
    expect(LONG.startsWith(text[0] ?? ELLIPSIS), frame).toBe(true);
    expect(
      text.every((row) => row !== ''),
      frame,
    ).toBe(true);
    expect(text.at(-1)?.endsWith(ELLIPSIS), frame).toBe(true);
    // The block takes at most a third of the rows the list and the block share.
    expect((legend - rule) * 3, frame).toBeLessThanOrEqual(rows - 9);
  },
);
