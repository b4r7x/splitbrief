import Xterm from '@xterm/headless';
import { Box, renderToString } from 'ink';
import type { ReactElement } from 'react';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { forceUnicodeGlyphs } from '#testing/helpers/glyphs.js';
import type { FeedbackSeverity } from '../stores/ui/feedback.js';
import { getTerminalCellWidth } from '../utils/display-text/width.js';
import { layoutNotice, layoutPanelNotice, Notice, type NoticeLayout } from './notice.js';
import { PanelSurface } from './overlays/surface.js';
import { defaultTheme } from './theme.js';

// The frames carry their SGR escapes only when chalk emits colour at all.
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
afterEach(() => {
  process.env = { ...envSnapshot };
});

const PANEL = defaultTheme.overlayBg;
const SAVED = 'Saved End-of-run checks · off to .splitbrief/config.yaml';
const INVALID =
  'Invalid Context length: enter a number (>= 1024, integer) · the value stays as it was · esc leaves Settings without a change';
const WIDE = 'Saved 東京チームの設定 to .splitbrief/config.yaml';
const DRAFT_PATH =
  '.splitbrief/sessions/2026-10-22-add-a-greeting-helper-to-the-cli-entry-point-docs/draft.json';
const DRAFT = `Draft not saved: permission denied · ${DRAFT_PATH} · quit again leaves without it`;
const MESSAGES = [
  { name: 'one-row', message: SAVED, links: false },
  { name: 'wrapping', message: INVALID, links: false },
  { name: 'wide-cell', message: WIDE, links: false },
  { name: 'path', message: DRAFT, links: false },
  { name: 'linked-path', message: DRAFT, links: true },
];

const TIERS = {
  unicode: {
    use: forceUnicodeGlyphs,
    frame: ['╭', '╮', '╰', '╯', '│', '─'],
    bars: ['▌', '▐'],
    lead: { info: '', warning: '⚠ ', error: '✗ ' },
  },
  ascii: {
    use: () => {
      process.env.TERM = 'dumb';
    },
    frame: ['+', '+', '+', '+', '|', '-'],
    bars: ['|', '|'],
    lead: { info: '', warning: '! ', error: 'x ' },
  },
} as const;

type Tier = keyof typeof TIERS;
type Host = 'panel' | 'bare';

function hostOf(host: Host, width: number, layout: NoticeLayout): ReactElement {
  return host === 'panel' ? (
    <PanelSurface width={width} flexDirection="column">
      <Notice layout={layout} />
    </PanelSurface>
  ) : (
    <Box width={width} flexDirection="column">
      <Notice layout={layout} />
    </Box>
  );
}

const terminal = new Xterm.Terminal({
  cols: 120,
  rows: 640,
  allowProposedApi: true,
  convertEol: true,
});
afterAll(() => terminal.dispose());
const panelBg = Number.parseInt(PANEL?.slice(1) ?? '', 16);

/**
 * The text of each row of a frame as the terminal shows it, and the ground of each cell, one
 * character a cell: `P` the panel colour, `.` the terminal colour, `?` any other colour.
 */
async function readFrame(
  frame: string,
  widths: readonly number[],
): Promise<{ text: string[]; ground: string[] }> {
  await new Promise<void>((resolve) => terminal.write(`\x1b[0m\x1b[H\x1b[2J${frame}`, resolve));
  const reused = terminal.buffer.active.getNullCell();
  const rows = widths.map((_, row) => terminal.buffer.active.getLine(row));
  return {
    text: rows.map((line) => line?.translateToString(true) ?? ''),
    ground: rows.map((line, row) =>
      Array.from({ length: widths[row] ?? 0 }, (_, column) => {
        const cell = line?.getCell(column, reused);
        if (cell === undefined || cell.isBgDefault()) return '.';
        return cell.isBgRGB() && (cell.getBgColor() & 0xffffff) === panelBg ? 'P' : '?';
      }).join(''),
    ),
  };
}

/** The text a notice reads as, edges included, built from its layout and the tier's glyphs. */
function shapeOf(layout: NoticeLayout, tier: Tier): string[] {
  const glyphs = TIERS[tier];
  const lead = glyphs.lead[layout.severity];
  const textCells = layout.width - 4 - getTerminalCellWidth(lead);
  const [start, end] = layout.form === 'framed' ? [glyphs.frame[4], glyphs.frame[4]] : glyphs.bars;
  const rows = layout.rows.map(({ text }, index) => {
    const pad = ' '.repeat(textCells - getTerminalCellWidth(text));
    const indent = index === 0 ? lead : ' '.repeat(getTerminalCellWidth(lead));
    return `${start} ${indent}${text}${pad} ${end}`;
  });
  if (layout.form === 'bars') return rows;
  const rule = glyphs.frame[5].repeat(layout.width - 2);
  return [
    `${glyphs.frame[0]}${rule}${glyphs.frame[1]}`,
    ...rows,
    `${glyphs.frame[2]}${rule}${glyphs.frame[3]}`,
  ];
}

