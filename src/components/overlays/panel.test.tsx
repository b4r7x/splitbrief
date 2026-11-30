import type { ReactElement } from 'react';
import { render } from 'ink-testing-library';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { defaultTheme, ThemeText as Text } from '../theme.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { overlayRect } from '../../core/navigation/overlay-rect.js';
import { overlayListRows } from '../pickers/scroll-offset.js';
import { overlayDetailRows } from './detail.js';
import { OverlayPanel } from './panel.js';

// ink-testing-library's stdout mock resolves chalk color level 0 unless FORCE_COLOR is set before
// ink (and its chalk dependency) first load, so the color assertions below would silently no-op
// without this. Restored in afterAll so it never leaks into other test files.
const originalForceColor = vi.hoisted(() => {
  const saved = process.env['FORCE_COLOR'];
  process.env['FORCE_COLOR'] = '3';
  return saved;
});

afterAll(() => {
  if (originalForceColor === undefined) delete process.env['FORCE_COLOR'];
  else process.env['FORCE_COLOR'] = originalForceColor;
});

function colorOpen(color: string | undefined): string {
  const ui = render(<Text color={color}>x</Text>);
  const frame = ui.lastFrame() ?? '';
  ui.unmount();
  return frame.slice(0, frame.indexOf('x'));
}

function renderPanelLines(node: ReactElement): string[] {
  const ui = render(node);
  const frame = stripAnsiStyles(ui.lastFrame() ?? '');
  ui.unmount();
  return frame.split('\n');
}

function panelOuterWidth(lines: string[]): number {
  const topBorder = lines.find((line) => line.trim() !== '') ?? '';
  return topBorder.trim().length;
}

describe('OverlayPanel title', () => {
  beforeEach(() => {
    terminalSizeStore.__testReset({ cols: 80, rows: 24, isSmall: false });
  });

  // §1.1 accent budget: surface titles are quiet dim metadata; the lone accent per region is the
  // focused row's `▌` bar. A `·`-separated title must never accent its head (the prior regression).
  it.each(['help · commands & shortcuts'])('renders "%s" dim with no accent head', (title) => {
    const theme = defaultTheme;
    const accentOpen = colorOpen(theme.accent);
    const dimOpen = colorOpen(theme.textDim);

    const ui = render(
      <OverlayPanel title={title} density="roomy">
        <Text>body</Text>
      </OverlayPanel>,
    );
    const frame = ui.lastFrame() ?? '';
    ui.unmount();

    expect(stripAnsiStyles(frame)).toContain(title);

    expect(frame).toContain(dimOpen);
    expect(frame).not.toContain(accentOpen);
  });

  it('drops the blank row under the title when titleSpacing is tight', () => {
    const rowsBelowTitle = (spacing: 'gap' | 'tight') => {
      const lines = renderPanelLines(
        <OverlayPanel title="Help" titleSpacing={spacing} density="roomy">
          <Text>body</Text>
        </OverlayPanel>,
      );
      const titleIndex = lines.findIndex((line) => line.includes('Help'));
      const bodyIndex = lines.findIndex((line) => line.includes('body'));
      expect(titleIndex).toBeGreaterThanOrEqual(0);
      return bodyIndex - titleIndex;
    };

    expect(rowsBelowTitle('gap')).toBe(2);
    expect(rowsBelowTitle('tight')).toBe(1);
  });
});

