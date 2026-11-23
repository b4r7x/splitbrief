import { seedStaleDiscovery } from '#testing/helpers/factories/detection.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import chalk from 'chalk';
import { defaultTheme, ThemeProvider } from '../../../components/theme.js';
import { resolveTheme } from '../../../core/theme/resolve.js';
import { paint } from '../../../core/theme/paint.js';
import { CREW_LABEL_WIDTH } from '../../../core/crew/identity.js';
import { formatCollapsedSeatRows } from '../../../core/crew/seat-line/collapse.js';
import { CREW_SEAT_ROLES, deriveCrewSeats } from '../../../core/crew/seats.js';
import { flushEffects, renderFeature, tick } from '#testing/helpers/ink.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { getTerminalCellWidth } from '../../../utils/display-text/width.js';
import { configStore } from '../../../stores/project/config.js';
import { skillsStore } from '../../../stores/project/skills.js';
import { detectionStore } from '../../../stores/discovery/detection.js';
import type { Config } from '../../../core/schemas/config.js';
import { HomeSeatBlock } from './seat-block.js';

const DISCOVERY_CONTEXTS = {
  readiness: 'seat-block:readiness',
  modelsDev: 'seat-block:models-dev',
  cliModels: 'seat-block:cli-models',
};

const WIDTH = 76;
const originalColorLevel = chalk.level;

function seed(config: Config = makeConfig()): void {
  configStore.__testReset({ config, projectDir: '/tmp/home-seat-block-test' });
}

/** A discovery result has landed once: `fetchedAt` is what makes the seats warm. */
function warmDiscovery(): void {
  seedStaleDiscovery({
    providers: [],
    cliTools: [],
    fetchedAt: 100,
    validatedAt: 100,
    generation: 1,
    requestId: 1,
    contexts: DISCOVERY_CONTEXTS,
  });
}

async function renderBlock(
  rows: number,
  width = WIDTH,
  cols = 120,
  seatLineRows = 1,
): Promise<{ lines: string[]; unmount: () => void }> {
  const ui = renderFeature(
    <HomeSeatBlock rows={rows} width={width} seatLineRows={seatLineRows} />,
    { cols, rows },
  );
  await flushEffects();
  const lines = stripAnsiStyles(ui.lastFrame() ?? '')
    .split('\n')
    .filter((line) => line.trim().length > 0);
  return { lines, unmount: () => ui.unmount() };
}

