import { seedStaleDiscovery } from '#testing/helpers/factories/detection.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { acrossNoticeEdges } from '#testing/helpers/notice-text.js';
import { writeConfigYaml } from '#testing/helpers/config-io.js';
import { configStore } from '../../stores/project/config.js';
import { overlayStore } from '../../stores/ui/overlay.js';
import { feedbackStore } from '../../stores/ui/feedback.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { flushEffects, renderFeature, tick } from '#testing/helpers/ink.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { collectClickableZones } from '#testing/helpers/mouse-zones.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { cliDetectionFor } from '#testing/helpers/factories/detection.js';
import { detectionStore } from '../../stores/discovery/detection.js';
import { CREW_SEAT_LABELS, PLANNER_INHERITANCE } from '../../core/crew/identity.js';
import { SETTINGS_DEFS } from '../../core/settings/catalog.js';
import { glyph } from '../../lib/glyphs.js';
import { escapeRegExp } from '../../utils/regexp.js';
import { listRowLead } from '../../components/list-row/lead.js';
import { defaultTheme } from '../../components/theme.js';
import { paint } from '../../core/theme/paint.js';
import { _resetMouseZones } from '../../lib/terminal/mouse-zones.js';
import { SettingsOverlay } from './settings.js';

// The frames carry their SGR escapes only when chalk emits colour at all; a silent terminal would
// make every colour comparison agree by accident.
const originalForceColor = vi.hoisted(() => {
  const saved = process.env['FORCE_COLOR'];
  process.env['FORCE_COLOR'] = '3';
  return saved;
});

afterAll(() => {
  if (originalForceColor === undefined) delete process.env['FORCE_COLOR'];
  else process.env['FORCE_COLOR'] = originalForceColor;
});

/** The SGR parameters a run of text is painted with, read from the escape that opens it. */
function colorOf(frame: string, text: string): string | undefined {
  const before = frame.split(text)[0];
  return before?.split('\u001B[').at(-1)?.split('m')[0];
}

function inkOf(color: string | undefined): string | undefined {
  return colorOf(paint(color, 'x'), 'x');
}

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ENTER = String.fromCharCode(13);
const RAW_TEST_COMMAND = `safe${ESC}]8;;http://evil${BEL}${ESC}[31mcmd`;

const PLANNER_WITH_EFFORT = { kind: 'cli', tool: 'claude-code', effort: 'high' } as const;
const API_REVIEWER = {
  kind: 'api',
  provider: 'custom-endpoint',
  service: 'custom-endpoint',
  offering: 'payg',
  model: 'qwen3-coder',
  apiBase: 'https://api.example.test/v1',
  apiKey: 'test-key',
} as const;

let projectDir = '';

function seed(overrides?: Parameters<typeof makeConfig>[0]): void {
  configStore.__testReset({ projectDir, config: makeConfig(overrides) });
}

function renderAt(cols: number, rows: number) {
  terminalSizeStore.__testReset({ cols, rows, isSmall: cols < 120 });
  return renderFeature(<SettingsOverlay />, { cols, rows });
}

function frameLines(ui: { lastFrame: () => string }): string[] {
  return stripAnsiStyles(ui.lastFrame())
    .split('\n')
    .filter((line) => line.trim().length > 0);
}

function topBorderRow(lines: string[]): number {
  return lines.findIndex((line) => /^\s*[╭+]/.test(line));
}

function lineWith(lines: string[], needle: string): string | undefined {
  return lines.find((line) => line.includes(needle));
}

function indexOfLine(lines: string[], needle: string): number {
  return lines.findIndex((line) => line.includes(needle));
}

/** The rule above the help block carries the seat word too, and it is not a seat row. */
const RULE_ROW = / [─-]{3,}/;

/** The panel paints a border on both ends of every row; a row's own text is what lies between. */
function panelText(line: string): string {
  return line
    .replace(/^[^|│]*[|│]/, '')
    .replace(/[|│][^|│]*$/, '')
    .trimEnd();
}

function seatRowLines(lines: string[]): string[] {
  return lines
    .slice(indexOfLine(lines, 'Crew') + 1, indexOfLine(lines, 'Fallback'))
    .filter((line) => /\b(PLAN|BUILD|REVIEW)\b/.test(line) && !RULE_ROW.test(line));
}