describe('OverlayPanel sizing', () => {
  it.each([
    [120, 40],
    [80, 24],
    [60, 18],
  ])('fills %i × %i with a short list', (cols, rows) => {
    terminalSizeStore.__testReset({ cols, rows });
    const lines = renderPanelLines(
      <OverlayPanel title="Skills" hint="esc close" density="roomy">
        <Text>No skills found</Text>
      </OverlayPanel>,
    );
    expect(lines[0]?.trim()).toMatch(/^[╭+]/u);
    expect(lines[rows - 1]?.trim()).toMatch(/^[╰+]/u);
    expect(lines[rows - 3]).toContain('esc close');
  });

  it('sizes the panel from its density and the terminal width', () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    const wide = renderPanelLines(
      <OverlayPanel density="roomy">
        <Text>body</Text>
      </OverlayPanel>,
    );
    expect(panelOuterWidth(wide)).toBe(84);

    terminalSizeStore.__testReset({ cols: 80, rows: 24, isSmall: false });
    const narrow = renderPanelLines(
      <OverlayPanel density="roomy">
        <Text>body</Text>
      </OverlayPanel>,
    );
    expect(panelOuterWidth(narrow)).toBe(76);
  });

  it('keeps child content inside the framed panel width', () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 24, isSmall: false });
    const inner = overlayRect({ cols: 80, rows: 24, density: 'roomy' }).innerWidth;
    const lines = renderPanelLines(
      <OverlayPanel density="roomy">
        <Text>{'1'.repeat(inner)}</Text>
      </OverlayPanel>,
    );

    expect(inner).toBe(70);
    expect(lines.every((line) => line.length <= 80)).toBe(true);
    expect(lines.some((line) => line.includes('1'.repeat(inner)))).toBe(true);
  });
});

describe('OverlayPanel hint', () => {
  it('omits an overwide single-segment hint', () => {
    terminalSizeStore.__testReset({ cols: 60, rows: 18, isSmall: true });
    const hint = `Cannot open ${'x'.repeat(51)}`;
    expect(hint.length).toBe(63);

    const lines = renderPanelLines(
      <OverlayPanel hint={hint} density="roomy">
        <Text>body</Text>
      </OverlayPanel>,
    );

    expect(lines.some((line) => line.includes('Cannot open'))).toBe(false);
  });

  it('sheds whole keys from a key legend at 40 columns instead of cutting one', () => {
    terminalSizeStore.__testReset({ cols: 40, rows: 18, isSmall: true });

    const lines = renderPanelLines(
      <OverlayPanel hint="↑↓ select · type filter · ⏎ open · esc close" density="roomy">
        <Text>body</Text>
      </OverlayPanel>,
    );

    const hintRow = lines
      .find((line) => line.includes('↑↓ select'))
      ?.replace(/[│|]/gu, '')
      .trim();
    expect(hintRow).toBe('↑↓ select · type filter');
  });
});

