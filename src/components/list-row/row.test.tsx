import { ListRowFixture } from '#testing/helpers/list-row.js';
import type { ReactElement } from 'react';
import { Box } from 'ink';
import { render } from 'ink-testing-library';
import { afterAll, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { renderFeature } from '#testing/helpers/ink.js';
import { glyph } from '../../lib/glyphs.js';
import { ELLIPSIS } from '../../utils/display-text/truncate.js';
import { ListGroupHeader, ListRow } from './row.js';
import { planListRows, type ListRowModel } from './plan.js';
import { listRowLead } from './lead.js';
import { defaultTheme, ThemeProvider } from '../theme.js';
import { resolveTheme } from '../../core/theme/resolve.js';
import { paint } from '../../core/theme/paint.js';

const originalForceColor = vi.hoisted(() => {
  const saved = process.env['FORCE_COLOR'];
  process.env['FORCE_COLOR'] = '3';
  return saved;
});

afterAll(() => {
  if (originalForceColor === undefined) delete process.env['FORCE_COLOR'];
  else process.env['FORCE_COLOR'] = originalForceColor;
});

const envSnapshot = { ...process.env };
let ttyDescriptor: PropertyDescriptor | undefined;

function forceUnicodeGlyphs(): void {
  process.env.TERM = 'xterm-256color';
  process.env.LANG = 'en_US.UTF-8';
  ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
}

function withAsciiTier(run: () => void): void {
  process.env.TERM = 'dumb';
  try {
    run();
  } finally {
    process.env = { ...envSnapshot };
    if (ttyDescriptor) {
      Object.defineProperty(process.stdout, 'isTTY', ttyDescriptor);
    } else {
      forceUnicodeGlyphs();
    }
  }
}

/** The SGR parameters a run of text is painted with, read from the escape that opens it. */
function colorOf(frame: string, text: string): string | undefined {
  const before = frame.split(text)[0];
  return before?.split('\u001B[').at(-1)?.split('m')[0];
}

function frameOf(node: ReactElement, width = 40): string {
  const ui = render(
    <Box width={width} flexDirection="column">
      {node}
    </Box>,
  );
  const frame = ui.lastFrame() ?? '';
  ui.unmount();
  return frame;
}

describe('ListRowFixture', () => {
  it('accepts structured names only with end truncation or whole-word fitting', () => {
    type StructuredName = { name: string; nameParts: { text: string; tone: 'text' }[] };
    type Row = Parameters<typeof ListRowFixture>[0];
    expectTypeOf<StructuredName>().toExtend<Row>();
    expectTypeOf<StructuredName & { keepWhole: 'label' }>().toExtend<Row>();
    expectTypeOf<StructuredName & { nameTruncate: 'path' }>().not.toExtend<Row>();
    expectTypeOf<StructuredName & { nameTruncate: 'start' }>().not.toExtend<Row>();
  });

  beforeEach(() => {
    forceUnicodeGlyphs();
  });

  it('exports listRowLead', () => {
    expect(listRowLead('active')).toBe(`${glyph('liveBar')} `);
    expect(listRowLead('context')).toBe(`${glyph('liveBar')} `);
    expect(listRowLead('default')).toBe('  ');
  });

  it('elides a path label at a separator, so what is left is still a whole path', () => {
    const label = 'kilo/anthropic/claude-opus-4.5';
    const wide = stripAnsiStyles(
      frameOf(<ListRowFixture name={label} nameTruncate="path" width={40} />),
    );
    const narrow = stripAnsiStyles(
      frameOf(<ListRowFixture name={label} nameTruncate="path" width={24} />),
    );

    expect(wide).toContain(label);
    expect(narrow).toContain('…/claude-opus-4.5');
    expect(narrow).not.toContain('anthropic');
  });

  it('renders a default row with no focus or active glyph', () => {
    const frame = frameOf(<ListRowFixture name="claude code" />);
    expect(frame).toContain('claude code');
    expect(frame).not.toContain('▌');
    expect(frame).not.toContain('▸');
  });

  it('renders state context with the liveBar glyph in dim lead and default text colors', () => {
    const activeFrame = frameOf(
      <ListRowFixture name="claude code" state="active" metadata="active-meta" />,
    );
    const contextFrame = frameOf(
      <ListRowFixture name="claude code" state="context" metadata="active-meta" />,
    );

    // ANSI-stripped equality of glyph and structure between context and active
    expect(stripAnsiStyles(contextFrame)).toContain(glyph('liveBar'));
    expect(stripAnsiStyles(contextFrame)).toBe(stripAnsiStyles(activeFrame));

    // Differing color codes between context and active
    expect(contextFrame).not.toBe(activeFrame);

    // The active row paints its lead and its label with one accent; the context
    // row dims the lead to the metadata's ink and leaves the label alone.
    const activeLead = colorOf(activeFrame, glyph('liveBar'));
    const contextLead = colorOf(contextFrame, glyph('liveBar'));
    expect(contextLead).not.toBe(activeLead);
    expect(colorOf(activeFrame, 'claude code')).toBe(activeLead);
    expect(colorOf(contextFrame, 'active-meta')).toBe(contextLead);
    expect(colorOf(contextFrame, 'claude code')).not.toBe(contextLead);
  });

  it('uses the ascii live bar for state context when the glyph tier is ascii', () => {
    withAsciiTier(() => {
      const frame = frameOf(<ListRowFixture name="codex" state="context" />);
      expect(stripAnsiStyles(frame)).toContain(`${glyph('liveBar', 'ascii')} `);
      expect(frame).not.toContain('▌');
    });
  });

  it('leads a non-highlighted row with two blanks and no dot', () => {
    const frame = frameOf(<ListRowFixture name="codex" />);
    const line = stripAnsiStyles(frame.split('\n')[0] ?? '');
    expect(line.startsWith('  codex')).toBe(true);
    expect(frame).not.toContain('·');
  });

  it('marks an active row with the ▌ accent bar only', () => {
    const frame = frameOf(<ListRowFixture name="sonnet 4.5" state="active" />);
    expect(frame).toContain('▌');
    expect(frame).not.toContain('▸');
  });

  it('uses the ascii live bar when the glyph tier is ascii', () => {
    withAsciiTier(() => {
      const frame = frameOf(<ListRowFixture name="codex" state="active" />);
      expect(frame).toContain(`${glyph('liveBar', 'ascii')} `);
      expect(frame).not.toContain('▌');
    });
  });

  it('renders dim metadata after the label', () => {
    const frame = frameOf(<ListRowFixture name="sonnet 4.5" metadata="200k" />);
    expect(frame).toContain('sonnet 4.5');
    expect(frame).toContain('200k');
  });

  it('reserves a blank 2-cell check column when checked is false', () => {
    const withoutCheckColumn = stripAnsiStyles(
      frameOf(<ListRowFixture name="tool" metadata="1.2" width={24} />, 24),
    );
    const withBlankCheckColumn = stripAnsiStyles(
      frameOf(<ListRowFixture name="tool" metadata="1.2" checked={false} width={24} />, 24),
    );

    expect(withBlankCheckColumn).not.toContain(glyph('check'));
    expect(withBlankCheckColumn.indexOf('1.2')).toBe(withoutCheckColumn.indexOf('1.2') - 2);
  });

  it('renders metadata flush right with the check column when checked', () => {
    const line = stripAnsiStyles(
      frameOf(<ListRowFixture name="tool" metadata="1.2" checked width={24} />, 24).split(
        '\n',
      )[0] ?? '',
    );

    expect(line.trimEnd().endsWith(`1.2 ${glyph('check')}`)).toBe(true);
  });

  it('truncates label with … when width overflows', () => {
    const line = stripAnsiStyles(
      frameOf(<ListRowFixture name="a very long label that overflows" width={14} />, 40).split(
        '\n',
      )[0] ?? '',
    );

    expect(line).toContain('…');
    expect(line).not.toContain('overflows');
  });

  it('long metadata renders with a trailing `…`', () => {
    const line = stripAnsiStyles(
      frameOf(
        <ListRowFixture
          name="/palette"
          metadata="a very long description that cannot possibly fit on one short row"
          width={40}
        />,
        40,
      ).split('\n')[0] ?? '',
    );

    expect(line).toContain('…');
    expect(line).not.toContain('short row');
  });

  it('right-aligns dim trailing metadata at the row edge', () => {
    const frame = frameOf(
      <ListRowFixture name="/settings" metadata="planner & model" trailing="ctrl+," width={40} />,
      40,
    );
    const line = frame.split('\n')[0] ?? '';
    expect(line).toContain('/settings');
    expect(line).toContain('planner & model');
    expect(stripAnsiStyles(line).trimEnd().endsWith('ctrl+,')).toBe(true);
  });

  it('keeps the trailing key visible while truncating an overflowing description', () => {
    const frame = frameOf(
      <ListRowFixture
        name="/settings"
        metadata="a very long description that cannot possibly fit on one short row"
        trailing="ctrl+,"
        width={40}
      />,
      40,
    );
    expect(frame).toContain('ctrl+,');
    expect(frame).toContain('…');
    expect(stripAnsiStyles(frame.split('\n')[0] ?? '').length).toBeLessThanOrEqual(40);
  });

  it('renders a trailing ✓ only when checked', () => {
    expect(frameOf(<ListRowFixture name="opus 4.1" checked />)).toContain(glyph('check'));
    expect(frameOf(<ListRowFixture name="opus 4.1" />)).not.toContain(glyph('check'));
  });

  it('uses the ascii check mark when a checked row renders in the ascii tier', () => {
    withAsciiTier(() => {
      const frame = frameOf(<ListRowFixture name="opus 4.1" checked />);
      expect(frame).toContain(glyph('check', 'ascii'));
      expect(frame).not.toContain('✓');
    });
  });

  it('right-aligns the multi-select ✓ at the row edge even without trailing metadata', () => {
    const frame = frameOf(
      <ListRowFixture name="security-review" metadata="auth, secrets" checked width={60} />,
      60,
    );
    const line = stripAnsiStyles(frame.split('\n')[0] ?? '');
    expect(line.trimEnd().endsWith(glyph('check'))).toBe(true);
  });

  it('stays one line tall and strips terminal controls', () => {
    const frame = frameOf(<ListRowFixture name={'A\x1b[31m\nB'} metadata="meta" />);
    expect(frame).toContain('A B');
    expect(frame).toContain('meta');
    expect(frame).not.toContain('\x1b[31m');
    expect(frame.split('\n')).toHaveLength(1);
  });

  it('keeps the same frame length when a tree lead is paid for from the label budget', () => {
    const withoutTree = stripAnsiStyles(
      frameOf(<ListRowFixture name="effort" checked={false} trailing={' '} width={40} />, 40).split(
        '\n',
      )[0] ?? '',
    );
    const withTree = stripAnsiStyles(
      frameOf(
        <ListRowFixture name="effort" treeLead="├─ " checked={false} trailing={' '} width={40} />,
        40,
      ).split('\n')[0] ?? '',
    );

    expect(withTree.length).toBe(withoutTree.length);
    expect(withoutTree.endsWith('  ')).toBe(true);
    expect(withTree.endsWith('  ')).toBe(true);
  });

  it('draws the tree lead between the gutter and the label', () => {
    const frame = stripAnsiStyles(
      frameOf(<ListRowFixture name="effort" treeLead="AB " width={40} />, 40).split('\n')[0] ?? '',
    );

    expect(frame).toContain('AB ');
    expect(frame.indexOf('effort')).toBeGreaterThan(frame.indexOf('AB'));
  });

  it('truncates long metadata instead of overflowing when a tree lead is present', () => {
    const line = stripAnsiStyles(
      frameOf(
        <ListRowFixture
          name="effort"
          treeLead="│  ├─ "
          metadata="a very long description that cannot possibly fit on one short row"
          width={24}
        />,
        24,
      ).split('\n')[0] ?? '',
    );

    expect(line.length).toBeLessThanOrEqual(24);
    expect(line).toContain('…');
  });

  it('keeps a tree row metadata visible at a 21-cell width', () => {
    const withTree = stripAnsiStyles(
      frameOf(
        <ListRowFixture
          name="effort"
          treeLead="│  ├─ "
          metadata="high"
          checked={false}
          trailing={' '}
          width={21}
        />,
        21,
      ).split('\n')[0] ?? '',
    );
    const withoutTree = stripAnsiStyles(
      frameOf(
        <ListRowFixture name="effort" metadata="high" checked={false} trailing={' '} width={21} />,
        21,
      ).split('\n')[0] ?? '',
    );

    expect(withTree).toContain('h');
    expect(withoutTree).toContain('high');
  });

  it('does not change cell text when metadataTone is set', () => {
    const withoutColor = stripAnsiStyles(
      frameOf(<ListRowFixture name="tool" metadata="warn" width={40} />, 40),
    );
    const withColor = stripAnsiStyles(
      frameOf(<ListRowFixture name="tool" metadata="warn" metadataTone="warning" width={40} />, 40),
    );

    expect(withColor).toBe(withoutColor);
  });

  it.each(['text', 'warning', 'textDim'] as const)(
    'resolves the %s metadata tone from the theme',
    (tone) => {
      const frame = frameOf(
        <ListRowFixture name="tool" metadata="value" metadataTone={tone} width={40} />,
      );
      const color = defaultTheme[tone];
      expect(colorOf(frame, 'value')).toBe(colorOf(paint(color, 'value'), 'value'));
    },
  );

  it('keeps the terminal foreground for text metadata at level 1', () => {
    const theme = resolveTheme({ variant: 'dark', level: 1, terminalBackground: undefined });
    const frame = frameOf(
      <ThemeProvider theme={theme}>
        <ListRowFixture name="tool" metadata="value" metadataTone="text" width={40} />
      </ThemeProvider>,
    );
    expect(frame).toContain(' value');
    expect(frame).not.toContain(paint(theme.textDim, ' value'));
  });
});

describe('ListRowFixture keepWhole', () => {
  beforeEach(() => {
    forceUnicodeGlyphs();
  });

  const lineOf = (node: ReactElement, width: number): string =>
    stripAnsiStyles(frameOf(node, width).split('\n')[0] ?? '');

  it('gives a short label only the cells it fills, so the value beside it stays whole', () => {
    const line = lineOf(
      <ListRowFixture
        name="effort"
        treeLead="└─ "
        metadata="medium"
        trailing={' '}
        checked={false}
        width={22}
        keepWhole="metadata"
      />,
      22,
    );

    expect(line).toMatch(/effort {2,}medium/);
    expect(line).not.toContain('…');
  });

  it('sheds a trailing metadata segment whole instead of cutting into it', () => {
    const line = lineOf(
      <ListRowFixture
        name="openai"
        treeLead="├─ "
        metadata="signed in · api key"
        trailing={' '}
        checked={false}
        width={31}
        keepWhole="label"
      />,
      31,
    );

    expect(line).toContain('openai');
    expect(line).toContain('signed in');
    expect(line).not.toContain('api key');
    expect(line).not.toContain('·');
    expect(line).not.toContain('…');
  });

  it('spends its blank alignment cells before it drops a word', () => {
    const line = lineOf(
      <ListRowFixture
        name="effort"
        treeLead="│  ├─ "
        metadata="auto"
        trailing={' '}
        checked={false}
        width={22}
        keepWhole="metadata"
      />,
      22,
    );

    expect(line).toMatch(/effort +auto *$/);
    expect(line).not.toContain('…');
  });

  it('keeps the provider whole and drops the sign-in word when both cannot fit', () => {
    const line = lineOf(
      <ListRowFixture
        name="opencode-go"
        treeLead="└─ "
        metadata="needs sign-in"
        trailing={' '}
        checked={false}
        width={22}
        keepWhole="label"
      />,
      22,
    );

    expect(line).toContain('opencode-go');
    expect(line).not.toContain('sign');
    expect(line).not.toContain('…');
  });

  it('keeps the value and gives up the axis name when the pair cannot fit', () => {
    const line = lineOf(
      <ListRowFixture
        name="thinking"
        treeLead="│  ├─ "
        metadata="medium"
        trailing={' '}
        checked={false}
        width={17}
        keepWhole="metadata"
      />,
      17,
    );

    expect(line).toContain('medium');
    expect(line).not.toContain('thinking');
    expect(line).not.toContain('…');
  });

  it('sheds whole trailing label words so a status word it outranks keeps its place', () => {
    const line = lineOf(
      <ListRowFixture
        name="Command Code CLI"
        metadata="Unavailable"
        checked={false}
        width={25}
        keepWhole="metadata"
      />,
      25,
    );

    expect(line).toContain(`Command${ELLIPSIS}  Unavailable`);
  });

  it('drops metadata the label outranks before the label sheds a word', () => {
    const line = lineOf(
      <ListRowFixture
        name="OpenAI Codex CLI"
        metadata="1.2.0"
        checked
        width={24}
        keepWhole="label"
      />,
      24,
    );

    expect(line).toContain('OpenAI Codex CLI');
    expect(line).not.toContain('1.2.0');
    expect(line.trimEnd().endsWith(glyph('check'))).toBe(true);
  });

  it('never leaves a separator hanging before the ellipsis of a shed label', () => {
    const line = lineOf(
      <ListRowFixture name="output · my-planner --json" width={14} keepWhole="label" />,
      14,
    );

    expect(line).toContain(`output${ELLIPSIS}`);
    expect(line).not.toContain(`·${ELLIPSIS}`);
  });
});

describe('a right-side value ends two cells before the row edge', () => {
  beforeEach(() => {
    forceUnicodeGlyphs();
  });

  function linesOf(rows: ListRowModel[], width: number): string[] {
    const lines = planListRows(rows, { width });
    const ui = renderFeature(
      <Box flexDirection="column" width={width}>
        {lines.map((line) => (
          <ListRow
            key={`${line.row}:${line.part}`}
            line={line}
            selected={line.row === 0}
            width={width}
          />
        ))}
      </Box>,
      { cols: width, rows: 10 },
    );
    const frame = ui.lastFrame() ?? '';
    ui.unmount();
    return stripAnsiStyles(frame).split('\n');
  }

  it.each([60, 80, 120])(
    'ends a value, a check, a key and a badge two cells before the edge at %i columns',
    (width) => {
      const lines = linesOf(
        [
          { name: 'Context length', metadata: '32768', metadataTone: 'text' },
          { name: 'Isolation', metadata: 'worktree', metadataTone: 'text' },
          { name: 'End-of-run checks', checked: true },
          { name: '/quit', description: 'Exit application', trailing: 'ctrl+q' },
          { name: 'Try again', badge: 'recommended' },
        ],
        width,
      );

      expect(lines.map((line) => line.trimEnd().length)).toEqual(Array(5).fill(width - 2));
      expect(
        lines.map((line) =>
          line
            .trimEnd()
            .split(/\s{2,}/u)
            .at(-1),
        ),
      ).toEqual(['32768', 'worktree', glyph('check'), 'ctrl+q', 'recommended']);
      expect(lines[0]).toMatch(/^▌ Context length {2}/u);
      expect(lines[1]).toMatch(/^ {2}Isolation {2}/u);
    },
  );

  it.each([
    [60, `Claude Code CLI · Claude Sonnet 4.5 with${ELLIPSIS}`],
    [80, `Claude Code CLI · Claude Sonnet 4.5 with a long name for the${ELLIPSIS}`],
    [120, 'Claude Code CLI · Claude Sonnet 4.5 with a long name for the fallback seat'],
  ])('cuts the label first and keeps the value whole at %i columns', (width, label) => {
    const [line = ''] = linesOf(
      [
        {
          name: 'Claude Code CLI · Claude Sonnet 4.5 with a long name for the fallback seat',
          metadata: 'Needs sign-in',
        },
      ],
      width,
    );

    expect(line.trimEnd()).toBe(
      `▌ ${label}${' '.repeat(width - 2 - 2 - label.length - 2 - 13)}  Needs sign-in`,
    );
  });

  it.each([60, 80, 120])(
    'cuts the value only after the label is down to its floor at %i columns',
    (width) => {
      const [line = ''] = linesOf([{ name: 'Context length', metadata: 'x'.repeat(200) }], width);

      expect(line.trimEnd()).toBe(`▌ Context${ELLIPSIS}  ${'x'.repeat(width - 15)}${ELLIPSIS}`);
    },
  );

  it('keeps a badge beside a wrapped description and wraps the lines below it at the full width', () => {
    const lines = linesOf(
      [
        {
          key: 'r',
          name: 'Re-run Apply',
          description: 'after you resolve the files in the workspace',
          badge: 'recommended',
        },
        { key: 'a', name: 'End run', description: 'closes this run, keeps its changes' },
      ],
      54,
    );

    expect(lines.map((line) => line.trimEnd())).toEqual([
      '▌ r  Re-run Apply  after you resolve     recommended',
      '                   the files in the workspace',
      '  a  End run       closes this run, keeps its changes',
    ]);
  });
});

describe('ListGroupHeader', () => {
  it('renders a dim single-line header without a row lead', () => {
    const frame = frameOf(<ListGroupHeader label="commands" />);
    expect(frame).toContain('commands');
    expect(frame).not.toContain('▌');
    expect(frame).not.toContain('▸');
    expect(frame.split('\n')).toHaveLength(1);
  });

  it('strips terminal controls from the header label', () => {
    const frame = frameOf(<ListGroupHeader label={'mo\x1b[31mdes'} />);
    expect(frame).toContain('modes');
    expect(frame).not.toContain('\x1b[31m');
  });
});