describe('SettingsOverlay', () => {
  beforeEach(() => {
    projectDir = createTempDir('settings-overlay');
    seed({ validation: { testCommand: RAW_TEST_COMMAND } });
    overlayStore.reset();
    feedbackStore.reset();
    detectionStore.reset();
  });

  afterEach(() => {
    detectionStore.reset();
    cleanupTempDir(projectDir);
  });

  it('paints the Fallback section after Crew with one row per seat', async () => {
    const ui = renderAt(120, 40);
    await flushEffects();
    const lines = frameLines(ui);
    const fallbackHeader = indexOfLine(lines, 'Fallback');
    const tuningHeader = indexOfLine(lines, 'Tuning');
    const fallbackRows = lines
      .slice(fallbackHeader + 1, tuningHeader)
      .filter((line) => /\b(PLAN|BUILD|REVIEW)\b/.test(line));

    expect(fallbackHeader).toBeGreaterThan(indexOfLine(lines, 'REVIEW'));
    expect(fallbackHeader).toBeLessThan(tuningHeader);
    expect(fallbackRows).toHaveLength(3);
    for (const [index, label] of Object.values(CREW_SEAT_LABELS).entries()) {
      expect(fallbackRows[index]).toContain(label);
      expect(fallbackRows[index]).toContain('none · pause and ask');
    }

    ui.unmount();
  });

  it('marks the rows a one-row list hides at the end of the row it shows', async () => {
    const ui = renderAt(80, 8);
    await flushEffects();
    const lines = frameLines(ui);

    expect(lineWith(lines, 'BUILD')).toBeUndefined();
    expect(panelText(lineWith(lines, 'PLAN') ?? '')).toMatch(/PLAN .*\S {2,}↓ more$/u);

    ui.unmount();
  });

  describe('a one-row list keeps the value of the row it shows beside its mark', () => {
    /** The value, the list gap, then the mark at the end of the row. */
    const markedAfter = (value: string) =>
      new RegExp(`${escapeRegExp(value)} {2}(?:↑↓|↑|↓)(?: more)?$`, 'u');

    it.each([
      ['validation.testCommand', 'Test command', 'npm test'],
      ['workflow.isolation', 'Isolation', 'worktree'],
      ['validation.endChecks', 'End-of-run checks', glyph('check')],
    ])('shows the value of %s', async (focus, label, value) => {
      seed({ validation: { testCommand: 'npm test', endChecks: true } });
      overlayStore.open('settings', focus);
      const ui = renderAt(80, 8);
      await flushEffects();
      const lines = frameLines(ui);
      const row = panelText(lineWith(lines, label) ?? '');

      expect(lineWith(lines, 'PLAN')).toBeUndefined();
      expect(row, row).toMatch(markedAfter(value));

      ui.unmount();
    });

    it('shows the text typed into the row it edits', async () => {
      seed({ validation: { testCommand: 'npm test' } });
      overlayStore.open('settings', 'validation.testCommand');
      const ui = renderAt(80, 8);
      await flushEffects();
      ui.stdin.write(ENTER);
      await vi.waitFor(() => expect(lineWith(frameLines(ui), '⏎ confirm')).toBeDefined());
      const row = panelText(lineWith(frameLines(ui), 'Test command') ?? '');

      expect(row, row).toMatch(markedAfter(`[npm test${glyph('editCursor')}]`));

      ui.unmount();
    });

    it('keeps the arrows after typed text that fills the row', async () => {
      const command = 'npm run test -- --reporter=dot --run src/features/settings';
      seed({ validation: { testCommand: command } });
      overlayStore.open('settings', 'validation.testCommand');
      const ui = renderAt(48, 8);
      await flushEffects();
      ui.stdin.write(ENTER);
      await vi.waitFor(() => expect(lineWith(frameLines(ui), '⏎ confirm')).toBeDefined());
      const line = lineWith(frameLines(ui), '[npm run') ?? '';

      expect(panelText(line), line).toMatch(
        new RegExp(
          `${escapeRegExp(listRowLead('active'))}… {2}\\[npm run test -- \\S.*… {2}↑$`,
          'u',
        ),
      );
      // The row's two blank end cells and the panel's two cells of padding stay after the arrow.
      expect(line, line).toMatch(/↑ {4}[|│]$/u);

      ui.unmount();
    });
  });

  it('paints a BUILD fallback with the same identity as a seat', async () => {
    seed({
      implementer: {
        kind: 'cli',
        tool: 'claude-code',
        fallback: { tool: 'codex', model: 'gpt-5-codex', effort: 'high' },
      },
    });
    detectionStore.setDetection({ providers: [], cliTools: [cliDetectionFor('ready', 'codex')] });
    overlayStore.open('settings', 'fallback:build');
    const ui = renderAt(120, 40);
    await flushEffects();

    expect(stripAnsiStyles(ui.lastFrame())).toContain('Codex CLI · GPT-5 Codex · high');

    ui.unmount();
  });

  it.each([
    ['serves', ['ollama/llama3'], false],
    ['does not serve', ['lmstudio/qwen3'], true],
  ])(
    'notes a BUILD fallback on an OpenCode that stores no credential only when its model list %s the route',
    async (_case, models, noted) => {
      seed({
        implementer: {
          kind: 'cli',
          tool: 'claude-code',
          fallback: { tool: 'opencode', model: 'ollama/llama3' },
        },
      });
      seedStaleDiscovery({
        providers: [],
        cliTools: [
          cliDetectionFor('unauthenticated', 'opencode', { providerAuth: { kind: 'empty' } }),
        ],
        cliCatalogs: [{ tool: 'opencode', models: models.map((id) => ({ id })), probedAt: 1 }],
        fetchedAt: 1,
        validatedAt: 1,
        generation: 1,
        requestId: 1,
        contexts: { readiness: 'settings-r', modelsDev: 'settings-m', cliModels: 'settings-c' },
      });
      overlayStore.open('settings', 'fallback:build');
      const ui = renderAt(120, 40);
      await flushEffects();

      const lines = frameLines(ui);
      const build = lineWith(lines.slice(indexOfLine(lines, 'Fallback') + 1), 'BUILD');
      expect(build).toContain('OpenCode');
      expect(build?.includes('Needs sign-in')).toBe(noted);

      ui.unmount();
    },
  );

  it('marks an inherited REVIEW fallback with the planner it follows', async () => {
    seed({ planner: { kind: 'cli', tool: 'claude-code', fallback: { tool: 'codex' } } });
    detectionStore.setDetection({ providers: [], cliTools: [cliDetectionFor('ready', 'codex')] });
    const ui = renderAt(120, 40);
    await flushEffects();
    const lines = frameLines(ui);
    const fallbackRows = lines.slice(indexOfLine(lines, 'Fallback') + 1);

    expect(lineWith(fallbackRows, 'REVIEW')).toContain(
      `${PLANNER_INHERITANCE.mark} · OpenAI Codex CLI · auto`,
    );

    ui.unmount();
  });

  it('opens the BUILD fallback picker on Enter', async () => {
    overlayStore.open('settings', 'fallback:build');
    const ui = renderAt(120, 40);
    await flushEffects();

    ui.stdin.write(ENTER);
    await tick(20);

    expect(overlayStore.get().active).toBe('implementer-fallback-picker');
    ui.unmount();
  });

  it.each([undefined, 'seat:plan'])(
    'restores the BUILD fallback cursor after the picker closes from Settings focus %s',
    async (focus) => {
      overlayStore.open('settings', focus);
      const ui = renderAt(120, 40);
      await flushEffects();
      for (let index = 0; index < 4; index += 1) {
        ui.stdin.write('\u001b[B');
        await flushEffects();
      }
      expect(frameLines(ui).find((line) => RULE_ROW.test(line))).toMatch(/BUILD fallback [─-]{3,}/);

      ui.stdin.write(ENTER);
      await tick(20);
      expect(overlayStore.get().active).toBe('implementer-fallback-picker');
      ui.unmount();

      overlayStore.close();
      const returned = renderAt(120, 40);
      await flushEffects();
      const lines = frameLines(returned);
      const fallbackRows = lines.slice(
        indexOfLine(lines, 'Fallback') + 1,
        indexOfLine(lines, 'Tuning'),
      );
      returned.unmount();

      expect(lineWith(fallbackRows, 'BUILD')).toContain(`${glyph('liveBar')} BUILD`);
      expect(lines.find((line) => RULE_ROW.test(line))).toMatch(/BUILD fallback [─-]{3,}/);
    },
  );

  it('labels the selected BUILD fallback help and advertises its action', async () => {
    overlayStore.open('settings', 'fallback:build');
    const ui = renderAt(70, 40);
    await flushEffects();

    expect(frameLines(ui).find((line) => RULE_ROW.test(line))).toMatch(/BUILD fallback [─-]{3,}/);
    expect(stripAnsiStyles(ui.lastFrame())).toContain('⏎ change fallback');
    expect(stripAnsiStyles(ui.lastFrame())).toContain('None pauses the run and asks.');

    ui.unmount();
  });

  it('offers Context length while keeping advanced API and workflow settings in YAML', async () => {
    seed({
      implementer: { kind: 'api', timeout: 5000, contextLength: 8192 },
      workflow: { compactionFormat: 'structured' },
    });
    const ui = renderAt(120, 50);
    await flushEffects();

    const lines = frameLines(ui);
    expect(lineWith(lines, 'Context length')).toContain('8192');
    expect(lineWith(lines, 'Test command')).toBeDefined();
    for (const label of ['Temperature', 'Timeout', 'Compaction format']) {
      expect.soft(lineWith(lines, label), label).toBeUndefined();
    }
    ui.unmount();
  });

  it('opens on the crew block, above every tuning row', async () => {
    const ui = renderAt(120, 40);
    await flushEffects();
    const lines = frameLines(ui);

    const crew = [
      indexOfLine(lines, 'PLAN'),
      indexOfLine(lines, 'BUILD'),
      indexOfLine(lines, 'REVIEW'),
    ];
    expect(crew).toEqual([...crew].toSorted((a, b) => a - b));
    expect(crew[0]).toBeGreaterThan(indexOfLine(lines, 'Crew'));
    for (const index of crew) expect(index).toBeLessThan(indexOfLine(lines, 'Context length'));

    ui.unmount();
  });

  it('renders the Workflow section above the Validation section', async () => {
    overlayStore.open('settings', 'validation.endChecks');
    const ui = renderAt(120, 40);
    await flushEffects();
    const lines = frameLines(ui);

    const workflowRowIndex = indexOfLine(lines, 'Isolation');
    const validationRowIndex = indexOfLine(lines, 'End-of-run checks');

    expect(workflowRowIndex).toBeGreaterThan(-1);
    expect(validationRowIndex).toBeGreaterThan(-1);
    expect(workflowRowIndex).toBeLessThan(validationRowIndex);

    ui.unmount();
  });

  it('moves the mounted cursor and filter when the active overlay opens with a new focus', async () => {
    overlayStore.open('settings', 'seat:plan');
    const ui = renderAt(120, 40);
    await flushEffects();
    expect(lineWith(frameLines(ui), 'PLAN')).toContain(`${glyph('liveBar')} PLAN`);

    ui.stdin.write('context');
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame())).toContain(`${listRowLead('active')}Context length`);
    overlayStore.setExclusive(true);

    overlayStore.open('settings', 'seat:build');
    await flushEffects();
    expect(lineWith(frameLines(ui), 'BUILD')).toContain(`${glyph('liveBar')} BUILD`);
    expect(lineWith(frameLines(ui), 'PLAN')).not.toContain(`${glyph('liveBar')} PLAN`);
    expect(overlayStore.get()).toEqual({
      active: 'settings',
      focus: 'seat:build',
      exclusive: true,
      stack: [],
    });

    ui.stdin.write('context');
    await flushEffects();
    overlayStore.open('settings', 'seat:build');
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame())).toContain(`${listRowLead('active')}Context length`);
    expect(lineWith(frameLines(ui), 'PLAN')).toBeUndefined();

    overlayStore.open('settings', 'filter:workflow');
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame())).toContain('workflow');
    expect(lineWith(frameLines(ui), 'Isolation')).toBeDefined();
    expect(lineWith(frameLines(ui), 'Context length')).toBeUndefined();

    overlayStore.open('settings');
    await flushEffects();
    expect(lineWith(frameLines(ui), 'PLAN')).toContain(`${glyph('liveBar')} PLAN`);
    expect(overlayStore.get()).toEqual({
      active: 'settings',
      focus: undefined,
      exclusive: true,
      stack: [],
    });
    ui.stdin.write(ESC);
    await flushEffects();
    expect(overlayStore.get().active).toBe('none');
    ui.unmount();
  });

  it.each(['seat:plan', 'seat:build', 'seat:review'])(
    'keeps all three seat rows on screen at 60x18 with the cursor on %s',
    async (focus) => {
      seed({ planner: PLANNER_WITH_EFFORT });
      overlayStore.open('settings', focus);
      const ui = renderAt(60, 18);
      await flushEffects();
      const lines = frameLines(ui);

      expect(lineWith(lines, 'PLAN')).toBeDefined();
      expect(lineWith(lines, 'BUILD')).toBeDefined();
      expect(lineWith(lines, 'REVIEW')).toBeDefined();

      ui.unmount();
    },
  );

  it('hides the YAML-only escalation tier at 60x18', async () => {
    seed({
      planner: PLANNER_WITH_EFFORT,
      reviewer: API_REVIEWER,
      escalation: {
        intermediateProvider: 'ollama',
        intermediateModel: 'llama3.1',
      },
    });
    const ui = renderAt(60, 18);
    await flushEffects();
    const lines = frameLines(ui);

    expect(lineWith(lines, 'escalate')).toBeUndefined();
    expect(lineWith(lines, 'REVIEW')).toBeDefined();

    ui.unmount();
  });

  it('renders 3 crew rows and Enter opens the seat picker with no geometry jump', async () => {
    seed({
      planner: { kind: 'cli', tool: 'claude-code', model: 'claude-sonnet-4' },
      reviewer: API_REVIEWER,
    });
    overlayStore.open('settings', 'seat:plan');
    const ui = renderAt(120, 40);
    await flushEffects();

    const beforeLines = stripAnsiStyles(ui.lastFrame()).split('\n');
    const crewLinesBefore = seatRowLines(beforeLines);
    expect(crewLinesBefore).toHaveLength(3);

    ui.stdin.write(ENTER);
    await vi.waitFor(() => {
      expect(overlayStore.get().active).toBe('planner-picker');
      expect(overlayStore.get().focus).toBe('seat:plan:effort');
    });
    await flushEffects();

    const afterLines = stripAnsiStyles(ui.lastFrame()).split('\n');
    expect(afterLines).toHaveLength(beforeLines.length);
    expect(seatRowLines(afterLines)).toEqual(crewLinesBefore);

    ui.unmount();
  });

  it('hides the crew block behind a filter that only matches a tuning row', async () => {
    const ui = renderAt(120, 40);
    await flushEffects();
    ui.stdin.write('context');
    await tick(20);
    const lines = frameLines(ui);

    expect(lineWith(lines, 'Context length')).toBeDefined();
    for (const seat of ['PLAN', 'BUILD', 'REVIEW']) expect(lineWith(lines, seat)).toBeUndefined();

    ui.unmount();
  });

  it('names no ↑↓ key while a filter leaves one row', async () => {
    const ui = renderAt(120, 40);
    await flushEffects();
    ui.stdin.write('context');
    await tick(20);
    const lines = frameLines(ui);

    expect(lineWith(lines, 'Context length')).toBeDefined();
    expect(panelText(lineWith(lines, 'esc close') ?? '').trim()).toBe('⏎ edit · esc close');
    expect(lines.join('\n')).not.toContain('↑↓');

    ui.unmount();
  });

  it('keeps one seat under a seat filter', async () => {
    seed({ planner: PLANNER_WITH_EFFORT });
    const ui = renderAt(120, 40);
    await flushEffects();
    ui.stdin.write('plan');
    await tick(20);
    const lines = frameLines(ui);

    expect(lineWith(lines, 'PLAN')).toBeDefined();
    expect(lineWith(lines, 'BUILD')).toBeUndefined();
    expect(lineWith(lines, 'REVIEW')).toBeUndefined();

    ui.unmount();
  });

  it('does not offer an escalation row or picker', async () => {
    const ui = renderAt(120, 40);
    await flushEffects();

    expect(lineWith(frameLines(ui), 'escalate')).toBeUndefined();

    ui.unmount();
  });

  it('lands the cursor on the seat the caller named', async () => {
    overlayStore.open('settings', 'seat:build');
    const ui = renderAt(120, 40);
    await flushEffects();
    ui.stdin.write(ENTER);
    await flushEffects();

    expect(overlayStore.get().active).toBe('implementer-picker');

    ui.unmount();
  });

  it('reproduces a typed filter from a filter focus', async () => {
    overlayStore.open('settings', 'filter:context');
    const ui = renderAt(120, 40);
    await flushEffects();
    const lines = frameLines(ui);

    expect(lineWith(lines, 'Context length')).toBeDefined();
    expect(lineWith(lines, 'PLAN')).toBeUndefined();

    ui.unmount();
  });

  it('keeps the frame height identical between a 1-line and a 2-line description row', async () => {
    // Inner width at 70 cols / roomy density is 60 cells (70 - 4 - OVERLAY_FRAME_COLS).
    const shortDef = SETTINGS_DEFS.find((def) => def.id === 'workflow.isolation');
    const longDef = SETTINGS_DEFS.find((def) => def.id === 'workflow.approve');
    expect(shortDef?.description.length).toBeLessThanOrEqual(60);
    expect(longDef?.description.length).toBeGreaterThan(60);

    overlayStore.open('settings', 'workflow.isolation');
    const shortUi = renderAt(70, 40);
    await flushEffects();
    const shortFrame = stripAnsiStyles(shortUi.lastFrame()).split('\n');
    shortUi.unmount();

    overlayStore.open('settings', 'workflow.approve');
    const longUi = renderAt(70, 40);
    await flushEffects();
    const longFrame = stripAnsiStyles(longUi.lastFrame()).split('\n');
    longUi.unmount();

    expect(
      shortFrame.some((line) => line.includes('Where the build seat writes its changes')),
    ).toBe(true);
    const wrapStart = longFrame.findIndex((line) => line.includes('Whether the plan waits'));
    expect(wrapStart).toBeGreaterThan(-1);
    expect(longFrame[wrapStart]).not.toContain('starts');
    expect(longFrame[wrapStart + 1]).toContain('starts');
    expect(longFrame).toHaveLength(shortFrame.length);
    expect(topBorderRow(shortFrame)).toBeGreaterThanOrEqual(0);
    expect(topBorderRow(longFrame)).toBe(topBorderRow(shortFrame));
  });

  it.each([
    [120, 40],
    [80, 24],
    [60, 18],
  ])('closes the panel border at %ix%i', async (cols, rows) => {
    const ui = renderAt(cols, rows);
    await flushEffects();
    const lines = frameLines(ui);

    // A corner opens the line on both glyph tiers: `╭`/`╰` on unicode, `+` on the ascii tier a
    // non-TTY test host resolves. Two of them, with the last line one, means nothing spilled.
    const cornerLine = /^\s*[╭╰+]/;
    expect(lines.filter((line) => cornerLine.test(line))).toHaveLength(2);
    expect(lines.at(-1)).toMatch(cornerLine);

    ui.unmount();
  });

  it('strips terminal controls from the edit-buffer view while preserving the saved value', async () => {
    overlayStore.open('settings', 'validation.testCommand');
    const ui = renderAt(100, 40);
    await flushEffects();

    ui.stdin.write(ENTER);
    await tick(20);

    const frame = stripAnsiStyles(ui.lastFrame());
    expect(frame).toContain('safecmd');
    expect(frame).not.toContain('evil');
    expect(frame).not.toContain(`${ESC}]`);
    expect(frame).not.toContain(BEL);
    expect(configStore.get().config?.validation?.testCommand).toBe(RAW_TEST_COMMAND);

    ui.unmount();
  });

  describe('a row that REVIEW None makes read-only', () => {
    const REASON = 'Read-only while REVIEW is None: no review runs.';

    // A notice may wrap the reason over its rows, so its words are read across the panel edges.
    function reasonCount(ui: { lastFrame: () => string }): number {
      return acrossNoticeEdges(stripAnsiStyles(ui.lastFrame())).split(REASON).length - 1;
    }

    it('advertises no action key on the row', async () => {
      seed({ reviewer: 'none' });
      overlayStore.open('settings', 'validation.endChecks');
      const ui = renderAt(120, 40);
      await flushEffects();

      const frame = stripAnsiStyles(ui.lastFrame());
      expect(frame).toContain('↑↓ select · esc close');
      expect(frame).not.toContain('space toggle');

      ui.unmount();
    });

    it.each([
      [60, 12, 'Enter', 'drops', ENTER],
      [60, 12, 'Space', 'drops', ' '],
      [56, 15, 'Enter', 'cuts', ENTER],
      [56, 15, 'Space', 'cuts', ' '],
    ])(
      'names the reason at %ix%i when the user presses %s on a read-only row whose help the block %s',
      async (cols, rows, _key, _block, input) => {
        seed({ reviewer: 'none', validation: { endChecks: true } });
        overlayStore.open('settings', 'validation.endChecks');
        const ui = renderAt(cols, rows);
        await flushEffects();
        expect(reasonCount(ui)).toBe(0);

        ui.stdin.write(input);

        await vi.waitFor(() => {
          expect(reasonCount(ui)).toBe(1);
        });
        expect(feedbackStore.get()).toEqual({ message: REASON, severity: 'error' });
        expect(configStore.get().config?.validation.endChecks).toBe(true);

        ui.unmount();
      },
    );

    it.each([
      [60, 18],
      [80, 24],
      [120, 40],
    ])('shows the lock reason once after ⏎ on a read-only row at %ix%i', async (cols, rows) => {
      seed({ reviewer: 'none', validation: { endChecks: true } });
      overlayStore.open('settings', 'validation.endChecks');
      const ui = renderAt(cols, rows);
      await flushEffects();

      expect(reasonCount(ui)).toBe(1);
      expect(stripAnsiStyles(ui.lastFrame())).not.toContain('SPLITBRIEF runs the project gate');

      ui.stdin.write(ENTER);
      await tick(20);

      expect(reasonCount(ui)).toBe(1);
      expect(feedbackStore.get()).toEqual({ message: null, severity: 'info' });
      expect(configStore.get().config?.validation.endChecks).toBe(true);

      ui.unmount();
    });

    it('refuses Space on a read-only row while the help shows the reason once', async () => {
      seed({ reviewer: 'none', validation: { endChecks: true } });
      overlayStore.open('settings', 'validation.endChecks');
      const ui = renderAt(120, 40);
      await flushEffects();

      ui.stdin.write(' ');
      await tick(20);

      expect(reasonCount(ui)).toBe(1);
      expect(feedbackStore.get()).toEqual({ message: null, severity: 'info' });
      expect(configStore.get().config?.validation.endChecks).toBe(true);

      ui.unmount();
    });

    it('refuses a row click on a read-only row while the help shows the reason once', async () => {
      _resetMouseZones();
      seed({ reviewer: 'none', validation: { endChecks: true } });
      overlayStore.open('settings', 'validation.endChecks');
      const ui = renderAt(120, 40);
      await flushEffects();

      collectClickableZones({ cols: 120, rows: 40 }).get('list-row:validation.endChecks')?.();
      await tick(20);

      expect(reasonCount(ui)).toBe(1);
      expect(feedbackStore.get()).toEqual({ message: null, severity: 'info' });
      expect(configStore.get().config?.validation.endChecks).toBe(true);

      ui.unmount();
    });
  });

  it('does not toggle a setting with Space when no setting row is visible', async () => {
    seed({ validation: { endChecks: true } });
    overlayStore.open('settings', 'validation.endChecks');
    expect(configStore.get().config?.validation.endChecks).toBe(true);

    const ui = renderAt(100, 7);
    await flushEffects();
    expect(ui.lastFrame()).not.toContain('End-of-run checks');

    ui.stdin.write(' ');
    await tick(20);

    expect(configStore.get().config?.validation.endChecks).toBe(true);
    ui.unmount();
  });

  it('toggles the focused setting when one row fits at eight rows', async () => {
    seed({ validation: { endChecks: true } });
    overlayStore.open('settings', 'validation.endChecks');
    const ui = renderAt(100, 8);
    try {
      await flushEffects();
      expect(stripAnsiStyles(ui.lastFrame())).toContain('End-of-run checks');
      ui.stdin.write(' ');
      await vi.waitFor(() =>
        expect(feedbackStore.get().message).toContain('End-of-run checks · off'),
      );
      expect(configStore.get().config?.validation.endChecks).toBe(false);
    } finally {
      ui.unmount();
    }
  });

  it('names the context-length row after the implementer kind', async () => {
    const cliImplementer = makeConfig({
      implementer: { kind: 'cli', tool: 'claude-code', model: 'claude-sonnet' },
    });
    const def = SETTINGS_DEFS.find((entry) => entry.id === 'implementer.contextLength');
    const kindLabel = def?.readLabel?.(cliImplementer);
    expect(kindLabel).toBeDefined();
    expect(kindLabel).not.toBe(def?.label);

    configStore.__testReset({ projectDir: '/tmp/project', config: cliImplementer });
    overlayStore.open('settings', 'implementer.contextLength');
    const ui = renderAt(100, 40);
    await tick(20);

    const frame = stripAnsiStyles(ui.lastFrame());
    expect(frame).toContain(kindLabel);
    expect(frame).not.toContain(def?.label);

    ui.unmount();
  });

  it('shows a neutral message in the neutral ink, not in the success ink', async () => {
    const message = 'Unknown command: /setings. Did you mean /settings?';
    feedbackStore.setInfo(message);
    const ui = renderAt(120, 40);
    await flushEffects();

    const frame = ui.lastFrame();
    expect(stripAnsiStyles(frame)).toContain(message);
    expect(colorOf(frame, message)).toBe(inkOf(defaultTheme.textDim));

    ui.unmount();
  });

  it('frames an error under the list as the one notice, its glyph and frame in the error ink', async () => {
    const message = 'Could not save the settings: permission denied';
    feedbackStore.setError(message);
    const ui = renderAt(120, 40);
    await flushEffects();

    const lines = stripAnsiStyles(ui.lastFrame()).split('\n');
    const row = indexOfLine(lines, message);
    const failed = glyph('statusFailed');
    const notice = panelText(lines[row] ?? '').trim();
    expect(
      notice
        .replace(/^[|│] /u, '')
        .replace(/ [|│]$/u, '')
        .trimEnd(),
    ).toBe(`${failed} ${message}`);
    expect(panelText(lines[row - 1] ?? '').trim()).toMatch(/^[╭+][─-]+[╮+]$/u);
    expect(panelText(lines[row + 1] ?? '').trim()).toMatch(/^[╰+][─-]+[╯+]$/u);
    const rawRow = ui.lastFrame().split('\n')[row] ?? '';
    expect(colorOf(rawRow, failed)).toBe(inkOf(defaultTheme.error));
    expect(colorOf(rawRow, message)).toBe(inkOf(defaultTheme.text));

    ui.unmount();
  });

  it('renders the title through OverlayPanel chrome', async () => {
    const ui = renderAt(100, 40);
    await tick(20);

    const frame = stripAnsiStyles(ui.lastFrame());
    expect(frame).toContain('Settings');
    expect(frame).toContain('esc close');

    ui.unmount();
  });

  it('runs the filter straight under the title, with no row between them', async () => {
    const ui = renderAt(100, 40);
    await tick(20);
    const lines = stripAnsiStyles(ui.lastFrame()).split('\n');

    expect(indexOfLine(lines, 'Type to filter…')).toBe(indexOfLine(lines, 'Settings') + 1);

    ui.unmount();
  });

  it('heads the help block with a rule carrying the highlighted row label', async () => {
    overlayStore.open('settings', 'workflow.approve');
    const ui = renderAt(100, 40);
    await tick(20);
    const lines = frameLines(ui);
    const rule = lines.find((line) => RULE_ROW.test(line));

    expect(rule).toMatch(/Plan approval [─-]{3,}/);
    expect(indexOfLine(lines, 'Whether the plan waits')).toBe(lines.indexOf(rule ?? '') + 1);

    ui.unmount();
  });

  it('names the seat, not the row key, on the rule above a crew help block', async () => {
    overlayStore.open('settings', 'seat:build');
    const ui = renderAt(100, 40);
    await tick(20);

    expect(frameLines(ui).find((line) => RULE_ROW.test(line))).toMatch(/BUILD [─-]{3,}/);

    ui.unmount();
  });

  it('offers no mode row, whatever mode the config still names', async () => {
    seed({ workflow: { mode: 'speckit' } });
    overlayStore.open('settings', 'filter:workflow');
    const ui = renderAt(100, 40);
    await tick(20);
    const frame = stripAnsiStyles(ui.lastFrame());

    expect(frame).toContain('Plan approval');
    expect(frame).not.toMatch(/\bMode\b/);
    expect(frame).not.toContain('speckit');

    ui.unmount();
  });

  it.each([
    ['workflow.approve', 'space cycle'],
    ['validation.endChecks', 'space toggle'],
    ['validation.testCommand', '⏎ edit'],
  ])('advertises %s as %s in the legend', async (focus, hint) => {
    overlayStore.open('settings', focus);
    const ui = renderAt(100, 40);
    await tick(20);

    expect(stripAnsiStyles(ui.lastFrame())).toContain(`↑↓ select · ${hint} · esc close`);

    ui.unmount();
  });

  it('sheds whole legend keys instead of cutting one at 40 columns', async () => {
    overlayStore.open('settings');
    const ui = renderAt(40, 30);
    await tick(20);

    expect(
      panelText(lineWith(frameLines(ui), '↑↓ select') ?? '').trim(),
      stripAnsiStyles(ui.lastFrame()),
    ).toBe('↑↓ select · ⏎ change seat');

    ui.unmount();
  });

  it('fits a long test command on one Settings row at 40x18', async () => {
    seed({
      validation: { testCommand: 'npm run test -- --project integration --reporter verbose' },
    });
    overlayStore.open('settings', 'validation.testCommand');
    const ui = renderAt(40, 18);
    try {
      await flushEffects();
      const lines = frameLines(ui);
      const row = lines.find((line) => line.includes(`${listRowLead('active')}Test co…`));
      expect(row).toMatch(/npm run test -…/u);
      expect(lines.filter((line) => line.includes('npm run test'))).toHaveLength(1);
      expect(lines.join('\n')).not.toContain('--reporter verbose');
      expect(lines.join('\n')).toContain('esc close');
    } finally {
      ui.unmount();
    }
  });

  it('reads an unset test command as auto', async () => {
    seed({ validation: { testCommand: undefined } });
    overlayStore.open('settings', 'validation.testCommand');
    const ui = renderAt(100, 40);
    await tick(20);

    const row = frameLines(ui).find(
      (line) => line.includes('Test command') && !RULE_ROW.test(line),
    );

    expect(panelText(row ?? '')).toMatch(/auto$/);

    ui.unmount();
  });

  // The commit strategy and branch creation are no longer values the config accepts, and spend is
  // read in `/usage` rather than switched on for a main screen that shows no figure. None has a row
  // to land on, by cursor or by click; the seats the user still chooses are untouched.
  it('offers no row for the retired commit strategy, branch creation or spend toggle', async () => {
    _resetMouseZones();
    overlayStore.open('settings', 'filter:workflow');
    const ui = renderAt(120, 40);
    await flushEffects();
    const lines = frameLines(ui);
    const zones = [...collectClickableZones({ cols: 120, rows: 40 }).keys()];

    expect(lineWith(lines, 'Commit strategy')).toBeUndefined();
    expect(lineWith(lines, 'Show spend')).toBeUndefined();
    expect(zones).not.toContain('list-row:workflow.git.commitStrategy');
    expect(zones).not.toContain('list-row:workflow.showSpend');

    expect(lineWith(lines, 'Create branch')).toBeUndefined();
    expect(zones).not.toContain('list-row:workflow.git.createBranch');

    ui.unmount();
  });

  it('keeps the build and review seats selectable beside the retired rows', async () => {
    _resetMouseZones();
    overlayStore.open('settings', 'seat:build');
    const ui = renderAt(120, 40);
    await flushEffects();
    const zones = [...collectClickableZones({ cols: 120, rows: 40 }).keys()];

    expect(zones).toContain('list-row:seat:build');
    expect(zones).toContain('list-row:seat:review');

    ui.unmount();
  });

  it('keeps the list rows clickable', async () => {
    _resetMouseZones();
    overlayStore.open('settings', 'validation.endChecks');
    const ui = renderAt(120, 40);
    await flushEffects();

    expect([...collectClickableZones({ cols: 120, rows: 40 }).keys()]).toContain(
      'list-row:validation.endChecks',
    );

    ui.unmount();
  });

  it.each([
    ['seat:plan', 'a one-line help'],
    ['workflow.isolation', 'a two-line help'],
  ])('leaves a blank row above the rule for %s (%s)', async (focus) => {
    overlayStore.open('settings', focus);
    const ui = renderAt(100, 40);
    await tick(20);
    const lines = stripAnsiStyles(ui.lastFrame()).split('\n');
    const rule = lines.findIndex((line) => RULE_ROW.test(line));

    expect(rule).toBeGreaterThan(0);
    expect(panelText(lines[rule - 1] ?? '')).toBe('');

    ui.unmount();
  });

  it('leaves the blank rows above the help block and stands the block on the bottom legend', async () => {
    overlayStore.open('settings', 'workflow.isolation');
    const ui = renderAt(100, 40);
    await tick(20);
    const lines = stripAnsiStyles(ui.lastFrame()).split('\n');
    const rule = lines.findIndex((line) => RULE_ROW.test(line));
    const options = indexOfLine(lines, 'worktree · staged copy · your checkout');
    const legend = indexOfLine(lines, '↑↓ select');

    expect(indexOfLine(lines, 'Where the build seat writes its changes')).toBe(rule + 1);
    expect(options).toBe(rule + 2);
    expect(legend).toBe(40 - 3);
    expect(legend - rule).toBeLessThanOrEqual(4);
    expect(panelText(lines[rule - 1] ?? '')).toBe('');
    expect(panelText(lines[rule - 2] ?? '')).toBe('');

    ui.unmount();
  });

  it.each([
    [120, 40],
    [80, 24],
  ])(
    'keeps the list, the help block and the legend on their rows as the selection walks every row at %ix%i',
    async (cols, rows) => {
      const ui = renderAt(cols, rows);
      try {
        await flushEffects();
        const labels: string[] = [];
        const places = new Set<string>();
        let lowestText = -1;
        for (let step = 0; step < 60; step += 1) {
          const lines = stripAnsiStyles(ui.lastFrame()).split('\n');
          const filter = indexOfLine(lines, 'Type to filter');
          const rule = lines.findIndex((line) => RULE_ROW.test(line));
          const legend = indexOfLine(lines, '↑↓ select');
          const label = panelText(lines[rule] ?? '')
            .trim()
            .replace(/ [─-]+$/u, '');
          // The last row loses no selection to ↓, and a list that wraps comes back to its first row.
          if (labels.includes(label)) break;
          labels.push(label);
          places.add(
            JSON.stringify({
              list: lines.findIndex((line, y) => y > filter && panelText(line).trim() !== ''),
              rule,
              text: panelText(lines[rule + 1] ?? '').trim() !== '',
              legend,
            }),
          );
          for (let y = rule + 1; y < legend; y += 1) {
            if (panelText(lines[y] ?? '').trim() !== '') lowestText = Math.max(lowestText, y);
          }
          ui.stdin.write('\u001b[B');
          await flushEffects();
        }
        const lines = stripAnsiStyles(ui.lastFrame()).split('\n');
        const legend = indexOfLine(lines, '↑↓ select');

        expect(labels).toContain('End-of-run checks');
        expect(labels.length).toBeGreaterThan(10);
        expect([...places]).toHaveLength(1);
        expect(legend).toBe(rows - 3);
        // The tallest help of all the rows fills the block down to the row above the legend.
        expect(lowestText).toBe(legend - 1);
      } finally {
        ui.unmount();
      }
    },
  );

  it.each([
    { cols: 60, rows: 18 },
    { cols: 80, rows: 24 },
  ])('fills the list up to the help block at $cols×$rows', async ({ cols, rows }) => {
    const ui = renderAt(cols, rows);
    try {
      await flushEffects();
      const lines = frameLines(ui);
      const end = lines.findIndex((line) => RULE_ROW.test(line));
      expect(lines[end - 1]).toContain('↓ more');
    } finally {
      ui.unmount();
    }
  });

  it('cuts a help that runs past the block on its own line, so the options of the row stay off it, at 60x18', async () => {
    seed();
    overlayStore.open('settings', 'workflow.isolation');
    const ui = renderAt(60, 18);
    try {
      await flushEffects();
      const lines = frameLines(ui);
      const rule = lines.findIndex((line) => /Isolation [─-]{3,}/u.test(line));
      const legend = indexOfLine(lines, 'esc close');

      expect(
        lines
          .slice(rule + 1, legend)
          .map(panelText)
          .map((line) => line.trim()),
      ).toEqual(['Where the build seat writes its changes; worktree', 'by default…']);
    } finally {
      ui.unmount();
    }
  });

  it('ends the scrollbar on the last list row at the end of the list, at every height', async () => {
    const misses: string[] = [];
    let endsWithBar = 0;
    for (let rows = 24; rows <= 46; rows += 1) {
      const ui = renderAt(80, rows);
      try {
        await flushEffects();
        ui.stdin.write('\u001b[F');
        await flushEffects();
        const lines = stripAnsiStyles(ui.lastFrame()).split('\n');
        const barCells = lines.map((line) => {
          const cells = Array.from(line.trimEnd());
          const cell = cells.at(-2) === ' ' ? cells.at(-3) : undefined;
          return cell === glyph('scrollTrack') || cell === glyph('scrollThumb') ? cell : '';
        });
        const marks = lines.flatMap((line, index) =>
          /[↑↓] (?:\d+ )?more/u.test(line) ? [index] : [],
        );
        const atEnd = !lines.some((line) => /↓ (?:\d+ )?more/u.test(line));
        const lastBarRow = barCells.findLastIndex((cell) => cell !== '');
        if (marks.some((index) => barCells[index] !== ''))
          misses.push(`${rows} rows: bar on a mark`);
        if (atEnd && lastBarRow >= 0) {
          endsWithBar += 1;
          if (barCells[lastBarRow] !== glyph('scrollThumb'))
            misses.push(`${rows} rows: thumb above the last row`);
        }
      } finally {
        ui.unmount();
      }
    }
    expect(misses).toEqual([]);
    expect(endsWithBar).toBeGreaterThan(0);
  });

  it('keeps the filter visible beside a full list at 60×18', async () => {
    const ui = renderAt(60, 18);
    try {
      await flushEffects();
      expect(stripAnsiStyles(ui.lastFrame())).toContain('Type to filter');
    } finally {
      ui.unmount();
    }
  });

  it('spends a blank row between sections only where the list has rows to spare', async () => {
    const roomy = renderAt(120, 40);
    await tick(20);
    const roomyLines = stripAnsiStyles(roomy.lastFrame()).split('\n');
    const roomyHeader = indexOfLine(roomyLines, 'Fallback');
    expect(roomyHeader).toBeGreaterThan(-1);
    // The list scrolls at this size, so the row may carry the scrollbar's own glyph.
    expect(
      panelText(roomyLines[roomyHeader - 1] ?? '')
        .replace(/[#█│]$/, '')
        .trimEnd(),
    ).toBe('');
    roomy.unmount();

    const tight = renderAt(80, 24);
    await tick(20);
    const tightLines = stripAnsiStyles(tight.lastFrame()).split('\n');
    const tightHeader = indexOfLine(tightLines, 'Fallback');
    expect(tightHeader).toBeGreaterThan(-1);
    expect(tightLines[tightHeader - 1]).toContain('REVIEW');
    tight.unmount();
  });

  describe('a hand edit of config.yaml made before Settings opens', () => {
    const build = (extra: Record<string, unknown> = {}) => ({
      planner: { kind: 'cli', tool: 'claude-code', model: 'claude-opus-4-1' },
      implementer: { kind: 'cli', tool: 'claude-code', model: 'claude-sonnet-4-5', ...extra },
    });

    async function openAfter(edit: () => void, focus?: string) {
      writeConfigYaml(projectDir, build());
      configStore.load(projectDir);
      edit();
      overlayStore.open('settings', focus);
      const ui = renderAt(120, 40);
      await flushEffects();
      return { ui, lines: frameLines(ui) };
    }

    it('shows a new BUILD model on the Crew row', async () => {
      const { ui, lines } = await openAfter(() =>
        writeConfigYaml(projectDir, build({ model: 'claude-haiku-4-5' })),
      );
      expect(lineWith(seatRowLines(lines), 'BUILD')).toContain('Haiku 4.5');
      ui.unmount();
    });

    it('shows a fallback-only edit on the Fallback row', async () => {
      detectionStore.setDetection({ providers: [], cliTools: [cliDetectionFor('ready', 'codex')] });
      const { ui } = await openAfter(
        () =>
          writeConfigYaml(
            projectDir,
            build({ fallback: { tool: 'codex', model: 'gpt-5-codex', effort: 'high' } }),
          ),
        'fallback:build',
      );
      expect(stripAnsiStyles(ui.lastFrame())).toContain('Codex CLI · GPT-5 Codex · high');
      ui.unmount();
    });

    it('shows a context-length-only edit on the Prompt budget row', async () => {
      const { ui, lines } = await openAfter(
        () => writeConfigYaml(projectDir, build({ context_length: 64000 })),
        'implementer.contextLength',
      );
      expect(lineWith(lines, 'Prompt budget')).toMatch(/64[,.\s]?000/);
      ui.unmount();
    });

    it('names an edit that does not load and keeps the crew it loaded', async () => {
      const { ui, lines } = await openAfter(() =>
        writeConfigYaml(projectDir, { ...build(), version: 2 }),
      );
      expect(feedbackStore.get().message).toContain('Unsupported config version: 2');
      expect(feedbackStore.get().message).toContain('SPLITBRIEF keeps the config it loaded before');
      expect(lineWith(seatRowLines(lines), 'BUILD')).toContain('Sonnet 4.5');
      ui.unmount();
    });
  });
});
