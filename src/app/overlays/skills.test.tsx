import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushEffects, renderFeature, tick } from '#testing/helpers/ink.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { collectClickableZones } from '#testing/helpers/mouse-zones.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { _resetMouseZones } from '../../lib/terminal/mouse-zones.js';
import type { SkillMeta } from '../../core/skills/types.js';
import { skillsStore } from '../../stores/project/skills.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { glyph } from '../../lib/glyphs.js';
import { SkillsPicker } from './skills.js';

const PAGE_DOWN = '\u001b[6~';
const HOME = '\u001b[H';
const END = '\u001b[F';
const ARROW_DOWN = '\u001b[B';
const SPACE = ' ';
const ENTER = '\r';
const CTRL_A = '\u001b[97;5u';
const BACKSPACE = '\u007f';

function skill(id: string, scope: SkillMeta['scope'] = 'global'): SkillMeta {
  return {
    id,
    name: id,
    description: `${id} description`,
    path: `/tmp/${id}`,
    scope,
  };
}

describe('SkillsPicker', () => {
  beforeEach(() => {
    resetAllStores();
    terminalSizeStore.__testReset({ cols: 100, rows: 28, isSmall: false });
  });

  afterEach(() => {
    resetAllStores();
  });

  it.each([
    {
      state: 'a confirmed skill reappears during discovery',
      initiallyAvailable: ['alpha', 'charlie'],
      confirmed: ['alpha', 'bravo'],
    },
    {
      state: 'confirmed priority differs from display order',
      initiallyAvailable: ['alpha', 'bravo', 'charlie'],
      confirmed: ['bravo', 'alpha'],
    },
  ])('keeps the confirmed selection when adding a skill and $state', async (test) => {
    const { initiallyAvailable, confirmed } = test;
    skillsStore.setAvailable(initiallyAvailable.map((id) => skill(id)));
    skillsStore.restoreSelected(confirmed);
    const ui = renderFeature(<SkillsPicker />);
    try {
      await flushEffects();
      skillsStore.setAvailable(['alpha', 'bravo', 'charlie'].map((id) => skill(id)));
      const frame = () => stripAnsiStyles(ui.lastFrame() ?? '');
      await vi.waitFor(() => expect(frame()).toContain('bravo'));
      const bravo = frame()
        .split('\n')
        .find((line) => line.includes('bravo'));
      await flushEffects();
      ui.stdin.write(END);
      await vi.waitFor(() => expect(frame()).toContain('space toggle'));
      await flushEffects();
      ui.stdin.write(SPACE);
      await vi.waitFor(() => {
        const charlie = frame()
          .split('\n')
          .find((line) => line.includes('charlie'));
        expect(charlie?.includes(glyph('check'))).toBe(true);
      });
      await flushEffects();
      ui.stdin.write(ENTER);
      await vi.waitFor(() => expect(skillsStore.get().selectionRevision).toBe(1));
      expect({
        bravoChecked: bravo?.includes(glyph('check')),
        confirmed: [...skillsStore.get().selected],
      }).toEqual({ bravoChecked: true, confirmed: [...confirmed, 'charlie'] });
    } finally {
      ui.unmount();
    }
  });

  it('clears unavailable selections when Ctrl+A clears the unfiltered picker', async () => {
    const alpha = skill('alpha');
    const bravo = skill('bravo');
    skillsStore.setAvailable([alpha]);
    skillsStore.restoreSelected([alpha.id, bravo.id]);
    const ui = renderFeature(<SkillsPicker />);
    const frame = () => stripAnsiStyles(ui.lastFrame() ?? '');
    const press = async (keys: string, visible: string) => {
      await flushEffects();
      ui.stdin.write(keys);
      await vi.waitFor(() => expect(frame()).toContain(visible));
    };
    try {
      await press('a', `${glyph('prompt')} a`);
      await press(CTRL_A, '0 selected');
      await press(END, 'space toggle');
      await press(SPACE, '1 selected');
      skillsStore.setAvailable([alpha, bravo]);
      await vi.waitFor(() => expect(frame()).toContain('2 selected'));

      skillsStore.setAvailable([alpha]);
      await vi.waitFor(() => expect(frame()).toContain('1 selected'));
      await press(BACKSPACE, 'Type to filter');
      await press(CTRL_A, '0 selected');
      await flushEffects();
      ui.stdin.write(ENTER);
      await vi.waitFor(() => expect(skillsStore.get().selectionRevision).toBe(1));
      expect(skillsStore.selectedForRun(skillsStore.get(), 'continue')).toEqual({ ids: [] });
    } finally {
      ui.unmount();
    }
  });

  it('shows one project skill folder and only the close key when no skills exist', async () => {
    const ui = renderFeature(<SkillsPicker />);
    try {
      await flushEffects();
      const frame = stripAnsiStyles(ui.lastFrame());
      expect(frame).toContain('No skills');
      expect(frame).toContain('.splitbrief/skills');
      expect(frame.match(/\.splitbrief\/skills/gu)).toHaveLength(1);
      expect(frame).not.toMatch(
        /\.claude\/skills|No matching skills|↑↓ select|ctrl\+a all|⏎ confirm/iu,
      );
      expect(frame).toMatch(/esc close/iu);
    } finally {
      ui.unmount();
    }
  });

  it('toggles the highlighted skill after PageDown navigation', async () => {
    const skills = Array.from({ length: 8 }, (_, i) => skill(`skill-${i}`));
    skillsStore.setAvailable(skills);

    const ui = renderFeature(<SkillsPicker />);
    await flushEffects();

    ui.stdin.write(PAGE_DOWN);
    // The hint flips to 'space toggle' in the same commit that moves the cursor,
    // so waiting on it guarantees Space acts on the post-PageDown cursor row.
    await vi.waitFor(() => expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('space toggle'));
    await flushEffects();
    ui.stdin.write(SPACE);
    await vi.waitFor(() =>
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Skills for every seat · 1 selected'),
    );

    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => expect([...skillsStore.get().selected]).toEqual(['skill-7']));
    ui.unmount();
  });

  it('right-aligns the selected marker on a selected description row at the row edge', async () => {
    skillsStore.setAvailable([skill('alpha'), skill('bravo')]);

    const ui = renderFeature(<SkillsPicker />);
    await flushEffects();
    ui.stdin.write(ARROW_DOWN);
    await flushEffects();
    ui.stdin.write(SPACE);
    await tick(20);

    const selectedLine = stripAnsiStyles(ui.lastFrame() ?? '')
      .split('\n')
      .find((line) => line.includes('bravo'));
    expect(selectedLine).toBeDefined();
    // The selected marker right-aligns to the inner content edge; the restored OverlayPanel frame (border +
    // padding) now sits to its right, so strip that trailing chrome before the edge check.
    expect((selectedLine ?? '').replace(/[\s|│]+$/u, '').endsWith(glyph('check'))).toBe(true);
    ui.unmount();
  });

  it('keeps Down then Space toggling the highlighted skill', async () => {
    skillsStore.setAvailable([skill('alpha'), skill('bravo')]);

    const ui = renderFeature(<SkillsPicker />);
    await flushEffects();

    ui.stdin.write(ARROW_DOWN);
    await flushEffects();
    ui.stdin.write(SPACE);
    await vi.waitFor(() =>
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Skills for every seat · 1 selected'),
    );
    await flushEffects();
    ui.stdin.write(ENTER);
    await flushEffects();

    expect([...skillsStore.get().selected]).toEqual(['bravo']);
    ui.unmount();
  });

  it.each([
    { cols: 60, rows: 18 },
    { cols: 80, rows: 24 },
    { cols: 120, rows: 40 },
  ])('shows every skill when the group fits at $cols×$rows', async (viewport) => {
    terminalSizeStore.__testReset(viewport);
    const skills = Array.from({ length: viewport.rows - 10 }, (_, i) => ({
      ...skill(`skill-${i}`),
      description: '',
    }));
    skillsStore.setAvailable(skills);

    const ui = renderFeature(<SkillsPicker />, viewport);
    await flushEffects();

    const frame = ui.lastFrame();
    for (const item of skills) {
      expect(frame).toContain(item.name);
    }
    expect(frame).not.toContain('more');
    ui.unmount();
  });

  it('renders both skill sections within the terminal row budget', async () => {
    const terminalRows = 18;
    terminalSizeStore.__testReset({ cols: 100, rows: terminalRows, isSmall: false });
    skillsStore.setAvailable([
      skill('project-alpha', 'project'),
      skill('project-bravo', 'project'),
      skill('global-charlie', 'global'),
    ]);

    const ui = renderFeature(<SkillsPicker />);
    await tick(20);

    const frame = ui.lastFrame() ?? '';
    expect(frame.split('\n').length).toBeLessThanOrEqual(terminalRows);
    for (const label of ['Project', 'Global', 'project-alpha', 'project-bravo', 'global-charlie']) {
      expect(frame).toContain(label);
    }
    expect(frame).not.toContain('more');
    ui.unmount();
  });

  it('keeps rows=6 in a compact filter state when no list rows fit', async () => {
    const terminalRows = 6;
    terminalSizeStore.__testReset({ cols: 80, rows: terminalRows, isSmall: true });
    skillsStore.setAvailable([skill('alpha', 'project')]);

    const ui = renderFeature(<SkillsPicker />);
    await flushEffects();

    ui.stdin.write('alpha-filter');
    await tick(20);

    const frame = ui.lastFrame() ?? '';
    expect(frame.split('\n').length).toBeLessThanOrEqual(terminalRows);
    expect(stripAnsiStyles(frame)).toContain('Skills for every seat · 0 selected');
    expect(frame).toContain('alpha-filter');
    expect(frame).toContain('⏎ confirm');
    expect(frame).not.toContain('No matching skills');
    expect(frame).not.toContain('╭');
    expect(frame).not.toContain('╰');
    ui.unmount();
  });

  it('sanitizes terminal controls in skill labels and descriptions', async () => {
    skillsStore.setAvailable([
      {
        id: 'unsafe',
        name: 'alpha\u001b[31m\nbeta',
        description: 'safe\u0007\u001b]0;owned\u0007desc\u001b[2K',
        path: '/tmp/unsafe',
        scope: 'global',
      },
    ]);

    const ui = renderFeature(<SkillsPicker />);
    await tick(20);

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('alpha beta');
    expect(frame).toContain('safedesc');
    expect(frame).not.toContain('owned');
    expect(frame).not.toContain('\u001b');
    expect(frame).not.toContain('\u0007');
    ui.unmount();
  });

  it('renders the description column at the default terminal width', async () => {
    skillsStore.setAvailable([{ ...skill('alpha'), description: 'formats frontmatter' }]);

    const ui = renderFeature(<SkillsPicker />);
    await tick(20);

    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('formats frontmatter');
    ui.unmount();
  });

  it('treats Home and End as navigation before Space toggles', async () => {
    const skills = Array.from({ length: 4 }, (_, i) => skill(`skill-${i}`));
    skillsStore.setAvailable(skills);

    const ui = renderFeature(<SkillsPicker />);
    await flushEffects();

    ui.stdin.write(END);
    await flushEffects();
    ui.stdin.write(SPACE);
    await flushEffects();
    ui.stdin.write(HOME);
    await flushEffects();
    ui.stdin.write(SPACE);
    await flushEffects();
    ui.stdin.write(ENTER);
    await flushEffects();

    expect([...skillsStore.get().selected].sort()).toEqual(['skill-0', 'skill-3']);
    ui.unmount();
  });

  it('reserves the checkbox column instead of rendering legacy [x]/[ ] markers', async () => {
    skillsStore.setAvailable([skill('alpha'), skill('bravo')]);

    const ui = renderFeature(<SkillsPicker />);
    await flushEffects();

    ui.stdin.write(ARROW_DOWN);
    await flushEffects();
    ui.stdin.write(SPACE);
    await tick(20);

    const frame = ui.lastFrame() ?? '';
    expect(frame).not.toContain('[x]');
    expect(frame).not.toContain('[ ]');
    ui.unmount();
  });

  it('keeps the selected marker visible when a description fills the row at cols 120', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 28, isSmall: false });
    const long = { ...skill('bravo'), description: 'b'.repeat(300) };
    skillsStore.setAvailable([skill('alpha'), long]);

    const ui = renderFeature(<SkillsPicker />);
    await flushEffects();
    ui.stdin.write(ARROW_DOWN);
    await flushEffects();
    ui.stdin.write(SPACE);
    await tick(20);

    const selectedLine = stripAnsiStyles(ui.lastFrame() ?? '')
      .split('\n')
      .find((line) => line.includes('bravo'));
    expect(selectedLine).toBeDefined();
    expect((selectedLine ?? '').replace(/[\s|│]+$/u, '').endsWith(glyph('check'))).toBe(true);
    ui.unmount();
  });

  it('sizes the panel at roomy density rather than wide', async () => {
    terminalSizeStore.__testReset({ cols: 160, rows: 40, isSmall: false });
    skillsStore.setAvailable([skill('alpha'), skill('bravo')]);

    const ui = renderFeature(<SkillsPicker />);
    await tick(20);

    const widest = Math.max(
      ...stripAnsiStyles(ui.lastFrame() ?? '')
        .split('\n')
        .map((line) => line.trim().length),
    );
    expect(widest).toBeLessThanOrEqual(96);
    expect(widest).toBeGreaterThan(76);
    ui.unmount();
  });

  it('keeps the empty state inside the panel at the 60x18 floor', async () => {
    terminalSizeStore.__testReset({ cols: 60, rows: 18, isSmall: true });
    skillsStore.setAvailable([]);

    const ui = renderFeature(<SkillsPicker />);
    await tick(20);

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    const lines = frame.trim().split('\n');
    expect(lines.length).toBeLessThanOrEqual(18);
    const isPanelEdge = (line: string | undefined) =>
      line !== undefined && line.trim().length > 0 && /^[\s+\-─╭╮╰╯]+$/u.test(line);
    expect(isPanelEdge(lines[0])).toBe(true);
    expect(isPanelEdge(lines[lines.length - 1])).toBe(true);
    expect(frame).toContain('Skills for every seat');
    expect(frame).toContain('esc close');
    expect(frame).toContain('No skills found');
    ui.unmount();
  });

  it('sheds whole legend keys instead of cutting one at 40 columns', async () => {
    terminalSizeStore.__testReset({ cols: 40, rows: 24, isSmall: true });
    skillsStore.setAvailable([skill('alpha')]);

    const ui = renderFeature(<SkillsPicker />, { cols: 40, rows: 24 });
    await tick(20);

    const hintRow = stripAnsiStyles(ui.lastFrame() ?? '')
      .split('\n')
      .find((line) => line.includes('↑↓ select'))
      ?.replace(/[│|]/gu, '')
      .trim();
    expect(hintRow).toBe('↑↓ select · ctrl+a all');
    ui.unmount();
  });

  it('gives the whole row to the name when the description column is hidden at 60 columns', async () => {
    terminalSizeStore.__testReset({ cols: 60, rows: 18, isSmall: true });
    skillsStore.setAvailable([{ ...skill('terminal'), name: 'Terminal layout' }]);

    const ui = renderFeature(<SkillsPicker />, { cols: 60, rows: 18 });
    await tick(20);

    const row = stripAnsiStyles(ui.lastFrame() ?? '')
      .split('\n')
      .find((line) => line.includes('Terminal'));
    expect(row).toContain('Terminal layout');
    expect(row).not.toContain('…');
    ui.unmount();
  });

  it('lists project skills before global skills under their section headers', async () => {
    skillsStore.setAvailable([skill('gamma', 'global'), skill('delta', 'project')]);

    const ui = renderFeature(<SkillsPicker />);
    await tick(20);

    const lines = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
    const lineOf = (needle: string) => lines.findIndex((line) => line.includes(needle));
    expect(lineOf('Project')).toBeGreaterThanOrEqual(0);
    expect(lineOf('Project')).toBeLessThan(lineOf('delta'));
    expect(lineOf('delta')).toBeLessThan(lineOf('Global'));
    expect(lineOf('Global')).toBeLessThan(lineOf('gamma'));
    ui.unmount();
  });

  it('filters across name and description', async () => {
    skillsStore.setAvailable([
      { ...skill('alpha'), description: 'formats yaml frontmatter' },
      { ...skill('bravo'), description: 'unrelated helper' },
    ]);

    const ui = renderFeature(<SkillsPicker />);
    await flushEffects();

    ui.stdin.write('frontmatter');
    await tick(20);

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('alpha');
    expect(frame).not.toContain('bravo');
    expect(frame).not.toContain('No matching skills');
    ui.unmount();
  });

  it('appends Space to the query instead of toggling while typing', async () => {
    skillsStore.setAvailable([skill('alpha'), skill('bravo')]);

    const ui = renderFeature(<SkillsPicker />);
    await flushEffects();

    ui.stdin.write('a');
    await flushEffects();
    ui.stdin.write(SPACE);
    await tick(20);

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('a ');
    expect(frame).toContain('No matching skills');
    expect(frame).not.toContain('alpha');
    expect(frame).not.toContain('bravo');
    expect(frame).toContain('Skills for every seat · 0 selected');
    ui.unmount();
  });
});

describe('SkillsPicker row activation', () => {
  beforeEach(() => {
    resetAllStores();
    _resetMouseZones();
    terminalSizeStore.__testReset({ cols: 100, rows: 28, isSmall: false });
  });

  afterEach(() => {
    resetAllStores();
    _resetMouseZones();
  });

  it('confirms the click-toggled selection on Enter', async () => {
    skillsStore.setAvailable([skill('alpha', 'project'), skill('bravo', 'project')]);

    const ui = renderFeature(<SkillsPicker />);
    await tick(20);

    const zones = collectClickableZones({ cols: 100, rows: 28 });
    zones.get('list-row:bravo')?.();
    await vi.waitFor(() =>
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Skills for every seat · 1 selected'),
    );
    expect(skillsStore.get().selected.size).toBe(0);

    await flushEffects();
    ui.stdin.write(ENTER);
    await flushEffects();

    expect([...skillsStore.get().selected]).toEqual(['bravo']);
    ui.unmount();
  });
});
