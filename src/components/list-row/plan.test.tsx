import { afterEach, beforeEach, expect, it } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { renderFeature } from '#testing/helpers/ink.js';
import { HelpOverlay } from '../../app/overlays/help.js';
import { CommandPaletteOverlay } from '../../app/overlays/palette.js';
import { overlayRect } from '../../core/navigation/overlay-rect.js';
import type { RuntimeCommandDef } from '../../core/runtime/commands/types.js';
import { glyph } from '../../lib/glyphs.js';
import { configStore } from '../../stores/project/config.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { ELLIPSIS } from '../../utils/display-text/truncate.js';
import { CommandCompletionMenu } from '../composer/completion/command/menu.js';
import { LIST_ROW_GAP, LIST_ROW_LEAD } from './fit.js';
import { type ListLine, markEnd, planListRows, withScrollMark } from './plan.js';

const viewport = { cols: 120, rows: 40 };
const commands: RuntimeCommandDef[] = ['/files', '/recent-project-files'].map((name) => ({
  kind: 'noarg',
  name,
  description: name === '/files' ? 'Browse files' : 'Browse recent files',
  category: 'navigate',
  validScreens: ['home'],
  handler: () => {},
}));

beforeEach(() => {
  configStore.__testReset({ config: makeConfig() });
  terminalSizeStore.__testReset(viewport);
});

afterEach(() => {
  configStore.reset();
  terminalSizeStore.reset();
});

it('uses the same name and description columns in the palette, Help and inline completion', () => {
  const surfaces = {
    palette: <CommandPaletteOverlay commands={commands} onRuntimeCommand={() => {}} />,
    help: <HelpOverlay currentScreen="home" commands={commands} />,
    completion: <CommandCompletionMenu filtered={commands} selectedIndex={0} maxVisible={2} />,
  };
  const columns: Record<string, number> = {};
  for (const [surface, menu] of Object.entries(surfaces)) {
    const ui = renderFeature(menu, viewport);
    try {
      const line = stripAnsiStyles(ui.lastFrame())
        .split('\n')
        .find((row) => row.includes('/files'));
      expect(line, surface).toContain('Browse files');
      if (line !== undefined)
        columns[surface] = line.indexOf('Browse files') - line.indexOf('/files');
    } finally {
      ui.unmount();
    }
  }
  const column = '/recent-project-files'.length + 2;
  expect(columns).toEqual({ palette: column, help: column, completion: column });
});

const SKILL_DESCRIPTIONS = {
  short: 'Check spacing',
  long: 'Keep every Task Brief to one slice: the files it may touch, the gates it must pass, the evidence it leaves for the review',
  empty: '',
  cjk: '端末の幅に合わせて説明を一行に収め残りを省略記号で切る'.repeat(4),
  emoji: '🚀🧪📦🔧'.repeat(20),
};

it.each(
  [60, 80, 120].flatMap((cols) =>
    Object.entries(SKILL_DESCRIPTIONS).map(([kind, description]) => ({ cols, kind, description })),
  ),
)(
  'plans a skill with a $kind description on one row in the Skills overlay at $cols columns',
  ({ cols, kind, description }) => {
    const { innerWidth: width } = overlayRect({ cols, rows: 24, density: 'roomy' });
    const planned = [true, false].map((checked) => {
      const lines = planListRows(
        [
          {
            name: 'Terminal layout',
            description,
            trailing: checked ? glyph('check') : '',
            oneRow: true,
          },
          { name: 'Release checks', description: 'Check gates', trailing: '', oneRow: true },
        ],
        { width },
      );
      expect(lines.map(({ row }) => row)).toEqual([0, 1]);
      const [line] = lines;
      if (line === undefined) throw new Error('no line planned');
      expect(line.cells + markEnd(line)).toBeLessThanOrEqual(width);
      return line;
    });
    const slack = (line: ListLine) => width - line.cells - markEnd(line);
    for (const line of planned) {
      const shown = line.description.trimStart();
      if (kind === 'short' || kind === 'empty') {
        expect(shown).toBe(description);
        continue;
      }
      expect(shown.endsWith(ELLIPSIS)).toBe(true);
      const kept = shown.slice(0, -ELLIPSIS.length);
      expect(kept.isWellFormed()).toBe(true);
      expect(description.startsWith(kept)).toBe(true);
      expect(slack(line)).toBeLessThanOrEqual(1);
    }
    // The check and its gap take three cells, so one of the two cuts meets a wide character that
    // does not fit and leaves its last cell blank.
    if (kind === 'cjk' || kind === 'emoji') {
      expect(planned.map(slack).toSorted()).toEqual([0, 1]);
    }
  },
);

it.each([60, 80, 120])(
  'keeps a skill description that fills its row whole at %i columns',
  (cols) => {
    const { innerWidth: width } = overlayRect({ cols, rows: 24, density: 'roomy' });
    const name = 'Terminal layout';
    const description = 'x'.repeat(width - LIST_ROW_LEAD - name.length - LIST_ROW_GAP);
    const [line] = planListRows([{ name, description, trailing: '', oneRow: true }], { width });

    expect(line?.description.trimStart()).toBe(description);
    expect(line?.cells).toBe(width);
  },
);

it.each(Array.from({ length: 33 }, (_, index) => 8 + index))(
  'keeps skill rows inside a frame of %i cells, with no description where none of its text fits',
  (width) => {
    for (const scrollGutter of [false, true]) {
      const lines = planListRows(
        [
          { name: 'brief-discipline', description: SKILL_DESCRIPTIONS.long, trailing: 'attached' },
          { name: 'agents-root', description: SKILL_DESCRIPTIONS.long, trailing: glyph('check') },
          { name: 'splitbrief-add-feature', description: SKILL_DESCRIPTIONS.long },
        ].map((row) => ({ ...row, oneRow: true })),
        { width, end: !scrollGutter },
      );

      expect(lines.map(({ row }) => row)).toEqual([0, 1, 2]);
      for (const line of lines) {
        const at = `row ${line.row}, scroll gutter ${scrollGutter}`;
        expect(line.cells + markEnd(line), at).toBeLessThanOrEqual(width);
        expect(line.description.trim(), at).not.toBe(ELLIPSIS);
      }
    }
  },
);

it.each([
  [28, 'Needs sign-in  ↑↓ more'],
  [23, 'Needs sign-in  ↑↓'],
])('keeps a status on its own row whole beside a mark that fills %i cells', (width, shown) => {
  const status = planListRows(
    [{ name: 'PLAN      Claude Code', wrapName: true, trailing: 'Needs sign-in' }],
    { width },
  ).at(-1);

  expect(status?.name).toBe('');
  expect(status && withScrollMark(status, 'both', width, false).trailing).toBe(shown);
});

it('puts a description under its name when fewer than twenty cells remain beside it', () => {
  const narrow = { cols: 28, rows: 18 };
  terminalSizeStore.__testReset(narrow);
  const ui = renderFeature(
    <CommandCompletionMenu filtered={commands.slice(0, 1)} selectedIndex={0} maxVisible={3} />,
    narrow,
  );
  try {
    const lines = stripAnsiStyles(ui.lastFrame()).split('\n');
    const nameRow = lines.findIndex((line) => line.includes('/files'));
    expect(nameRow).toBeGreaterThanOrEqual(0);
    const nameColumn = lines[nameRow]?.indexOf('/files');
    expect(lines[nameRow + 1]?.indexOf('Browse files')).toBe(nameColumn);
  } finally {
    ui.unmount();
  }
});