describe('HomeSeatBlock', () => {
  beforeEach(() => {
    resetAllStores();
    seed();
    warmDiscovery();
  });

  afterEach(() => {
    chalk.level = originalColorLevel;
    resetAllStores();
  });

  it.each(['dark', 'light'] as const)(
    'dims collapsed seats until the first discovery result in %s',
    async (variant) => {
      chalk.level = 3;
      const theme = resolveTheme({ variant, level: 3, terminalBackground: undefined });
      for (const cold of [false, true]) {
        resetAllStores();
        const config = makeConfig();
        seed(config);
        if (!cold) warmDiscovery();
        const ui = renderFeature(
          <ThemeProvider theme={theme}>
            <HomeSeatBlock rows={18} width={WIDTH} seatLineRows={1} />
          </ThemeProvider>,
          { cols: 120, rows: 18 },
        );
        await tick(20);
        const spans = formatCollapsedSeatRows({
          rows: 1,
          planner: config.planner,
          build: config.implementer,
          reviewer: undefined,
          budget: WIDTH - 2,
        }).flat();
        if (cold) {
          expect(ui.lastFrame()).toContain(
            paint(theme.textDim, spans.map((span) => span.text).join('')),
          );
        } else {
          for (const span of spans) {
            expect(ui.lastFrame()).toContain(
              paint(
                span.seat === undefined ? theme.textDim : theme[CREW_SEAT_ROLES[span.seat]],
                span.text,
              ).replace('\u001b[39m', ''),
            );
          }
        }
        ui.unmount();
      }
    },
  );

  it('names all three seats plus a status line and fits the given width', async () => {
    const { lines, unmount } = await renderBlock(40);

    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain('PLAN');
    expect(lines[1]).toContain('BUILD');
    expect(lines[2]).toContain('REVIEW');
    expect(lines[2]).toContain('= PLAN');
    expect(lines[3]).toContain('skills: none (/skills) · seats: /crew');
    expect(lines[3]).not.toMatch(/\b(quick|standard|speckit)\b/);
    for (const line of lines) {
      expect(getTerminalCellWidth(line)).toBeLessThanOrEqual(WIDTH);
    }
    unmount();
  });

  it.each(['dark', 'light'] as const)(
    'dims expanded seats until the first discovery result in %s',
    async (variant) => {
      chalk.level = 3;
      const theme = resolveTheme({ variant, level: 3, terminalBackground: undefined });
      for (const cold of [false, true]) {
        resetAllStores();
        const config = makeConfig();
        seed(config);
        if (!cold) warmDiscovery();
        const ui = renderFeature(
          <ThemeProvider theme={theme}>
            <HomeSeatBlock rows={40} width={WIDTH} seatLineRows={1} />
          </ThemeProvider>,
          { cols: 120, rows: 40 },
        );
        await tick(20);
        const frame = ui.lastFrame() ?? '';
        for (const seat of deriveCrewSeats({ config })) {
          const identity = seat.id === 'review' ? '= PLAN' : seat.model;
          if (cold) {
            expect(frame).toContain(
              chalk
                .bold(paint(theme.textDim, seat.label.padEnd(CREW_LABEL_WIDTH)))
                .replace('\u001b[39m', '') + `  ${identity}`,
            );
          } else {
            expect(frame).toContain(paint(theme[CREW_SEAT_ROLES[seat.id]], identity));
          }
        }
        expect(stripAnsiStyles(frame).includes('detecting')).toBe(cold);
        ui.unmount();
      }
    },
  );

  it.each([18, 40])(
    'warms the mounted seats once and keeps them warm during refresh at %s rows',
    async (rows) => {
      chalk.level = 3;
      resetAllStores();
      const config = makeConfig();
      seed(config);
      const ui = renderFeature(<HomeSeatBlock rows={rows} width={WIDTH} seatLineRows={1} />, {
        cols: 120,
        rows,
      });
      await tick(20);
      expect(ui.lastFrame()).toContain(
        paint(defaultTheme.textDim, 'PLAN').replace('\u001b[39m', ''),
      );
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('detecting');

      warmDiscovery();
      await tick(20);
      for (const seat of deriveCrewSeats({ config })) {
        expect(ui.lastFrame()).toContain(
          paint(defaultTheme[CREW_SEAT_ROLES[seat.id]], seat.label).replace('\u001b[39m', ''),
        );
      }
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('detecting');

      detectionStore.beginRefresh({ contexts: DISCOVERY_CONTEXTS });
      await tick(20);
      for (const seat of deriveCrewSeats({ config })) {
        expect(ui.lastFrame()).toContain(
          paint(defaultTheme[CREW_SEAT_ROLES[seat.id]], seat.label).replace('\u001b[39m', ''),
        );
      }
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('detecting');
      ui.unmount();
    },
  );

  it('collapses to one seat line plus the status line below 24 rows', async () => {
    const { lines, unmount } = await renderBlock(18);

    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('PLAN');
    expect(lines[0]).toContain('BUILD');
    expect(lines[0]).toContain('REVIEW');
    expect(lines[1]).toContain('skills: none (/skills) · seats: /crew');
    unmount();
  });

  it('names the provider of each OpenCode route on the collapsed line', async () => {
    seed(
      makeConfig({
        planner: { kind: 'cli', tool: 'opencode', model: 'opencode-go/deepseek-v4.1-flash' },
        implementer: { kind: 'cli', tool: 'opencode', model: 'ollama-cloud/deepseek-v4.1-flash' },
        reviewer: { kind: 'cli', tool: 'opencode', model: 'opencode-go/deepseek-v4.1-flash' },
      }),
    );

    // The whole model line takes 130 cells; the tool line answers every narrower width.
    const { lines, unmount } = await renderBlock(18, 140, 140);

    expect(lines[0]?.trim()).toMatch(
      /^PLAN DeepSeek V4\.1 Flash via opencode-go · BUILD DeepSeek V4\.1 Flash via ollama-cloud\b/,
    );
    expect(getTerminalCellWidth(lines[0] ?? '')).toBeLessThanOrEqual(140);
    unmount();
  });

  it('names explicit-model seats by their tool when the model names do not fit', async () => {
    seed(
      makeConfig({
        planner: { kind: 'cli', tool: 'claude-code', model: 'opus' },
        implementer: { kind: 'cli', tool: 'claude-code', model: 'haiku' },
        reviewer: { kind: 'cli', tool: 'codex', model: 'gpt-5-codex' },
      }),
    );

    const narrow = await renderBlock(18, 50);
    expect(narrow.lines[0]?.trim()).toBe('PLAN claude · BUILD claude · REVIEW codex');
    narrow.unmount();

    const wide = await renderBlock(18, 60);
    expect(wide.lines[0]?.trim()).toBe('PLAN Opus 5.5 · BUILD Haiku 5.5 · REVIEW GPT-5 Codex');
    wide.unmount();
  });

  it('names the tool of each automatic seat on the collapsed line', async () => {
    seed(
      makeConfig({
        planner: { kind: 'cli', tool: 'claude-code' },
        implementer: { kind: 'agent', command: './agent.sh', model: 'auto' },
        reviewer: { kind: 'cli', tool: 'codex' },
      }),
    );

    const wide = await renderBlock(18, 100);
    expect(wide.lines[0]?.trim()).toBe(
      'PLAN Claude Code CLI · BUILD Agent · REVIEW OpenAI Codex CLI',
    );
    wide.unmount();

    const narrow = await renderBlock(18, 40, 120, 2);
    expect(narrow.lines.map((line) => line.trim())).toEqual([
      'PLAN Claude Code CLI · BUILD Agent',
      'REVIEW OpenAI Codex CLI',
      'skills: none (/skills) · seats: /crew',
    ]);
    narrow.unmount();
  });

  it('wraps the seats onto the rows it is given, each seat whole, instead of dropping one', async () => {
    const width = 40;

    const { lines, unmount } = await renderBlock(18, width, 120, 3);

    expect(lines.map((line) => line.trim())).toEqual([
      'PLAN Claude Code CLI',
      'BUILD Qwen2.5 Coder 7B · REVIEW = PLAN',
      'skills: none (/skills) · seats: /crew',
    ]);
    for (const line of lines) expect(getTerminalCellWidth(line)).toBeLessThanOrEqual(width);
    expect(lines.join('\n')).not.toContain('…');
    unmount();
  });

  it('names no seat on its one row rather than a part of the crew', async () => {
    const { lines, unmount } = await renderBlock(18, 40);

    expect(lines.map((line) => line.trim())).toEqual(['skills: none (/skills) · seats: /crew']);
    unmount();
  });

  it('wraps the models of each seat onto the rows it is given instead of naming bare tools', async () => {
    seed(
      makeConfig({
        planner: { kind: 'cli', tool: 'codex', model: 'gpt-6-astra', effort: 'xhigh' },
        implementer: { kind: 'cli', tool: 'antigravity', model: 'gemini-3.8-flash-high' },
        reviewer: { kind: 'cli', tool: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
      }),
    );

    const oneRow = await renderBlock(18, 56, 60, 1);
    expect(oneRow.lines[0]?.trim()).toBe('PLAN codex · BUILD agy · REVIEW codex');
    oneRow.unmount();

    const threeRows = await renderBlock(18, 56, 60, 3);
    expect(threeRows.lines.map((line) => line.trim())).toEqual([
      'PLAN GPT-6-Astra · BUILD Gemini 3.8 Flash',
      'REVIEW GPT-6.1-Sol',
      'skills: none (/skills) · seats: /crew',
    ]);
    threeRows.unmount();
  });

  it('shows a configured reviewer its own identity instead of the inheritance sentence', async () => {
    seed(
      makeConfig({
        reviewer: {
          kind: 'api',
          provider: 'custom-endpoint',
          apiBase: 'https://api.example.test/v1',
          apiKey: 'test-key',
          model: 'custom-reasoner',
        },
      }),
    );

    const { lines, unmount } = await renderBlock(40);

    expect(lines[2]).toContain('custom-endpoint');
    expect(lines[2]).not.toContain('= PLAN');
    unmount();
  });

  it('names REVIEW None instead of the inheritance sentence', async () => {
    seed(makeConfig({ reviewer: 'none' }));

    const { lines, unmount } = await renderBlock(40);

    expect(lines[2]).toMatch(/^\s*REVIEW\s+None\s*$/);
    unmount();
  });

  it('says it is still detecting tools without changing the row count', async () => {
    for (const rows of [24, 18]) {
      const warm = await renderBlock(rows);
      expect(warm.lines.join('\n')).not.toContain('detecting');
      warm.unmount();

      resetAllStores();
      seed();
      const cold = await renderBlock(rows);
      expect(cold.lines.join('\n')).toContain('detecting');
      expect(cold.lines).toHaveLength(warm.lines.length);
      cold.unmount();
      resetAllStores();
      seed();
      warmDiscovery();
    }
  });

  it('keeps both labeled commands when the selected skill names do not fit', async () => {
    resetAllStores();
    seed();
    const skills = ['Workflow conventions', 'Terminal layout'].map((name) => ({
      id: name.toLowerCase().replaceAll(' ', '-'),
      name,
      description: '',
      path: '/tmp/SKILL.md',
      scope: 'project' as const,
    }));
    skillsStore.setAvailable(skills);
    skillsStore.setSelected(new Set(skills.map(({ id }) => id)));

    const narrow = await renderBlock(18, 56);
    expect(narrow.lines[1]?.trim()).toBe('skills: /skills · detecting tools… · seats: /crew');
    narrow.unmount();

    const wide = await renderBlock(18, 96);
    expect(wide.lines[1]?.trim()).toBe(
      'skills: Workflow conventions, Terminal layout (/skills) · detecting tools… · seats: /crew',
    );
    wide.unmount();
  });
});
