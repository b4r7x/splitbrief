import { defaultTheme, useTheme } from '../../components/theme.js';
import { ListEntry, planListEntries } from '../../components/list-row/rows.js';
import { getScrollViewportContentWidth } from '../../components/scrollbar.js';
import { NON_READY_CLI_READINESS_STATES } from '../../core/discovery/detection/tool.js';
import { overlayRect } from '../../core/navigation/overlay-rect.js';
import { formatPickerStatusLabel } from '../../core/readiness/cli-remediation.js';
import { CREW_PANEL_DENSITY } from './setup/crew-step.js';
import { Box } from 'ink';
import type { ReactElement } from 'react';
import { beforeAll, describe, expect, it } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { forceUnicodeGlyphs } from '#testing/helpers/glyphs.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { LIST_ROW_END, LIST_ROW_GAP } from '../../components/list-row/fit.js';
import {
  CREW_IDENTITY_SEPARATOR,
  CREW_LABEL_WIDTH,
  CREW_SEAT_LABELS,
  PLANNER_INHERITANCE,
} from '../../core/crew/identity.js';
import { crewRowKey, deriveCrewRows, type CrewRowKey } from '../../core/crew/rows.js';
import type { Config } from '../../core/schemas/config.js';
import { glyph, type GlyphName } from '../../lib/glyphs.js';
import { getTerminalCellWidth } from '../../utils/display-text/width.js';
import { CREW_IDENTITY_COLUMN, CREW_MARKER_GUTTER } from './format.js';
import { crewRowModel, CrewVerdictLine } from './row-view.js';

/** The label column starts here: cursor gutter (2). */
const LABEL_COLUMN = CREW_MARKER_GUTTER;

type BlockProps = Readonly<{ config: Config; width: number; cursor?: CrewRowKey }>;

function CrewBlock({ config, width, cursor }: BlockProps) {
  const rows = deriveCrewRows({ config });
  const theme = useTheme();
  const lines = planListEntries(
    rows.map((row) => crewRowModel(row, width, theme)),
    { width },
  );
  return (
    <Box flexDirection="column">
      {rows.map((row, i) => (
        <ListEntry
          key={crewRowKey(row)}
          width={width}
          lines={lines.get(i) ?? []}
          selected={crewRowKey(row) === cursor}
        />
      ))}
    </Box>
  );
}

async function linesFor(props: BlockProps): Promise<string[]> {
  const ui = renderFeature(<CrewBlock {...props} />, { cols: 120, rows: 40 });
  await flushEffects();
  const frame = stripAnsiStyles(ui.lastFrame() ?? '');
  ui.unmount();
  return frame.split('\n').filter((line) => line.trim() !== '');
}

async function firstLineOf(node: ReactElement): Promise<string> {
  const ui = renderFeature(node, { cols: 120, rows: 40 });
  await flushEffects();
  const frame = stripAnsiStyles(ui.lastFrame() ?? '');
  ui.unmount();
  return frame.split('\n')[0] ?? '';
}

function lineWith(lines: readonly string[], token: string): string {
  const found = lines.find((line) => line.includes(token));
  if (found === undefined) throw new Error(`No rendered row contains ${token}.`);
  return found;
}

/** Every seat on a local endpoint, so each row names its billing and the column has a word on all three. */

/** The cells before a seat identity in the row's name: the label and its gap. */
const IDENTITY_OFFSET = CREW_IDENTITY_COLUMN - CREW_MARKER_GUTTER;

const SEAT_CONFIGS = [
  makeConfig(),
  makeConfig({
    planner: { kind: 'cli', tool: 'claude-code', model: 'claude-sonnet-4' },
    implementer: {
      kind: 'api',
      provider: 'ollama',
      service: 'ollama',
      offering: 'local',
      model: 'qwen2.5-coder:7b',
      apiBase: 'http://127.0.0.1:11434/v1',
    },
    reviewer: { kind: 'cli', tool: 'codex', model: 'gpt-5.1-codex' },
  }),
  makeConfig({ implementer: { kind: 'cli', tool: 'opencode', model: 'openai/gpt-5' } }),
];

const SEAT_STATUSES = [...NON_READY_CLI_READINESS_STATES, 'model-required' as const].map((state) =>
  formatPickerStatusLabel({ state }),
);

/** The list widths of the Setup panel from 39 to 160 columns, with and without a scrollbar. */
const SETUP_WIDTHS = new Set<number>();
for (let cols = 39; cols <= 160; cols++) {
  const { innerWidth } = overlayRect({ cols, rows: 40, density: CREW_PANEL_DENSITY });
  SETUP_WIDTHS.add(innerWidth);
  SETUP_WIDTHS.add(getScrollViewportContentWidth(innerWidth, 'padding'));
}

