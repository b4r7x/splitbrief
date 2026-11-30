import chalk from 'chalk';
import { defaultTheme } from '../../../theme.js';
import { Box, Text } from 'ink';
import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it } from 'vitest';
import type { RuntimeCommandDef } from '../../../../core/runtime/commands/types.js';
import { terminalSizeStore } from '../../../../stores/ui/terminal-size.js';
import { CommandCompletionMenu, type CommandCompletionRow } from './menu.js';
import { glyph } from '../../../../lib/glyphs.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';

const COMMANDS: CommandCompletionRow[] = [
  { name: '/help', description: 'Show help overlay', trailing: 'Ctrl+/' },
  { name: '/palette', description: 'Open command palette' },
  { name: '/skills', description: 'Select planner skills [Ctrl+S]' },
];

const LONG_HINT_COMMANDS: CommandCompletionRow[] = [
  {
    name: '/help',
    description: 'Show help overlay with enough detail to pressure the hint column',
    trailing: 'Ctrl+/',
  },
];

const SCROLLED_COMMANDS: CommandCompletionRow[] = [
  {
    name: '/hidden-command-with-a-very-long-name',
    description: 'The whole list sizes the name column, capped, not the visible slice',
  },
  { name: '/run', description: 'Run focused task', trailing: 'Ctrl+R' },
  {
    name: '/test',
    description: 'Run target tests with enough detail to pressure the row',
    trailing: 'Ctrl+T',
  },
  { name: '/ship', description: 'Prepare review handoff', trailing: 'Ctrl+S' },
];

// The shape `/skills <id>` really produces: ids longer than the 18-cell cap, descriptions that
// overflow any window and stay on one row, one pseudo-entry whose name differs from its id, and a
// tail of short ids.
const LONG_SKILL_DESCRIPTION =
  'Sprites, tilemaps, physics, camera, input and the game loop, with the pitfalls each one hides';

const SKILL_ROWS: CommandCompletionRow[] = [
  { name: 'splitbrief-add-feature', description: LONG_SKILL_DESCRIPTION },
  { name: 'splitbrief-implement-spec', description: LONG_SKILL_DESCRIPTION },
  { name: '2d-games', description: LONG_SKILL_DESCRIPTION },
  { name: 'agents-root', description: 'AGENTS.md — Root agent instructions' },
  { name: 'splitbrief-docs-sync', description: LONG_SKILL_DESCRIPTION },
  { name: 'ai-agents-architect', description: LONG_SKILL_DESCRIPTION },
  { name: 'frontend-design', description: LONG_SKILL_DESCRIPTION },
  { name: 'web-performance-optimization', description: LONG_SKILL_DESCRIPTION },
  { name: '3d-games', description: LONG_SKILL_DESCRIPTION },
  { name: 'react-guard', description: LONG_SKILL_DESCRIPTION },
  { name: 'hono', description: LONG_SKILL_DESCRIPTION },
  { name: 'typescript', description: LONG_SKILL_DESCRIPTION },
].map((row) => ({ ...row, oneRow: true }));

const FUZZY_COMMAND: RuntimeCommandDef = {
  kind: 'noarg',
  name: '/help',
  label: 'Help',
  description: 'Show help overlay',
  category: 'navigate',
  validScreens: ['home'],
  handler: () => {},
};

function panelLines(frame: string): string[] {
  return stripAnsiStyles(frame)
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => line.trim().length > 0);
}

function commandLines(lines: string[]): string[] {
  return lines.filter((line) => line.includes('/'));
}

function rowContaining(rows: string[], text: string): string {
  const row = rows.find((line) => line.includes(text));
  if (row === undefined) throw new Error(`Missing completion row: ${text}`);
  return row;
}