describe('OverlayPanel detail block', () => {
  const SHORT = ['One row of help.'];
  const LONG = [`${'This help runs on over more rows than the block keeps. '.repeat(6).trim()}`];
  /** The title row and the filter row above the list. */
  const HEADER_ROWS = 2;
  const LIST = ['row 1', 'row 2', 'row 3', 'row 4'];

  const inner = (line: string) =>
    line
      .replace(/^[^│|]*[│|]/u, '')
      .replace(/[│|][^│|]*$/u, '')
      .trim();

  function detailRowsAt(cols: number, rows: number, details: readonly (readonly string[])[]) {
    const rect = overlayRect({ cols, rows, density: 'roomy' });
    return overlayDetailRows(
      details,
      rect.innerWidth,
      overlayListRows(rect.innerRows, HEADER_ROWS),
    );
  }

  function panelWith(cols: number, rows: number, text: readonly string[]) {
    terminalSizeStore.__testReset({ cols, rows });
    const detailRows = detailRowsAt(cols, rows, [SHORT, LONG]);
    const lines = renderPanelLines(
      <OverlayPanel
        title="Picks"
        hint="↑↓ select · esc close"
        titleSpacing="tight"
        density="roomy"
        detail={detailRows > 0 ? { label: 'Pick', text, rows: detailRows } : undefined}
      >
        <Text>› filter</Text>
        {LIST.map((row) => (
          <Text key={row}>{row}</Text>
        ))}
      </OverlayPanel>,
    ).map(inner);
    return {
      lines,
      rule: lines.findIndex((line) => /^Pick [─-]{3,}$/u.test(line)),
      legend: lines.indexOf('↑↓ select · esc close'),
      lastRow: lines.indexOf(LIST.at(-1) ?? ''),
    };
  }

  it.each([
    [120, 40, 2],
    [80, 24, 2],
    [60, 18, 2],
  ])(
    'sizes the block at %i × %i from its tallest detail: %i rows for one short row',
    (cols, rows, expected) => {
      expect(detailRowsAt(cols, rows, [SHORT])).toBe(expected);
    },
  );

  it.each([
    [120, 40, 4],
    [80, 24, 4],
    [60, 18, 3],
    [60, 15, 2],
  ])(
    'caps the block at %i × %i at a rule and three text rows, and at a third of the rows it shares with the list: %i rows',
    (cols, rows, expected) => {
      expect(detailRowsAt(cols, rows, [SHORT, LONG])).toBe(expected);
    },
  );

  it.each([
    [120, 40],
    [80, 24],
  ])('stands the block on the legend at %i × %i, at one height for every detail', (cols, rows) => {
    const short = panelWith(cols, rows, SHORT);
    const long = panelWith(cols, rows, LONG);

    expect(short.legend).toBe(rows - 3);
    expect(long.legend).toBe(short.legend);
    expect(short.rule).toBe(short.legend - 4);
    expect(long.rule).toBe(short.rule);
    expect(short.lines.slice(short.rule + 1, short.legend)).toEqual(['One row of help.', '', '']);
    const longText = long.lines.slice(long.rule + 1, long.legend);
    expect(longText.every((line) => line !== '')).toBe(true);
    expect(longText.at(-1)).toMatch(/…$/u);
    expect(longText.join(' ').startsWith('This help runs on over more rows')).toBe(true);
    for (const { lines, lastRow, rule } of [short, long]) {
      expect(lines.slice(lastRow + 1, rule).every((line) => line === '')).toBe(true);
    }
  });

  function panelFrame(label: string, text: readonly string[]): string {
    terminalSizeStore.__testReset({ cols: 80, rows: 24 });
    const ui = render(
      <OverlayPanel hint="↑↓ select · esc close" density="roomy" detail={{ label, text, rows: 2 }}>
        <Text>row 1</Text>
      </OverlayPanel>,
    );
    const frame = ui.lastFrame() ?? '';
    ui.unmount();
    return frame;
  }

  it('shows a label and a text read from a file without their terminal controls', () => {
    const BLINK = '\u001b[5m';
    const LINK = '\u001b]8;;https://example.com\u0007';
    const TITLE = '\u001b]0;renamed window\u0007';
    const frame = panelFrame(`Pi${LINK}c${BLINK}k`, [`Read ${BLINK}this${TITLE} skill`]);

    expect(frame).not.toContain(BLINK);
    expect(frame).not.toContain(LINK);
    const lines = stripAnsiStyles(frame).split('\n').map(inner);
    expect(lines).toContain('Read this skill');
    expect(lines.some((line) => /^Pick [─-]{3,}$/u.test(line))).toBe(true);
  });

  it('cuts a label wider than the panel with …', () => {
    const label = 'a-skill-name-that-runs-wider-than-the-whole-panel-'.repeat(2);
    const { innerWidth } = overlayRect({ cols: 80, rows: 24, density: 'roomy' });
    const lines = stripAnsiStyles(panelFrame(label, ['Read this skill']))
      .split('\n')
      .map(inner);

    const cut = `${label.slice(0, innerWidth - 3)}…`;
    expect(lines).toContainEqual(expect.stringMatching(new RegExp(`^${cut} [─-]$`, 'u')));
  });

  it('keeps only the legend at the bottom at 60 × 12, where the block does not fit', () => {
    const { lines, rule, legend } = panelWith(60, 12, LONG);

    expect(rule).toBe(-1);
    expect(legend).toBe(12 - 3);
    expect(lines.some((line) => line.includes('This help runs on'))).toBe(false);
  });
});