describe('crew row view', () => {
  beforeAll(forceUnicodeGlyphs);

  it('marks only the cursor row in its gutter', async () => {
    const config = makeConfig();
    const cursored = lineWith(
      await linesFor({ config, width: 78, cursor: 'seat:plan' }),
      CREW_SEAT_LABELS.plan,
    );
    const plain = lineWith(await linesFor({ config, width: 78 }), CREW_SEAT_LABELS.plan);

    expect(plain.startsWith('  ')).toBe(true);
    expect(cursored.startsWith('  ')).toBe(false);
    expect(cursored.trimStart()).not.toBe(plain.trimStart());
  });

  it('spells the inherited review seat with the shared mark', async () => {
    const config = makeConfig();
    const lines = await linesFor({ config, width: 78 });
    const review = lineWith(lines, CREW_SEAT_LABELS.review);
    expect(review).toContain(PLANNER_INHERITANCE.mark);
  });

  it('gives every row a word in the label column, never a glyph alone', async () => {
    const lines = await linesFor({ config: makeConfig(), width: 78 });

    expect(lines.length).toBe(3);
    for (const line of lines) {
      expect(line.slice(LABEL_COLUMN, LABEL_COLUMN + CREW_LABEL_WIDTH).trim()).not.toBe('');
    }
  });

  it('paints one line per crew seat even when the seat sets a fallback', async () => {
    const lines = await linesFor({
      config: makeConfig({
        planner: { kind: 'cli', tool: 'claude-code', fallback: { tool: 'codex' } },
      }),
      width: 78,
    });

    expect(lines).toHaveLength(3);
    expect(lines.join('\n')).not.toContain('fallback');
    expect(
      lines.filter((line) => new RegExp(`^\\W*${CREW_SEAT_LABELS.plan}\\b`).test(line)),
    ).toHaveLength(1);
  });

  it('renders no tree or connector glyphs when there is no cursor row', async () => {
    const lines = await linesFor({ config: makeConfig(), width: 78 });
    const frame = lines.join('\n');
    const glyphNames: readonly GlyphName[] = ['stageDone', 'treeBranch', 'treeLast', 'treeMid'];
    const tiers = ['unicode', 'ascii'] as const;

    for (const name of glyphNames) {
      for (const tier of tiers) {
        expect(frame).not.toContain(glyph(name, tier));
      }
    }
  });

  it('plans a seat identity with each status as the row model fit it, from 39 to 160 columns', () => {
    const cut: string[] = [];
    for (const config of SEAT_CONFIGS) {
      for (const row of deriveCrewRows({ config })) {
        for (const status of SEAT_STATUSES) {
          for (const width of SETUP_WIDTHS) {
            const model = crewRowModel(row, width, defaultTheme, status);
            const [line] = planListEntries([model], { width }).get(0) ?? [];
            if (line?.name !== model.name.trimEnd()) cut.push(`${width}: ${line?.name} ${status}`);
          }
        }
      }
    }

    expect(cut).toEqual([]);
  });

  it('keeps the tool and the status whole on a seat, on the row under it when both do not fit, from 39 to 160 columns', () => {
    const problems: string[] = [];
    for (const config of SEAT_CONFIGS) {
      for (const row of deriveCrewRows({ config })) {
        for (const width of SETUP_WIDTHS) {
          // The seat with no status is the identity on a row of its own.
          const alone = crewRowModel(row, width, defaultTheme).name.trimEnd();
          const [lead = ''] = alone.slice(IDENTITY_OFFSET).split(CREW_IDENTITY_SEPARATOR);
          const head = alone.slice(0, IDENTITY_OFFSET) + lead;
          for (const status of SEAT_STATUSES) {
            const lines =
              planListEntries([crewRowModel(row, width, defaultTheme, status)], { width }).get(0) ??
              [];
            const [first, second] = lines;
            const shown = `${width} ${status}: ${lines.map((line) => `${line.name}|${line.trailing}`).join(' / ')}`;
            const fitsBeside =
              CREW_MARKER_GUTTER +
                getTerminalCellWidth(alone) +
                LIST_ROW_GAP +
                getTerminalCellWidth(status) +
                LIST_ROW_END <=
              width;
            if (
              first === undefined ||
              !`${first.name}${CREW_IDENTITY_SEPARATOR}`.startsWith(
                `${head}${CREW_IDENTITY_SEPARATOR}`,
              )
            ) {
              problems.push(`tool ${lead} cut: ${shown}`);
            }
            if (
              lines
                .filter((line) => line.trailing !== '')
                .map((line) => line.trailing)
                .join() !== status
            ) {
              problems.push(`status not whole once: ${shown}`);
            }
            if (lines.length > 2 || (fitsBeside && lines.length !== 1)) {
              problems.push(`${lines.length} rows: ${shown}`);
            }
            if (second !== undefined && (second.name !== '' || first?.name !== alone)) {
              problems.push(`the row under the identity holds more than the status: ${shown}`);
            }
          }
        }
      }
    }

    expect(problems).toEqual([]);
  });

  it('hangs the verdict line off the identity column', async () => {
    const verdict = await firstLineOf(<CrewVerdictLine verdict="cross-lab" width={78} />);

    expect(getTerminalCellWidth(verdict.trimEnd())).toBeLessThanOrEqual(78);
    expect(verdict.search(/\S/)).toBe(CREW_IDENTITY_COLUMN);
    expect(verdict.trim().split(/\s+/).length).toBeGreaterThan(1);
  });
});