describe('layoutNotice', () => {
  // The notice of a graphical editor in the 58 cells of a 60-column run screen, on a plan card that
  // leaves it one row.
  it('keeps the first words of a marked notice cut to one row and counts the rows it hides', () => {
    const layout = layoutNotice(
      'plan.json open in cursor. Close the file to apply changes.',
      'info',
      {
        maxWidth: 58,
        maxRows: 1,
        markOmitted: true,
      },
    );

    expect(layout.rows).toEqual([{ text: 'plan.json open in cursor. Close the file to apply …' }]);
    expect(layout.omittedRows).toBe(1);
  });
});

describe('Notice ground', () => {
  it('paints the frame of a saved-setting notice in the panel colour, as the panel around it', async () => {
    forceUnicodeGlyphs();
    const width = 70;
    const notice = layoutPanelNotice({ message: SAVED, severity: 'info' }, { width, maxRows: 3 });
    if (notice === null) throw new Error('the saved message lays out a notice');
    expect(notice.form).toBe('framed');

    const frame = renderToString(hostOf('panel', width, notice), { columns: width });

    expect((await readFrame(frame, Array(notice.height).fill(width))).ground).toEqual(
      Array.from({ length: notice.height }, () => 'P'.repeat(width)),
    );
  });

  it('leaves a framed notice on a bare screen in the terminal colour', async () => {
    forceUnicodeGlyphs();
    const width = 56;
    const notice = layoutNotice(SAVED, 'warning', { maxWidth: width, maxRows: 4 });
    expect(notice.form).toBe('framed');

    const frame = renderToString(hostOf('bare', width, notice), { columns: width });

    expect((await readFrame(frame, Array(notice.height).fill(width))).ground).toEqual(
      Array.from({ length: notice.height }, () => '.'.repeat(width)),
    );
  });

  // Every notice a screen can show: both glyph tiers, each tone, a frame or bars, one row or many,
  // from the narrowest notice to a 120-column screen. Inside a panel no cell keeps the terminal
  // colour; on a bare screen a frame paints nothing and bars paint only their own strip.
  const widths = Array.from({ length: 120 - 12 + 1 }, (_, index) => 12 + index);
  it.each(
    (Object.keys(TIERS) as Tier[]).flatMap((tier) =>
      (['info', 'warning', 'error'] as const satisfies FeedbackSeverity[]).flatMap((severity) =>
        MESSAGES.map((message) => ({ tier, severity, ...message })),
      ),
    ),
  )(
    'gives every cell of every $tier $severity $name notice the ground of the surface it stands on',
    async ({ tier, severity, message, links }) => {
      TIERS[tier].use();
      if (links) process.env.FORCE_HYPERLINK = '1';
      else delete process.env.FORCE_HYPERLINK;
      const textMisses: string[] = [];
      const groundMisses: string[] = [];
      let linkedFrames = 0;
      for (let maxRows = 1; maxRows <= 5; maxRows += 1) {
        const cases = widths.map((width) => ({
          width,
          layout: layoutNotice(message, severity, { maxWidth: width, maxRows }),
        }));
        for (const host of ['panel', 'bare'] as const) {
          const frame = renderToString(
            <Box flexDirection="column">
              {cases.map(({ width, layout }) => (
                <Box key={width}>{hostOf(host, width, layout)}</Box>
              ))}
            </Box>,
            { columns: 120 },
          );
          if (frame.includes('\x1b]8;;file:')) linkedFrames += 1;
          const { text: lines, ground } = await readFrame(
            frame,
            cases.flatMap(({ width, layout }) => Array(layout.height).fill(width)),
          );
          let top = 0;
          for (const { width, layout } of cases) {
            const label = `rows≤${maxRows} ${width}w ${layout.form} ${host}`;
            const text = lines.slice(top, top + layout.height).map((line) => line.trim());
            if (text.join('\n') !== shapeOf(layout, tier).join('\n')) {
              textMisses.push(`${label}: ${JSON.stringify(text)}`);
            }
            const holes = ground
              .slice(top, top + layout.height)
              .filter((row) =>
                host === 'panel'
                  ? row !== 'P'.repeat(width)
                  : layout.form === 'framed'
                    ? row !== '.'.repeat(width)
                    : !new RegExp(`^\\.*P{${layout.width}}\\.*$`).test(row),
              );
            if (holes.length > 0) groundMisses.push(`${label}: ${holes.join(' / ')}`);
            top += layout.height;
          }
        }
      }
      expect({ text: textMisses.slice(0, 6), ground: groundMisses.slice(0, 6) }).toEqual({
        text: [],
        ground: [],
      });
      expect([textMisses.length, groundMisses.length]).toEqual([0, 0]);
      expect(linkedFrames > 0).toBe(links);
    },
  );
});