describe('CommandCompletionMenu', () => {
  afterEach(() => {
    terminalSizeStore.reset();
  });

  it.each([120, 80, 60])(
    'spans the supplied composer width for one match at %i columns',
    (cols) => {
      terminalSizeStore.__testReset({ cols, rows: 24 });
      const width = cols - 2;
      const ui = render(
        <Box width={width}>
          <CommandCompletionMenu
            filtered={[{ name: 'brief', description: 'Copy the brief' }]}
            selectedIndex={0}
            maxVisible={3}
            width={width}
          />
        </Box>,
      );
      try {
        const row = rowContaining(panelLines(ui.lastFrame() ?? ''), 'Copy the brief');
        expect(row).toMatch(/^[|│].*[|│]$/u);
        expect(row).toHaveLength(width);
      } finally {
        ui.unmount();
      }
    },
  );

  it('keeps command shortcuts visible as a de-badged dim key when descriptions overflow', () => {
    const ui = render(
      <Box width={46}>
        <CommandCompletionMenu filtered={LONG_HINT_COMMANDS} selectedIndex={0} maxVisible={1} />
      </Box>,
    );

    const lines = panelLines(ui.lastFrame() ?? '');
    const helpRow = rowContaining(lines, '/help');
    expect(helpRow).toContain('Ctrl+/');
    expect(helpRow).not.toContain('[Ctrl+/]');
    expect(lines.filter((line) => line.includes('Ctrl+/'))).toHaveLength(1);
    ui.unmount();
  });

  it('shows visible commands and marks the selected row', () => {
    const ui = render(
      <Box width={80}>
        <CommandCompletionMenu filtered={COMMANDS} selectedIndex={0} maxVisible={3} />
      </Box>,
    );

    const lines = panelLines(ui.lastFrame() ?? '');
    expect(commandLines(lines).length).toBeLessThanOrEqual(3);

    const helpRow = rowContaining(lines, '/help');
    expect(helpRow).toContain(glyph('liveBar'));
    expect(helpRow).not.toContain(glyph('cursor'));
    expect(helpRow).toContain('Show help overlay');

    expect(
      lines.some((line) => line.includes('/palette') && line.includes('Open command palette')),
    ).toBe(true);
    expect(
      lines.some((line) => line.includes('/skills') && line.includes('Select planner skills')),
    ).toBe(true);
    ui.unmount();
  });

  it('keeps the selected scrolled command and shortcut visible within the row budget', () => {
    const ui = render(
      <Box width={42}>
        <CommandCompletionMenu filtered={SCROLLED_COMMANDS} selectedIndex={2} maxVisible={2} />
      </Box>,
    );

    const lines = panelLines(ui.lastFrame() ?? '');
    const commandRows = commandLines(lines);
    expect(commandRows.length).toBeLessThanOrEqual(2);
    expect(commandRows.join('\n')).not.toContain('/hidden-command');
    expect(commandRows[0]).toContain('/test');

    const testRow = rowContaining(commandRows, '/test');
    expect(testRow).toContain(glyph('liveBar'));
    expect(testRow).not.toContain(glyph('cursor'));
    expect(testRow).toContain('Ctrl+T');
    expect(testRow).not.toContain('[Ctrl+T]');
    expect(lines.filter((line) => line.includes('Ctrl+T'))).toHaveLength(1);
    ui.unmount();
  });

  it('aligns the fuzzy fallback row to the same left gutter as normal command rows', () => {
    const normal = render(
      <Box width={80}>
        <CommandCompletionMenu filtered={[FUZZY_COMMAND]} selectedIndex={0} maxVisible={3} />
      </Box>,
    );
    const normalCol = rowContaining(panelLines(normal.lastFrame() ?? ''), '/help').indexOf('/help');
    normal.unmount();

    const fuzzy = render(
      <Box width={80}>
        <CommandCompletionMenu
          filtered={[]}
          selectedIndex={0}
          fuzzyMatch={FUZZY_COMMAND}
          maxVisible={3}
        />
      </Box>,
    );
    const fuzzyCol = rowContaining(panelLines(fuzzy.lastFrame() ?? ''), '/help').indexOf('/help');
    fuzzy.unmount();

    expect(fuzzyCol).toBe(normalCol);
  });

  it('renders a quiet "no matching commands" line when nothing matches', () => {
    const ui = render(
      <Box width={80}>
        <CommandCompletionMenu filtered={[]} selectedIndex={0} maxVisible={3} />
      </Box>,
    );

    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain('no matching commands');
    expect(frame).not.toContain('▌');
    expect(frame).not.toContain(glyph('cursor'));
    ui.unmount();
  });

  it('renders a fuzzy fallback row without a cursor glyph', () => {
    const ui = render(
      <Box width={80}>
        <CommandCompletionMenu
          filtered={[]}
          selectedIndex={0}
          fuzzyMatch={FUZZY_COMMAND}
          maxVisible={3}
        />
      </Box>,
    );

    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain('/help');
    expect(frame).toContain('(fuzzy)');
    expect(frame).not.toContain(glyph('cursor'));
    expect(frame).not.toContain('▌');
    ui.unmount();
  });

  it('cuts skill descriptions to one row in the shared column and keeps the scrollbar clear', () => {
    const ui = render(
      <Box width={60}>
        <CommandCompletionMenu width={60} filtered={SKILL_ROWS} selectedIndex={0} maxVisible={4} />
      </Box>,
    );
    const rows = panelLines(ui.lastFrame() ?? '');
    const first = rowContaining(rows, 'splitbrief-add');
    expect(first).toMatch(/splitbrief-add[^ ]*… {2}Sprites[^…]*…/);
    expect(rows[rows.indexOf(first) + 1]).toContain('splitbrief-imp');
    expect(rows.join('\n')).not.toMatch(/\S↓\d/);
    ui.unmount();
  });

  it('keeps each attached skill on one row in a menu of 30 columns', () => {
    const attached = SKILL_ROWS.slice(0, 3).map((row) => ({ ...row, trailing: 'attached' }));
    const ui = render(
      <Box width={30}>
        <CommandCompletionMenu width={30} filtered={attached} selectedIndex={0} maxVisible={4} />
      </Box>,
    );
    const rows = panelLines(ui.lastFrame() ?? '');
    ui.unmount();

    const first = rows.findIndex((row) => row.includes('attached'));
    const skills = rows.slice(first, first + 3);
    expect(
      skills.every((row) => row.includes('attached')),
      rows.join('\n'),
    ).toBe(true);
    expect(rows[first + 3]).toMatch(/[─-]{3,}/u);
    // No room is left beside a cut name, so the row shows no description, not a lone `…`.
    expect(skills.filter((row) => /… +…/u.test(row))).toEqual([]);
  });

  it('bands every visible line of a selected entry that wraps', () => {
    const previous = chalk.level;
    chalk.level = 3;
    const wrapped = ['/files', '/recent'].map((name) => ({
      name,
      description: LONG_SKILL_DESCRIPTION,
    }));
    const ui = render(
      <CommandCompletionMenu width={60} filtered={wrapped} selectedIndex={0} maxVisible={2} />,
    );
    try {
      const lines = (ui.lastFrame() ?? '').split('\n');
      const first = lines.findIndex((line) => stripAnsiStyles(line).includes('Sprites'));
      expect(first).toBeGreaterThan(0);
      const band = chalk.bgHex(defaultTheme.selectionBg!)('x').split('x')[0]!;
      expect(lines[first]).toContain(band);
      expect(lines[first + 1]).toContain(band);
    } finally {
      ui.unmount();
      chalk.level = previous;
    }
  });

  it('counts hidden entries when only part of a wrapped description is visible', () => {
    const rows = ['alpha', 'beta', 'gamma'].map((name) => ({
      name,
      description: 'one two three four five six seven eight nine ten '.repeat(4),
    }));
    const ui = render(
      <CommandCompletionMenu width={46} filtered={rows} selectedIndex={0} maxVisible={2} />,
    );
    try {
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toContain('alpha');
      expect(frame).not.toContain('beta');
      expect(frame).toMatch(/…\s+↓2\s/u);
      ui.rerender(
        <CommandCompletionMenu width={46} filtered={rows} selectedIndex={2} maxVisible={2} />,
      );
      const scrolled = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(scrolled).not.toContain('beta');
      expect(scrolled).toMatch(/gamma.*↑2\s/u);
    } finally {
      ui.unmount();
    }
  });

  it('never ends the slash list inside a wrapped command at 60 columns', () => {
    terminalSizeStore.__testReset({ cols: 60, rows: 18 });
    const rows: CommandCompletionRow[] = [
      { name: '/skills', description: 'Skills for every seat' },
      { name: '/sessions', description: 'Browse past sessions' },
      { name: '/settings', description: 'Crew, fallback, validation, workflow' },
      { name: '/stop', description: 'Open stop and session options' },
      { name: '/steer', description: 'Send a correction now; a running call stops first' },
      { name: '/scroll', description: 'Scroll conversation: top | bottom | page-up | page-down' },
      { name: '/sidebar', description: 'Show or hide workflow sidebar' },
    ];
    const ui = render(
      <CommandCompletionMenu width={58} filtered={rows} selectedIndex={0} maxVisible={5} />,
    );
    try {
      const lines = panelLines(ui.lastFrame() ?? '');
      expect(lines.join('\n')).not.toContain('a running');
      expect(rowContaining(lines, '/stop')).toMatch(/↓3\s/u);
    } finally {
      ui.unmount();
    }
  });

  it('opens upward flush on the composer when the window holds fewer rows than the cap', () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 24 });
    const rows: CommandCompletionRow[] = [
      { name: '/a', description: 'one' },
      { name: '/b', description: 'two' },
      { name: '/c', description: 'three' },
      { name: '/d', description: 'one two three four five six seven eight nine ten eleven' },
    ];
    const ui = render(
      <Box flexDirection="column" width={46}>
        {Array.from({ length: 12 }, (_, index) => (
          <Text key={index}>{`filler ${index}`}</Text>
        ))}
        <Box flexDirection="column">
          <Text>ANCHOR</Text>
          <CommandCompletionMenu
            above
            width={46}
            filtered={rows}
            selectedIndex={0}
            maxVisible={4}
          />
        </Box>
      </Box>,
    );
    try {
      const lines = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
      const anchor = lines.findIndex((line) => line.startsWith('ANCHOR'));
      expect(lines.slice(anchor - 3, anchor + 1).map((line) => line.trimEnd())).toEqual([
        expect.stringMatching(/^[|│] -+ [|│]$|^[|│] ─+ [|│]$/u),
        expect.stringContaining('tab fill'),
        expect.stringMatching(/^[+╰]/u),
        'ANCHOR',
      ]);
      expect(lines.join('\n')).not.toContain('/d');
    } finally {
      ui.unmount();
    }
  });

  it.each([
    [
      'one command',
      [{ name: '/brief', description: 'Copy the brief' }],
      null,
      'tab fill · ⏎ run · esc close',
    ],
    ['a fuzzy match', [], FUZZY_COMMAND, 'tab fill · ⏎ run · esc close'],
    ['no match', [], null, '⏎ run · esc close'],
  ] as const)(
    'names no ↑↓ key, and tab only with a row to fill, above %s',
    (_name, filtered, fuzzyMatch, wide) => {
      for (const [cols, legend] of [
        [80, wide],
        [40, '⏎ · esc'],
      ] as const) {
        terminalSizeStore.__testReset({ cols, rows: 24 });
        const ui = render(
          <Box width={cols}>
            <CommandCompletionMenu
              filtered={[...filtered]}
              selectedIndex={0}
              fuzzyMatch={fuzzyMatch}
              maxVisible={3}
            />
          </Box>,
        );
        try {
          const frame = stripAnsiStyles(ui.lastFrame() ?? '');
          const row = frame
            .split('\n')
            .find((line) => line.includes('esc'))
            ?.replace(/[│|]/gu, '')
            .trim();
          expect(row).toBe(legend);
          expect(frame).not.toContain('↑↓');
        } finally {
          ui.unmount();
        }
      }
    },
  );

  it('sizes the name column from the whole filtered list as selection scrolls', () => {
    const menu = (index: number) => (
      <Box width={60}>
        <CommandCompletionMenu
          width={60}
          filtered={SKILL_ROWS}
          selectedIndex={index}
          maxVisible={4}
        />
      </Box>
    );
    const ui = render(menu(0));
    const firstColumn = rowContaining(panelLines(ui.lastFrame() ?? ''), 'splitbrief-add').indexOf(
      'Sprites',
    );
    ui.rerender(menu(11));
    const lastColumn = rowContaining(panelLines(ui.lastFrame() ?? ''), 'typescript').indexOf(
      'Sprites',
    );
    expect(firstColumn).toBeGreaterThan(0);
    expect(lastColumn).toBe(firstColumn);
    ui.unmount();
  });

  it('drops footer tokens to the abbreviated form below the narrow width gate', () => {
    terminalSizeStore.__testReset({ cols: 40 });
    const ui = render(
      <Box width={40}>
        <CommandCompletionMenu filtered={COMMANDS} selectedIndex={0} maxVisible={3} />
      </Box>,
    );

    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain('↑↓ · ⏎ · esc');
    expect(frame).not.toContain('select');
    expect(frame).not.toContain('tab fill');
    ui.unmount();
  });
});
