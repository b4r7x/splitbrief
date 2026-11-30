import { seedStaleDiscovery } from '#testing/helpers/factories/detection.js';
import {
  existsSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdTestDeadlines } from '#testing/helpers/fake-timers.js';
import { flushEffects, renderFeature, tick } from '#testing/helpers/ink.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import { cliDetectionFor, failedDiscoveryResult } from '#testing/helpers/factories/detection.js';
import type { CliToolDetection, ProviderDetection } from '../../core/discovery/detection/tool.js';
import type { ReadinessCheck, ReadinessReport } from '../../core/readiness/types.js';
import type { AttachedInput } from '../../core/schemas/attachment.js';
import { loadConfig } from '../../core/config/load/io.js';
import { buildIsolationChecks } from '../../core/readiness/checks/isolation.js';
import { aggregateReadinessStatus, countReadinessChecks } from '../../core/readiness/status.js';
import { configPath, readConfigDocument } from '../../core/config/load/document.js';
import { CONFIG_FILE, sessionDir, SPLITBRIEF_DIR } from '../../core/paths.js';
import { computeCrewPresets } from '../../core/crew/presets.js';
import { readActive } from '../../core/sessions/active-pointer.js';
import { createInitialState } from '../../core/state/machine.js';
import { prepareNewSession } from '../../core/sessions/prepare.js';
import type { DetectionServiceResult } from '../../engine/detection/service/types.js';
import { createProductionDetectionDeps } from '../../engine/detection/deps.js';
import type { PrepareExecutionInput } from '../../engine/runners/prepare-execution/prepare.js';
import type {
  PreparationOutcome,
  PreparedExecution,
} from '../../engine/runners/prepare-execution/prepared.js';
import {
  approvalPromptStore,
  closeApprovalPrompt,
  openApprovalPrompt,
} from '../../stores/prompts/approval.js';
import { routerStore } from '../../stores/navigation/router.js';
import {
  continueRunInPlace,
  sessionSelectStore,
  type SessionSelectDeps,
} from '../../stores/navigation/session-select.js';
import { configStore } from '../../stores/project/config.js';
import { detectionStore } from '../../stores/discovery/detection.js';
import type {
  DiscoveryRefreshRequest,
  DiscoverySourceContexts,
} from '../../stores/discovery/model-cache/types.js';
import { feedbackStore } from '../../stores/ui/feedback.js';
import { overlayStore } from '../../stores/ui/overlay.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { getTerminalCellWidth } from '../../utils/display-text/width.js';
import { glyph } from '../../lib/glyphs.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import {
  __testResetProbeActivity,
  trackProbe,
  trackToolCheck,
} from '../../engine/probe-activity.js';
import { PreparationDetails } from '../preparation-gate.js';
import { SetupScreen, type SetupScreenDeps } from './setup.js';
import { readRunRecord } from '../../core/sessions/run/record-io.js';
import { PRESET_SECTION } from '../../features/crew/setup/list-plan.js';
import { testCliSeats } from '#testing/helpers/runner-gate.js';

vi.mock('../../lib/git/files.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/git/files.js')>()),
  checkIgnoredPaths: async () => [],
}));

const ENTER = '\r';
const ESC = '\u001B';
const DOWN = '\u001B[B';
const UP = '\u001B[A';
const BACKSPACE = '\u0008';
const OSC_LEAD = '\u001B]';
const HOSTILE_ERROR = 'Failed to save config: \u001B]0;pwned\u0007oops';
const CREW_TITLE = 'Set up your crew';
const DISCOVERY_CONTEXTS: DiscoverySourceContexts = {
  readiness: 'setup-readiness',
  modelsDev: 'setup-models-dev',
  cliModels: 'setup-cli-models',
};

const INSTALLED_RUNNERS: {
  cliTools: CliToolDetection[];
  providers: ProviderDetection[];
} = {
  cliTools: [cliDetectionFor('ready', 'claude-code'), cliDetectionFor('ready', 'codex')],
  providers: [],
};

function beginDiscovery(): DiscoveryRefreshRequest {
  return detectionStore.beginRefresh({ contexts: DISCOVERY_CONTEXTS });
}

function freshDiscovery(
  request: DiscoveryRefreshRequest,
  generation: number,
  rows: typeof INSTALLED_RUNNERS = INSTALLED_RUNNERS,
): void {
  const result: DetectionServiceResult = {
    providers: rows.providers,
    cliTools: rows.cliTools,
    catalog: {},
    cliModels: [],
    generation,
  };
  expect(detectionStore.publish({ result, request })).toBe(true);
}

function failedDiscovery(request: DiscoveryRefreshRequest, generation: number): void {
  expect(
    detectionStore.publish({ result: failedDiscoveryResult(request, generation), request }),
  ).toBe(true);
}

function report(checks: ReadinessCheck[]): ReadinessReport {
  const blocker = checks.filter((check) => check.severity === 'blocker').length;
  const warning = checks.filter((check) => check.severity === 'warning').length;
  return {
    generatedAt: '2026-08-04T00:00:00.000Z',
    projectDir: '/project',
    status: blocker > 0 ? 'blocked' : 'ready',
    counts: { ok: 0, info: 0, warning, blocker },
    nextAction:
      blocker > 0
        ? { kind: 'exit', label: 'Exit', reason: 'Resolve the blocker.' }
        : { kind: 'continue', label: 'Continue', reason: 'Ready.' },
    sections: [{ id: 'checks', title: 'Tools', checks }],
    metadata: {},
  };
}

function prioritizedReport(): ReadinessReport {
  return report([
    { id: 'warning.first', severity: 'warning', summary: 'A lower-priority warning.' },
    {
      id: 'blocker.first',
      severity: 'blocker',
      summary: 'The primary blocker.',
      nextAction: 'fix-config',
    },
    { id: 'warning.second', severity: 'warning', summary: 'Another warning.' },
    { id: 'blocker.second', severity: 'blocker', summary: 'Another blocker.' },
    { id: 'warning.third', severity: 'warning', summary: 'A hidden warning.' },
    { id: 'warning.fourth', severity: 'warning', summary: 'Another hidden warning.' },
  ]);
}

function preparedExecution(input: PrepareExecutionInput): PreparedExecution {
  if (!('projectDir' in input)) throw new Error('Setup must prepare a new session.');
  const readiness = report([]);
  const prepared = prepareNewSession({
    projectDir: input.projectDir,
    feature: input.feature,
    config: input.effectiveConfig,
    report: readiness,
  });
  if (prepared.kind === 'aborted') throw new Error('Expected the test session to be prepared.');
  return {
    purpose: 'new-workflow',
    config: input.effectiveConfig,
    sourceConfig: input.effectiveConfig,
    preparationId: 'setup-preparation',
    report: readiness,
    gates: [],
    cliSeats: testCliSeats([]),
    session: {
      kind: 'new',
      ...prepared.session,
    },
    runtime: {
      feature: input.feature,
      ...(input.plannerContext !== undefined && { plannerContext: input.plannerContext }),
      ...(input.attachedInputs !== undefined && { attachedInputs: input.attachedInputs }),
      allowRepoRunners: input.policy.allowRepoRunners,
      allowHooks: input.policy.allowHooks,
    },
  };
}

function preparedOutcome(input: PrepareExecutionInput): PreparationOutcome {
  return { kind: 'prepared', execution: preparedExecution(input) };
}

// Upper bound on the rows the crew surface can ever offer; focusRow gives up past it.
const CREW_ROW_LIMIT = 12;
const CURSOR = `${glyph('liveBar')} `;
/** The panel border plus its two padding cells: what sits left of every content column. */
const PANEL_LEAD = 3;

/** Every row as the panel renders it, with the frame and the centring indent taken off. */
function contentRows(ui: ReturnType<typeof renderFeature>): string[] {
  const lines = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
  const border = lines.find((line) => line.trim() !== '') ?? '';
  const edge = border.length - border.trimStart().length;
  return lines.map((line) => line.slice(edge + PANEL_LEAD));
}

function markedRows(ui: ReturnType<typeof renderFeature>): string[] {
  return contentRows(ui).filter((row) => row.startsWith(CURSOR));
}

async function focusRow(
  ui: ReturnType<typeof renderFeature>,
  key: string,
  label: string,
): Promise<void> {
  for (let step = 0; step < CREW_ROW_LIMIT; step += 1) {
    if (markedRows(ui).some((row) => row.includes(label))) return;
    ui.stdin.write(key);
    await tick(20);
  }
  throw new Error(`never reached the ${label} row`);
}

async function continueSetup(ui: ReturnType<typeof renderFeature>): Promise<void> {
  await focusRow(ui, DOWN, 'Continue');
  ui.stdin.write(ENTER);
  await tick(50);
  await flushEffects();
}

describe('SetupScreen', () => {
  beforeEach(() => {
    configStore.__testReset({ projectDir: '/tmp/project', config: makeConfig() });
    detectionStore.reset();
    routerStore.init({ screen: 'setup' });
    overlayStore.reset();
    feedbackStore.reset();
    terminalSizeStore.reset();
    approvalPromptStore.__testReset();
    __testResetProbeActivity();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    terminalSizeStore.reset();
    approvalPromptStore.__testReset();
  });

  it('calls the roll of the tools it checks in catalog order before the crew is chosen', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 30 });
    const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />);
    const opencode = Promise.withResolvers<void>();
    const codex = Promise.withResolvers<void>();
    const signIn = Promise.withResolvers<void>();
    const running: Promise<void>[] = [];
    try {
      await flushEffects();

      const waiting = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(waiting).toContain('Looking for coding tools…');
      expect(waiting).toContain('Next: choose your crew.');
      expect(waiting).not.toContain('Choose your crew after the tool check.');

      running.push(trackToolCheck('opencode', () => opencode.promise));
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 12_000);
      running.push(trackProbe({ tool: 'opencode', check: 'sign-in' }, () => signIn.promise));
      clock.mockRestore();
      running.push(trackToolCheck('codex', () => codex.promise));
      await trackToolCheck('claude-code', async () => undefined);
      await flushEffects();

      const rows = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
      const claudeRow = rows.findIndex((row) => row.includes('Claude Code CLI'));
      const codexRow = rows.findIndex((row) => row.includes('OpenAI Codex CLI'));
      const opencodeRow = rows.findIndex((row) => row.includes('OpenCode CLI'));
      expect(claudeRow).toBeGreaterThan(0);
      expect(codexRow).toBeGreaterThan(claudeRow);
      expect(opencodeRow).toBeGreaterThan(codexRow);
      expect(rows[claudeRow]).toContain(glyph('check'));
      expect(rows[codexRow]).not.toContain(glyph('check'));
      expect(rows[codexRow]).not.toContain('sign-in');
      expect(rows[opencodeRow]).toContain('sign-in 12s');
      expect(rows[opencodeRow]).not.toContain(glyph('check'));
      const frame = rows.join('\n');
      expect(frame).not.toContain('Looking for coding tools…');
      expect(frame).not.toContain('Kilo Code CLI');
      expect(frame).toContain('Next: choose your crew.');
    } finally {
      signIn.resolve();
      opencode.resolve();
      codex.resolve();
      await Promise.allSettled(running);
      ui.unmount();
    }
  });

  it('fresh Setup proposes Codex on the REVIEW seat before any preset is selected', async () => {
    await withTempDir('setup-detected-reviewer', async (projectDir) => {
      configStore.load(projectDir);
      routerStore.init({ screen: 'setup', onComplete: 'home' });
      const size = { cols: 120, rows: 40 };
      terminalSizeStore.__testReset(size);
      freshDiscovery(beginDiscovery(), 1);
      const ui = renderFeature(<SetupScreen />, size);
      try {
        await flushEffects();
        expect(contentRows(ui).find((row) => /^\s*REVIEW\s/u.test(row))).toContain('Codex');
        expect(markedRows(ui)).toEqual([expect.stringContaining('PLAN')]);
        expect(existsSync(configPath(projectDir))).toBe(false);

        for (const label of ['BUILD', 'REVIEW', 'Continue']) {
          await flushEffects();
          ui.stdin.write(DOWN);
          await vi.waitFor(() => expect(markedRows(ui)).toEqual([expect.stringContaining(label)]));
        }
        await flushEffects();
        ui.stdin.write(ENTER);
        await vi.waitFor(() => expect(routerStore.get().screen).toBe('home'));
        expect(loadConfig(projectDir).config.reviewer).toEqual({ kind: 'cli', tool: 'codex' });
      } finally {
        ui.unmount();
      }
    });
  });

  it.each([
    { cols: 120, rows: 40 },
    { cols: 80, rows: 24 },
    { cols: 60, rows: 18 },
  ])('starts on the shown plan seat at $cols columns', async (size) => {
    terminalSizeStore.__testReset(size);
    freshDiscovery(beginDiscovery(), 1);
    const ui = renderFeature(<SetupScreen />, size);
    await flushEffects();

    const shownConfig = configStore.get().config;
    expect(shownConfig?.implementer).toMatchObject({ kind: 'cli', tool: 'claude-code' });
    expect(markedRows(ui)).toEqual([expect.stringContaining('PLAN')]);
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('⏎ change seat');

    ui.stdin.write(ENTER);
    await vi.waitFor(() => expect(overlayStore.get().active).toBe('planner-picker'));
    expect(configStore.get().config).toBe(shownConfig);
    expect(configStore.get().revision).toBeNull();
    ui.unmount();
  });

  it.each([
    { cols: 120, rows: 40 },
    { cols: 80, rows: 24 },
    { cols: 60, rows: 18 },
  ])('confirms a preset save and its config path at $cols columns', async (size) => {
    await withTempDir('setup-saved-crew', async (projectDir) => {
      configStore.load(projectDir);
      terminalSizeStore.__testReset(size);
      freshDiscovery(beginDiscovery(), 1);
      const ui = renderFeature(<SetupScreen />, size);
      await flushEffects();

      await focusRow(ui, UP, 'Claude crew, Codex review');
      ui.stdin.write(ENTER);
      await vi.waitFor(() => {
        const frame = stripAnsiStyles(ui.lastFrame() ?? '');
        expect(frame).toContain('Saved Claude crew, Codex review');
        expect(frame).toContain('.splitbrief/config.yaml');
        expect(frame).not.toContain('No config.');
        expect(frame.split('\n').length).toBeLessThanOrEqual(size.rows);
        expect(frame).toContain('↑↓ select');
      });
      const labels = ['PLAN', 'BUILD', 'REVIEW', 'Continue'];
      if (size.cols >= 80) {
        for (const label of labels) {
          expect(contentRows(ui)).toContainEqual(expect.stringContaining(label));
        }
      } else {
        for (const label of labels) await focusRow(ui, DOWN, label);
      }
      const rows = contentRows(ui);
      // The notice opens on its bar, or on its frame one row above the words.
      const noticeIndex = rows.findIndex((row) => /^[|│▌] Saved /u.test(row.trimStart()));
      const noticeTop = /^[+╭]/u.test(rows[noticeIndex - 1]?.trimStart() ?? '')
        ? noticeIndex - 1
        : noticeIndex;
      expect(noticeTop).toBeGreaterThan(0);
      expect(rows[noticeTop - 1]?.replace(/[|│]/gu, '').trim()).toBe('');
      expect(feedbackStore.get().message).toBe(
        'Saved Claude crew, Codex review to .splitbrief/config.yaml · Added .splitbrief/ to .gitignore',
      );
      expect(loadConfig(projectDir).config.reviewer).toMatchObject({
        kind: 'cli',
        tool: 'codex',
      });
      ui.unmount();
    });
  });

  it('proposes a ready crew without saving it and explains the first save', async () => {
    await withTempDir('setup-ready-default', async (projectDir) => {
      configStore.load(projectDir, { plannerEffort: 'high' });
      configStore.setDetectedContextLength(8192);
      freshDiscovery(beginDiscovery(), 1, {
        cliTools: [cliDetectionFor('ready', 'claude-code'), cliDetectionFor('ready', 'opencode')],
        providers: [{ provider: 'ollama', available: false, isLocal: true }],
      });
      const ui = renderFeature(<SetupScreen />);
      await vi.waitFor(() => {
        expect(configStore.get().config?.implementer).toEqual({ kind: 'cli', tool: 'claude-code' });
        expect(configStore.get().config?.planner.effort).toBe('high');
        expect(configStore.getDetectedContextLength()).toBe(8192);
        const frame = stripAnsiStyles(ui.lastFrame() ?? '');
        expect(frame).toContain('No config. Setup saves .splitbrief/config.yaml.');
        expect(frame).not.toContain('Ollama');
      });
      expect(existsSync(configPath(projectDir))).toBe(false);
      await continueSetup(ui);
      await vi.waitFor(() => expect(existsSync(configPath(projectDir))).toBe(true));
      expect(loadConfig(projectDir).config.implementer).toEqual({
        kind: 'cli',
        tool: 'claude-code',
      });
      expect(loadConfig(projectDir).config.planner.effort).toBeUndefined();
      ui.unmount();
    });
  });

  it('marks an unavailable configured build seat without replacing the choice', async () => {
    await withTempDir('setup-unavailable', async (projectDir) => {
      configStore.load(projectDir);
      await configStore.save(makeConfig());
      const saved = readFileSync(configPath(projectDir), 'utf8');
      const chosen = configStore.get().config?.implementer;
      freshDiscovery(beginDiscovery(), 1, INSTALLED_RUNNERS);
      const ui = renderFeature(<SetupScreen />);
      await vi.waitFor(() => {
        const build = stripAnsiStyles(ui.lastFrame() ?? '')
          .split('\n')
          .find((row) => row.includes('BUILD'));
        expect(build).toContain('Unavailable');
      });
      expect(configStore.get().config?.implementer).toEqual(chosen);
      await continueSetup(ui);
      expect(routerStore.get().screen).toBe('setup');
      expect(readFileSync(configPath(projectDir), 'utf8')).toBe(saved);
      ui.unmount();
    });
  });

  it.each([true, false])(
    'keeps an implementer override out of the persisted default crew, explicit tool=%s',
    async (explicitTool) => {
      await withTempDir('setup-api-override', async (projectDir) => {
        configStore.load(projectDir, {
          implementer: {
            ...(explicitTool && { tool: 'ollama' }),
            model: 'custom-coder',
            apiBase: 'http://127.0.0.1:12434/v1',
          },
        });
        const effective = configStore.get().config;
        if (effective === null) throw new Error('Expected a loaded config');
        const { sourceContexts } = createProductionDetectionDeps({ config: effective, projectDir });
        freshDiscovery(beginDiscovery(), 1);
        detectionStore.setDetection({
          ...INSTALLED_RUNNERS,
          providerOutcomes: sourceContexts.configuredProviders?.map((connection) => ({
            connection,
            state: 'fresh',
            catalog: 'populated',
            models: [{ id: 'custom-coder' }],
            fetchedAt: 1,
            validatedAt: 1,
          })),
        });
        const ui = renderFeature(<SetupScreen />);
        await vi.waitFor(() => expect(ui.lastFrame() ?? '').toContain(CREW_TITLE));
        await continueSetup(ui);
        await vi.waitFor(() => expect(routerStore.get().screen).toBe('home'));
        const saved = loadConfig(projectDir).config;
        expect(saved.implementer).toEqual({ kind: 'cli', tool: 'claude-code' });
        expect(configStore.get().config?.implementer).toMatchObject(
          explicitTool
            ? { kind: 'api', apiBase: 'http://127.0.0.1:12434/v1', model: 'custom-coder' }
            : { kind: 'cli', tool: 'claude-code', model: 'custom-coder' },
        );
        ui.unmount();
        configStore.load(projectDir);
        expect(configStore.get().config?.implementer).toEqual(saved.implementer);
      });
    },
  );

  it.each([true, false])(
    'checks a custom API seat with an inline credential, listed model=%s',
    async (listed) => {
      await withTempDir('setup-custom-provider', async (projectDir) => {
        configStore.load(projectDir);
        await configStore.save(
          makeConfig({
            implementer: {
              provider: 'custom-api',
              apiBase: 'https://custom.example.test/v1',
              apiKey: 'inline-test-key',
              model: 'custom-coder',
            },
          }),
        );
        vi.stubGlobal(
          'fetch',
          vi.fn(async () =>
            Response.json({ data: [{ id: listed ? 'custom-coder' : 'other-model' }] }),
          ),
        );
        freshDiscovery(beginDiscovery(), 1);
        const ui = renderFeature(<SetupScreen />);
        await continueSetup(ui);
        if (listed) await vi.waitFor(() => expect(routerStore.get().screen).toBe('home'));
        else {
          expect(routerStore.get().screen).toBe('setup');
          expect(ui.lastFrame() ?? '').toContain('Unavailable');
        }
        expect(loadConfig(projectDir).config.implementer).toMatchObject({ provider: 'custom-api' });
        ui.unmount();
        vi.unstubAllGlobals();
      });
    },
  );

  it('refuses to save a persisted endpoint that only its override makes ready', async () => {
    await withTempDir('setup-persisted-api-unavailable', async (projectDir) => {
      configStore.load(projectDir);
      await configStore.save(makeConfig());
      const saved = readFileSync(configPath(projectDir), 'utf8');
      configStore.load(projectDir, {
        implementer: { apiBase: 'http://127.0.0.1:12434/v1' },
      });
      const effective = configStore.get().config;
      if (effective === null) throw new Error('Expected a loaded config');
      const { sourceContexts } = createProductionDetectionDeps({ config: effective, projectDir });
      freshDiscovery(beginDiscovery(), 1);
      detectionStore.setDetection({
        ...INSTALLED_RUNNERS,
        providerOutcomes: sourceContexts.configuredProviders?.map((connection) => ({
          connection,
          state: 'fresh',
          catalog: 'populated',
          models: [{ id: 'qwen2.5-coder:7b' }],
          fetchedAt: 1,
          validatedAt: 1,
        })),
      });
      const ui = renderFeature(<SetupScreen />);
      await vi.waitFor(() => expect(ui.lastFrame() ?? '').toContain(CREW_TITLE));
      await continueSetup(ui);
      expect(routerStore.get().screen).toBe('setup');
      expect(readFileSync(configPath(projectDir), 'utf8')).toBe(saved);
      expect(ui.lastFrame() ?? '').toContain('Unavailable');
      ui.unmount();
    });
  });

  it('keeps Continue closed until the check of the saved crew answers', async () => {
    await withTempDir('setup-persisted-api-pending', async (projectDir) => {
      configStore.load(projectDir);
      await configStore.save(makeConfig());
      configStore.load(projectDir, {
        implementer: { apiBase: 'http://127.0.0.1:12434/v1' },
      });
      const effective = configStore.get().config;
      if (effective === null) throw new Error('Expected a loaded config');
      const { sourceContexts } = createProductionDetectionDeps({ config: effective, projectDir });
      const releases: (() => void)[] = [];
      let hold = true;
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          if (hold) {
            await new Promise<void>((resolve) => {
              releases.push(resolve);
            });
          }
          return Response.json({ models: [{ name: 'qwen2.5-coder:7b' }] });
        }),
      );
      freshDiscovery(beginDiscovery(), 1);
      detectionStore.setDetection({
        ...INSTALLED_RUNNERS,
        providerOutcomes: sourceContexts.configuredProviders?.map((connection) => ({
          connection,
          state: 'fresh',
          catalog: 'populated',
          models: [{ id: 'qwen2.5-coder:7b' }],
          fetchedAt: 1,
          validatedAt: 1,
        })),
      });
      const ui = renderFeature(<SetupScreen />);
      const continueRow = () => contentRows(ui).find((row) => row.includes('Continue')) ?? '';
      await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0));
      await vi.waitFor(() => expect(continueRow()).toContain('Continue'));
      expect(continueRow()).toContain('choose ready seats');
      hold = false;
      for (const release of releases) release();
      await vi.waitFor(() => expect(continueRow()).not.toContain('choose ready seats'));
      expect(continueRow()).toContain('Continue');
      ui.unmount();
    });
  });

  it.each(['detection', 'unmount', 'exit'] as const)(
    'does not save when %s changes during a connection check',
    async (change) => {
      await withTempDir('setup-changing-detection', async (projectDir) => {
        configStore.load(projectDir, {
          implementer: {
            tool: 'ollama',
            apiBase: 'http://127.0.0.1:12434/v1',
            model: 'custom-coder',
          },
        });
        freshDiscovery(beginDiscovery(), 1, {
          cliTools: [cliDetectionFor('ready', 'claude-code')],
          providers: [],
        });
        let release: (() => void) | undefined;
        let started = false;
        let hold = false;
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => {
            if (hold) {
              started = true;
              await new Promise<void>((resolve) => {
                release = resolve;
              });
            }
            return Response.json({ models: [{ name: 'custom-coder' }] });
          }),
        );
        const ui = renderFeature(<SetupScreen />);
        await vi.waitFor(() => expect(ui.lastFrame() ?? '').toContain('Continue'));
        await tick(20);
        hold = true;
        await continueSetup(ui);
        await vi.waitFor(() => expect(started).toBe(true));
        if (change === 'detection')
          detectionStore.setDetection({
            cliTools: [cliDetectionFor('unavailable', 'claude-code')],
            providers: [],
          });
        else if (change === 'unmount') ui.unmount();
        else {
          ui.stdin.write(ESC);
          await tick(20);
        }
        hold = false;
        release?.();
        await tick(50);
        expect(existsSync(configPath(projectDir))).toBe(false);
        expect(routerStore.get().screen).toBe('setup');
        ui.unmount();
      });
    },
  );

  it('opens the remembered crews after a failed refresh before the first save', async () => {
    await withTempDir('setup-remembered-crews', async (projectDir) => {
      configStore.load(projectDir);
      seedStaleDiscovery({
        ...INSTALLED_RUNNERS,
        fetchedAt: 1,
        validatedAt: 1,
        generation: 1,
        requestId: 1,
        contexts: DISCOVERY_CONTEXTS,
      });
      failedDiscovery(beginDiscovery(), 2);
      const ui = renderFeature(<SetupScreen />, { cols: 120, rows: 40 });
      try {
        await flushEffects();
        const frame = stripAnsiStyles(ui.lastFrame());
        expect(frame).toContain(CREW_TITLE);
        expect(frame).toContain('Refresh failed · remembered results');
        expect(frame).toContain('Claude crew, Codex review');
        expect(frame).toContain('Continue');
        expect(existsSync(configPath(projectDir))).toBe(false);
      } finally {
        ui.unmount();
      }
    });
  });

  it('opens the remembered crew after abandoned Setup and a failed cached refresh', async () => {
    await withTempDir('setup-abandoned-cache', async (projectDir) => {
      configStore.load(projectDir);
      freshDiscovery(beginDiscovery(), 1, {
        cliTools: [cliDetectionFor('ready', 'claude-code'), cliDetectionFor('ready', 'opencode')],
        providers: [],
      });
      const abandoned = renderFeature(<SetupScreen />);
      await vi.waitFor(() => expect(abandoned.lastFrame() ?? '').toContain(CREW_TITLE));
      abandoned.stdin.write(ESC);
      await tick(20);
      abandoned.unmount();
      expect(existsSync(configPath(projectDir))).toBe(false);

      configStore.load(projectDir);
      detectionStore.reset();
      expect(
        seedStaleDiscovery({
          cliTools: [cliDetectionFor('ready', 'claude-code'), cliDetectionFor('ready', 'opencode')],
          providers: [],
          fetchedAt: 1,
          validatedAt: 1,
          generation: 1,
          requestId: 1,
          contexts: DISCOVERY_CONTEXTS,
        }),
      ).toBe(true);
      const request = beginDiscovery();
      const ui = renderFeature(<SetupScreen />);
      await flushEffects();
      expect(ui.lastFrame() ?? '').toContain('Next: choose your crew.');
      expect(ui.lastFrame() ?? '').not.toContain('Continue');
      expect(ui.lastFrame() ?? '').not.toContain('Ollama');
      failedDiscovery(request, 2);
      await vi.waitFor(() => expect(ui.lastFrame() ?? '').toContain(CREW_TITLE));
      expect(ui.lastFrame() ?? '').toContain('Continue');
      expect(existsSync(configPath(projectDir))).toBe(false);

      freshDiscovery(beginDiscovery(), 3, {
        cliTools: [cliDetectionFor('ready', 'claude-code'), cliDetectionFor('ready', 'opencode')],
        providers: [],
      });
      await vi.waitFor(() => {
        expect(ui.lastFrame() ?? '').toContain(CREW_TITLE);
        expect(ui.lastFrame() ?? '').not.toContain('Ollama');
        expect(configStore.get().config?.implementer).toEqual({ kind: 'cli', tool: 'claude-code' });
      });
      await continueSetup(ui);
      await vi.waitFor(() => expect(existsSync(configPath(projectDir))).toBe(true));
      expect(loadConfig(projectDir).config.implementer).toEqual({
        kind: 'cli',
        tool: 'claude-code',
      });
      ui.unmount();
    });
  });

  it.each([
    ['serves', ['ollama/llama3'], true],
    ['does not serve', ['lmstudio/qwen3'], false],
  ])(
    'lets Continue keep an OpenCode build seat that stores no credential only when its model list %s the route',
    async (_case, models, saves) => {
      await withTempDir('setup-config-only', async (projectDir) => {
        configStore.load(projectDir);
        await configStore.save(
          makeConfig({
            planner: { kind: 'cli', tool: 'claude-code' },
            implementer: { kind: 'cli', tool: 'opencode', model: 'ollama/llama3' },
          }),
        );
        routerStore.init({ screen: 'setup', onComplete: 'home' });
        const request = beginDiscovery();
        expect(
          detectionStore.publish({
            request,
            result: {
              providers: [],
              cliTools: [
                cliDetectionFor('ready', 'claude-code'),
                cliDetectionFor('unauthenticated', 'opencode', { providerAuth: { kind: 'empty' } }),
              ],
              catalog: {},
              cliModels: [
                {
                  connection: { tool: 'opencode', contextKey: DISCOVERY_CONTEXTS.cliModels },
                  outcome: { kind: 'success', value: models.map((id) => ({ id })) },
                },
              ],
              generation: 1,
            },
          }),
        ).toBe(true);
        const ui = renderFeature(<SetupScreen />);
        await vi.waitFor(() => expect(ui.lastFrame() ?? '').toContain(CREW_TITLE));
        await flushEffects();
        await continueSetup(ui);

        await vi.waitFor(() => expect(routerStore.get().screen).toBe(saves ? 'home' : 'setup'));
        if (!saves) expect(ui.lastFrame() ?? '').toContain('Choose a ready tool and model');
        expect(loadConfig(projectDir).config.implementer).toMatchObject({
          kind: 'cli',
          tool: 'opencode',
          model: 'ollama/llama3',
        });
        ui.unmount();
      });
    },
  );

  it('blocks Continue when a selected seat becomes unavailable', async () => {
    await withTempDir('setup-unavailable-continue', async (projectDir) => {
      configStore.load(projectDir);
      freshDiscovery(beginDiscovery(), 1);
      const ui = renderFeature(<SetupScreen />);
      await vi.waitFor(() => expect(ui.lastFrame() ?? '').toContain(CREW_TITLE));
      detectionStore.setDetection({
        cliTools: [
          cliDetectionFor('unavailable', 'claude-code'),
          cliDetectionFor('ready', 'codex'),
        ],
        providers: [],
      });
      await vi.waitFor(() => expect(ui.lastFrame() ?? '').toContain('Unavailable'));
      await continueSetup(ui);
      expect(existsSync(configPath(projectDir))).toBe(false);
      expect(routerStore.get().screen).toBe('setup');
      expect(feedbackStore.get()).toEqual({
        message: 'Choose a ready tool and model for each unavailable seat.',
        severity: 'info',
      });
      expect(ui.lastFrame() ?? '').toContain('Choose a ready tool and model');
      ui.unmount();
    });
  });

  it('saves explicit shell seats and completes when no detected crew is ready', async () => {
    await withTempDir('setup-explicit-shell-crew', async (projectDir) => {
      configStore.load(projectDir, {
        planner: { command: process.execPath },
        implementer: { command: process.execPath, model: 'fixture' },
      });
      freshDiscovery(beginDiscovery(), 1, {
        cliTools: [
          cliDetectionFor('unavailable', 'claude-code'),
          cliDetectionFor('unavailable', 'codex'),
        ],
        providers: [{ provider: 'ollama', available: false, isLocal: true }],
      });
      routerStore.init({ screen: 'setup', onComplete: 'home' });
      const ui = renderFeature(<SetupScreen />);
      try {
        await vi.waitFor(() => expect(ui.lastFrame() ?? '').toContain(CREW_TITLE));
        await continueSetup(ui);
        expect(feedbackStore.get().message).not.toBe(
          'Choose a ready tool and model for each unavailable seat.',
        );
        expect(ui.lastFrame() ?? '').not.toContain(
          'Choose a ready tool and model for each unavailable seat.',
        );
        await vi.waitFor(() => expect(routerStore.get().screen).toBe('home'));
        const saved = loadConfig(projectDir).config;
        expect(saved.planner).toMatchObject({ kind: 'shell', command: process.execPath });
        expect(saved.implementer).toMatchObject({
          kind: 'shell',
          command: process.execPath,
          model: 'fixture',
        });
        expect(configStore.get().diskConfig).toEqual(saved);
      } finally {
        ui.unmount();
      }
    });
  });

  it('shows a warning raised while the tools are checked on the tool check panel', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 30 });
    feedbackStore.setError('⚠ workflow.mode was retired.');
    const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />);
    await flushEffects();

    const cold = ui.lastFrame() ?? '';
    expect(cold).toContain('Checking your tools…');
    expect(cold).toContain('⚠ workflow.mode was retired.');

    failedDiscovery(beginDiscovery(), 1);
    await vi.waitFor(() => expect(ui.lastFrame() ?? '').toContain('Tool check failed'));
    expect(ui.lastFrame() ?? '').toContain('⚠ workflow.mode was retired.');
    ui.unmount();
  });

  it('retries a cancelled first tool check and advances to the crew', async () => {
    await withTempDir('setup-cancelled-discovery', async (projectDir) => {
      configStore.load(projectDir);
      const request = beginDiscovery();
      const retry: SetupScreenDeps['refreshPickerDetection'] = async () => {
        freshDiscovery(beginDiscovery(), 1);
      };
      const ui = renderFeature(
        <SetupScreen
          deps={{
            prepareExecution: async (input) => preparedOutcome(input),
            readRunRecord,
            refreshPickerDetection: retry,
          }}
        />,
      );
      try {
        await vi.waitFor(() => expect(ui.lastFrame()).toContain('Checking your tools…'));
        detectionStore.publishLane({
          request,
          lane: {
            lane: 'readiness',
            outcome: {
              kind: 'not-run',
              source: 'readiness',
              contextKey: request.contexts.readiness,
              reason: 'cancelled',
            },
          },
        });
        await vi.waitFor(() => expect(ui.lastFrame()).toContain('Tool check cancelled'));
        expect(ui.lastFrame()).toContain('r retry');
        ui.stdin.write('r');
        await vi.waitFor(() => expect(ui.lastFrame()).toContain(CREW_TITLE));
      } finally {
        ui.unmount();
      }
    });
  });

  it.each([
    { cols: 60, rows: 18 },
    { cols: 39, rows: 18 },
  ])('keeps the tool check of a saved crew whole at $cols x $rows with a warning', async (size) => {
    terminalSizeStore.__testReset(size);
    configStore.__testReset({
      projectDir: '/tmp/project',
      config: makeConfig(),
      revision: {
        rawSha256: 'saved-config',
        fileIdentity: { dev: 0n, ino: 0n, size: 0n, mtimeNs: 0n },
      },
    });
    feedbackStore.setError('⚠ workflow.mode was retired.');
    const ui = renderFeature(
      <SetupScreen prepare={async (input) => preparedOutcome(input)} />,
      size,
    );
    await flushEffects();

    const lines = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
    expect(lines.length).toBeLessThanOrEqual(size.rows);
    expect(lines.join('\n')).toContain('PLAN');
    expect(lines.join('\n')).toContain('workflow.mode');
    expect(lines.join('\n')).toContain('esc quit');
    const framed = lines.filter((line) => line.trim() !== '');
    expect(framed[0]).toMatch(/^\s*\+-+\+\s*$/);
    expect(framed.at(-1)).toMatch(/^\s*\+-+\+\s*$/);
    ui.unmount();
  });

  it('shows generic cold initialization and reaches the crew surface once discovery is actionable', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 30 });
    const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />);
    await flushEffects();

    const cold = ui.lastFrame() ?? '';
    expect(cold).toContain('Checking your tools…');
    expect(cold).toContain('Next: choose your crew.');
    expect(cold).not.toContain('Ollama');

    expect(cold).not.toContain('No planner');

    const request = beginDiscovery();
    freshDiscovery(request, 1);

    await vi.waitFor(() => {
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toContain(CREW_TITLE);
      const plan = frame.indexOf('PLAN');
      expect(plan).toBeGreaterThanOrEqual(0);
      expect(frame.indexOf('BUILD')).toBeGreaterThan(plan);
      expect(frame.indexOf('REVIEW')).toBeGreaterThan(frame.indexOf('BUILD'));
    });
    ui.unmount();
  });

  it('keeps remembered rows through warm refresh success and failure', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 24 });
    configStore.__testReset({
      projectDir: '/tmp/project',
      config: makeConfig(),
      revision: {
        rawSha256: 'saved-config',
        fileIdentity: { dev: 0n, ino: 0n, size: 0n, mtimeNs: 0n },
      },
    });
    expect(
      seedStaleDiscovery({
        ...INSTALLED_RUNNERS,
        fetchedAt: 10,
        validatedAt: 10,
        generation: 1,
        requestId: 1,
        contexts: DISCOVERY_CONTEXTS,
      }),
    ).toBe(true);
    const successRequest = beginDiscovery();

    const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />);
    await flushEffects();

    expect(ui.lastFrame() ?? '').toContain(CREW_TITLE);
    expect(ui.lastFrame() ?? '').toContain('Refreshing your tools…');
    expect(ui.lastFrame() ?? '').toContain('remembered results');
    expect((ui.lastFrame() ?? '').split('\n').length).toBeLessThanOrEqual(24);

    freshDiscovery(successRequest, 2);
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain(CREW_TITLE);
      expect(ui.lastFrame() ?? '').not.toContain('Refreshing your tools…');
    });

    const failureRequest = beginDiscovery();
    await flushEffects();
    expect(ui.lastFrame() ?? '').toContain('Refreshing your tools…');
    failedDiscovery(failureRequest, 3);

    await vi.waitFor(() => {
      const frame = ui.lastFrame() ?? '';
      expect(frame).toContain(CREW_TITLE);
      expect(frame).toContain('Refresh failed · remembered results');
      expect(frame.split('\n').length).toBeLessThanOrEqual(24);
      expect(frame.split('\n').every((line) => getTerminalCellWidth(line) <= 80)).toBe(true);
    });
    ui.unmount();
  });

  it('fits the crew surface into the smallest supported viewport', async () => {
    terminalSizeStore.__testReset({ cols: 60, rows: 18 });
    // Three ready CLI tools plus an escalation row: the widest ladder the floor viewport can be
    // handed, so the fit runs against the maximum preset and crew row count.
    configStore.__testReset({
      projectDir: '/tmp/project',
      config: makeConfig({
        escalation: { intermediateProvider: 'ollama', intermediateModel: 'llama3.1' },
      }),
    });
    const request = beginDiscovery();
    freshDiscovery(request, 1, {
      cliTools: [
        cliDetectionFor('ready', 'claude-code'),
        cliDetectionFor('ready', 'codex'),
        cliDetectionFor('ready', 'opencode'),
      ],
      providers: [],
    });

    const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />, {
      cols: 60,
      rows: 18,
    });
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    const lines = frame.split('\n').filter((line) => line.trim() !== '');
    ui.unmount();

    // The panel never spills: a row that wraps at 60 columns pushes its unbroken top or bottom
    // frame line off the render, so an intact frame inside the 18 rows is the fit check.
    expect(lines.length).toBeLessThanOrEqual(18);
    expect(lines.every((line) => getTerminalCellWidth(line) <= 60)).toBe(true);
    const unbroken = (line: string | undefined) => line !== undefined && !/\s/.test(line.trim());
    expect(unbroken(lines.at(0))).toBe(true);
    expect(unbroken(lines.at(-1))).toBe(true);
    expect(frame).toContain(CREW_TITLE);
    for (const seat of ['PLAN', 'BUILD', 'REVIEW']) expect(frame).toContain(seat);
    expect(frame).toContain('Continue');
  });

  it('spends the whole floor viewport on the default crew', async () => {
    terminalSizeStore.__testReset({ cols: 60, rows: 18 });
    const request = beginDiscovery();
    freshDiscovery(request, 1);

    const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />, {
      cols: 60,
      rows: 18,
    });
    await flushEffects();

    const lines = stripAnsiStyles(ui.lastFrame() ?? '')
      .split('\n')
      .filter((line) => line.trim() !== '');
    ui.unmount();

    // Two ready tools and no escalation: the panel fits inside the 18-row viewport, frame included.
    expect(lines.length).toBeLessThanOrEqual(18);
    expect(lines).toHaveLength(18);
  });

  // Setup is where a first run is told what SPLITBRIEF will do on its behalf. It no longer stages,
  // commits or tags a checkpoint, and it never hands a brief to the planner to write, so none of
  // that may be promised here. What the screen does still decide is the crew.
  it('promises no retired automation and keeps the build and review seats', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    const request = beginDiscovery();
    freshDiscovery(request, 1);

    const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />, {
      cols: 120,
      rows: 40,
    });
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '').toLowerCase();
    ui.unmount();

    for (const retired of ['commit', 'checkpoint', 'per-task', 'show spend', 'takes over']) {
      expect(frame).not.toContain(retired);
    }
    for (const seat of ['build', 'review']) expect(frame).toContain(seat);
  });

  it('says what escape does and does it', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 24 });
    const request = beginDiscovery();
    freshDiscovery(request, 1);

    const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />);
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('esc quit');

    const before = markedRows(ui);
    ui.stdin.write(ESC);
    await tick(20);
    await flushEffects();
    // The app is gone: its key handlers went with it, so the next arrow moves nothing.
    ui.stdin.write(DOWN);
    await tick(20);
    await flushEffects();
    expect(markedRows(ui)).toEqual(before);
    ui.unmount();
  });

  it('names what ⏎ does on the focused row in the keys legend', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    const request = beginDiscovery();
    freshDiscovery(request, 1);

    const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />, {
      cols: 120,
      rows: 40,
    });
    await flushEffects();

    const [preset] = computeCrewPresets({
      config: makeConfig(),
      detection: {
        cliTools: [cliDetectionFor('ready', 'claude-code'), cliDetectionFor('ready', 'codex')],
        providers: [],
      },
    });
    if (preset === undefined)
      throw new Error('Expected a ready-made crew for the installed tools.');

    expect(markedRows(ui)).toEqual([expect.stringContaining('PLAN')]);
    const continueRow = contentRows(ui).find((row) => row.includes('Continue'));
    expect(continueRow?.startsWith('  Continue')).toBe(true);
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('↑↓ select · ⏎ change seat · esc quit');

    await focusRow(ui, UP, preset.label);
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain(
      '↑↓ select · ⏎ use this crew · esc quit',
    );

    await focusRow(ui, DOWN, 'PLAN');
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('↑↓ select · ⏎ change seat · esc quit');

    await focusRow(ui, DOWN, 'Continue');
    expect(markedRows(ui).some((row) => row.startsWith(`${CURSOR}Continue`))).toBe(true);
    const legendRows = contentRows(ui)
      .map((row) => row.replace(/[│|]/gu, '').trim())
      .filter((row) => row.startsWith('↑↓'));
    expect(legendRows).toEqual(['↑↓ select · ⏎ continue · esc quit']);
    ui.unmount();
  });

  it('sheds whole legend tokens instead of cutting a key at 40 columns', async () => {
    terminalSizeStore.__testReset({ cols: 40, rows: 20 });
    const request = beginDiscovery();
    freshDiscovery(request, 1);

    const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />, {
      cols: 40,
      rows: 20,
    });
    await flushEffects();

    const hintRow = () =>
      contentRows(ui)
        .find((row) => row.includes('↑↓ select'))
        ?.replace(/[│|]/gu, '')
        .trimEnd();
    expect(hintRow()).toBe('↑↓ select · ⏎ change seat');
    expect(hintRow()).not.toContain('…');
    expect(hintRow()).not.toContain('esc quit');

    await focusRow(ui, UP, 'Claude crew, Codex review');
    expect(hintRow()).toBe('↑↓ select · ⏎ use this crew');

    await focusRow(ui, DOWN, 'Continue');
    expect(hintRow()).toBe('↑↓ select · ⏎ continue');
    expect(hintRow()).not.toContain('…');
    ui.unmount();
  });

  it('sheds whole failed-discovery keys instead of cutting a word at 40 columns', async () => {
    terminalSizeStore.__testReset({ cols: 40, rows: 24 });
    const request = beginDiscovery();
    failedDiscovery(request, 1);

    const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />, {
      cols: 40,
      rows: 24,
    });
    await flushEffects();

    const hintRow = () =>
      contentRows(ui)
        .find((row) => row.includes('r retry'))
        ?.replace(/[│|]/gu, '')
        .trimEnd();
    expect(hintRow()).toBe('r retry · esc quit');
    expect(hintRow()).not.toContain('…');
    ui.unmount();
  });

  it('keeps the cursor where it is when backspace arrives on the unfilterable list', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 24 });
    const request = beginDiscovery();
    freshDiscovery(request, 1);

    const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />);
    await flushEffects();
    await focusRow(ui, DOWN, 'REVIEW');

    ui.stdin.write(BACKSPACE);
    await tick(20);
    await flushEffects();
    expect(markedRows(ui).join('\n')).toContain('REVIEW');
    ui.unmount();
  });

  it('spends the widest viewport on the untruncated preset descriptions', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    const request = beginDiscovery();
    freshDiscovery(request, 1);

    const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />, {
      cols: 120,
      rows: 40,
    });
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    ui.unmount();

    const [preset] = computeCrewPresets({
      config: makeConfig(),
      detection: {
        cliTools: [cliDetectionFor('ready', 'claude-code'), cliDetectionFor('ready', 'codex')],
        providers: [],
      },
    });
    if (preset === undefined)
      throw new Error('Expected a ready-made crew for the installed tools.');
    expect(preset.description.length).toBeGreaterThanOrEqual(70);
    expect(frame).toContain(preset.description);
    expect(frame).toContain(PRESET_SECTION);
  });

  it('keeps the focused preset reachable while a save notice takes list rows', async ({
    signal,
  }) => {
    await withTempDir('setup-scroll-presets', async (projectDir) => {
      configStore.load(projectDir);
      const viewport = { cols: 60, rows: 18 };
      terminalSizeStore.__testReset(viewport);
      freshDiscovery(beginDiscovery(), 1);
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
      holdTestDeadlines();
      const ui = await act(() => renderFeature(<SetupScreen />, viewport));
      const feedback = Promise.withResolvers<void>();
      const abortFeedback = () => feedback.reject(signal.reason);
      const stopWaitingForFeedback = feedbackStore.subscribe(() => {
        if (feedbackStore.get().message !== null) feedback.resolve();
      });
      try {
        const first = 'Claude crew, Codex review';
        const notice = `Saved ${first}`;
        expect(ui.lastFrame()).toContain(CREW_TITLE);
        await act(() => ui.stdin.write('\u001b[H'));
        expect(markedRows(ui).join(' ')).toContain(first);

        await act(() => ui.stdin.write(ENTER));
        signal.throwIfAborted();
        signal.addEventListener('abort', abortFeedback, { once: true });
        await act(() => feedback.promise);
        expect(ui.lastFrame()).toContain(notice);
        expect(markedRows(ui).join(' ')).toContain(first);

        await act(() => ui.stdin.write('\u001b[F'));
        expect(ui.lastFrame()).toContain(notice);
        expect(markedRows(ui).join(' ')).toContain('Continue');
        expect(ui.lastFrame().trimEnd().split('\n').length).toBeLessThanOrEqual(viewport.rows);
        await act(() => ui.stdin.write('\u001b[H'));
        expect(ui.lastFrame()).toContain(notice);
        expect(markedRows(ui).join(' ')).toContain(first);
      } finally {
        signal.removeEventListener('abort', abortFeedback);
        stopWaitingForFeedback();
        await act(() => ui.unmount());
        feedbackStore.reset();
      }
    });
  });

  it('keeps the presets and seats reachable and the whole save error at the smallest supported viewport', async () => {
    terminalSizeStore.__testReset({ cols: 60, rows: 18 });
    freshDiscovery(beginDiscovery(), 1);
    const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />, {
      cols: 60,
      rows: 18,
    });
    await flushEffects();
    configStore.__testReset({
      projectDir: '/tmp/project',
      config: makeConfig({
        implementer: { kind: 'cli', tool: 'claude-code' },
        reviewer: { kind: 'cli', tool: 'codex' },
        escalation: { intermediateProvider: 'ollama', intermediateModel: 'llama3.1' },
      }),
    });
    beginDiscovery();
    feedbackStore.setError(
      'Failed to save config: EACCES permission denied while writing splitbrief.yaml in this project',
    );
    await flushEffects();

    const lines = stripAnsiStyles(ui.lastFrame() ?? '')
      .split('\n')
      .filter((line) => line.trim() !== '');

    const unbroken = (line: string | undefined) => line !== undefined && !/\s/.test(line.trim());
    expect(unbroken(lines.at(0))).toBe(true);
    expect(unbroken(lines.at(-1))).toBe(true);
    expect(lines.filter((line) => line.includes('Failed to save config'))).toHaveLength(1);
    expect(lines.join('\n')).toContain('splitbrief.yaml in this project');
    expect(lines.length).toBeLessThanOrEqual(18);
    // The list scrolls under the message, so the standing notes give up their rows.
    expect(lines.join('\n')).not.toContain('No config.');
    await focusRow(ui, UP, 'Claude crew, Codex review');
    for (const label of ['PLAN', 'BUILD', 'REVIEW', 'Continue']) await focusRow(ui, DOWN, label);
    ui.unmount();
  });

  it('strips terminal control sequences from a save error', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 24 });
    const request = beginDiscovery();
    freshDiscovery(request, 1);
    feedbackStore.setError(HOSTILE_ERROR);

    const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />);
    await flushEffects();
    const frame = ui.lastFrame() ?? '';
    ui.unmount();

    expect(frame).not.toContain(OSC_LEAD);
    expect(frame).not.toContain('pwned');
    expect(frame).toContain('Failed to save config');
  });

  it('keeps the focus marker on the seat it is on when discovery publishes presets', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 24 });
    const cold = beginDiscovery();
    freshDiscovery(cold, 1, {
      cliTools: [cliDetectionFor('unauthenticated', 'claude-code')],
      providers: [],
    });

    const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />);
    await flushEffects();
    expect(markedRows(ui)).toEqual([expect.stringContaining('PLAN')]);

    const warm = beginDiscovery();
    freshDiscovery(warm, 2);

    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Claude crew');
      expect(markedRows(ui)).toEqual([expect.stringContaining('PLAN')]);
      expect(configStore.get().config?.implementer).toEqual({ kind: 'cli', tool: 'claude-code' });
    });
    ui.unmount();
  });

  it('cold discovery failure stays actionable without claiming tools are absent', async () => {
    const request = beginDiscovery();
    failedDiscovery(request, 1);

    const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />);
    await flushEffects();

    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain('Tool check failed');
    expect(frame).toContain('r retry');
    expect(frame).toContain('esc quit');
    expect(frame).toContain('s settings');
    expect(frame).not.toMatch(/no (planner|tool)/i);

    ui.stdin.write('s');
    await flushEffects();
    expect(overlayStore.get().active).toBe('settings');
    ui.unmount();
  });

  it('opens the picker of the seat under the cursor', async () => {
    const request = beginDiscovery();
    freshDiscovery(request, 1);

    const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />);
    await flushEffects();
    await focusRow(ui, DOWN, 'REVIEW');
    ui.stdin.write(ENTER);

    await vi.waitFor(() => expect(overlayStore.get().active).toBe('reviewer-picker'));
    ui.unmount();
  });

  it('keeps the crew surface reachable after a real config save rejection', async () => {
    await withTempDir('setup-invalid', async (projectDir) => {
      configStore.load(projectDir);
      writeFileSync(join(projectDir, SPLITBRIEF_DIR), 'blocks the canonical config directory');
      const request = beginDiscovery();
      freshDiscovery(request, 1);
      routerStore.init({ screen: 'setup', onComplete: 'home' });

      const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />);
      await flushEffects();
      await continueSetup(ui);

      await vi.waitFor(() =>
        expect(feedbackStore.get()).toMatchObject({
          severity: 'error',
          message: expect.stringContaining('Failed to save config'),
        }),
      );
      await vi.waitFor(() => expect(ui.lastFrame() ?? '').toContain('Failed to save config'));
      expect(ui.lastFrame() ?? '').toContain(CREW_TITLE);
      expect(routerStore.get().screen).toBe('setup');
      expect(existsSync(join(projectDir, '.gitignore'))).toBe(false);
      ui.unmount();
    });
  });

  it('uses the picker sign-in status on the signed-out Setup seat', async () => {
    await withTempDir('setup-seat-status', async (projectDir) => {
      configStore.load(projectDir);
      await configStore.save(
        makeConfig({
          planner: { kind: 'cli', tool: 'codex' },
          implementer: { kind: 'cli', tool: 'claude-code' },
        }),
      );
      const viewport = { cols: 120, rows: 40 };
      terminalSizeStore.__testReset(viewport);
      freshDiscovery(beginDiscovery(), 1, {
        cliTools: [
          cliDetectionFor('unauthenticated', 'codex'),
          cliDetectionFor('ready', 'claude-code'),
        ],
        providers: [],
      });
      const ui = renderFeature(<SetupScreen />, viewport);
      try {
        await vi.waitFor(() => {
          const plan = contentRows(ui).find(
            (line) => line.includes('PLAN') && line.includes('OpenAI Codex CLI'),
          );
          expect(plan).toContain('Needs sign-in');
        });
      } finally {
        ui.unmount();
      }
    });
  });

  it('gives a saved crew the same in-screen check for a signed-out tool, not init', async () => {
    await withTempDir('setup-signed-out-saved', async (projectDir) => {
      configStore.load(projectDir);
      await configStore.save(makeConfig());
      terminalSizeStore.__testReset({ cols: 120, rows: 40 });
      freshDiscovery(beginDiscovery(), 1, {
        cliTools: [
          cliDetectionFor('unauthenticated', 'codex'),
          cliDetectionFor('ready', 'claude-code'),
        ],
        providers: [],
      });

      const ui = renderFeature(<SetupScreen />, { cols: 120, rows: 40 });
      await flushEffects();

      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toContain('Sign in to OpenAI Codex CLI, then ⏎ on a seat and ctrl+r.');
      expect(frame).not.toContain('splitbrief init');
      ui.unmount();
    });
  });

  it('names only the signed-out tools used by a seat or a shown preset', async () => {
    await withTempDir('setup-relevant-tools', async (projectDir) => {
      configStore.load(projectDir);
      await configStore.save(
        makeConfig({
          planner: { kind: 'cli', tool: 'cursor' },
          implementer: { kind: 'cli', tool: 'opencode' },
        }),
      );
      const viewport = { cols: 120, rows: 40 };
      terminalSizeStore.__testReset(viewport);
      freshDiscovery(beginDiscovery(), 1, {
        cliTools: [
          cliDetectionFor('unauthenticated', 'cursor'),
          cliDetectionFor('unauthenticated', 'codex'),
          cliDetectionFor('unauthenticated', 'antigravity'),
          cliDetectionFor('ready', 'opencode'),
        ],
        providers: [],
      });
      const ui = renderFeature(<SetupScreen />, viewport);
      try {
        await flushEffects();
        const instruction = contentRows(ui).find((line) => line.includes('Sign in to'));
        expect(instruction).toContain('Cursor Agent CLI');
        expect(instruction).toContain('OpenAI Codex CLI');
        expect(instruction).not.toContain('Antigravity');
      } finally {
        ui.unmount();
      }
    });
  });

  it('names the signed-out tools and keeps a crew that needs them unavailable', async () => {
    await withTempDir('setup-signed-out', async (projectDir) => {
      configStore.load(projectDir);
      terminalSizeStore.__testReset({ cols: 120, rows: 40 });
      freshDiscovery(beginDiscovery(), 1, {
        cliTools: [
          cliDetectionFor('unauthenticated', 'claude-code'),
          cliDetectionFor('unauthenticated', 'codex'),
          cliDetectionFor('ready', 'opencode'),
        ],
        providers: [],
      });
      const reviewer = configStore.get().config?.reviewer;

      const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />, {
        cols: 120,
        rows: 40,
      });
      await flushEffects();

      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toContain(
        'Sign in to Claude Code CLI, OpenAI Codex CLI, then ⏎ on a seat and ctrl+r.',
      );
      expect(frame).toMatch(/Claude crew, Codex review\s+Unavailable/);

      const panelTop = (text: string) =>
        text.split('\n').findIndex((row) => row.includes('Set up your crew'));
      await focusRow(ui, UP, 'Claude crew, Codex review');
      const focused = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(focused).toContain('↑↓ select · change the seats listed above · esc quit');
      expect.soft(focused).toContain('Claude Code CLI, OpenAI Codex CLI · Needs sign-in');
      expect(panelTop(focused)).toBe(panelTop(frame));
      ui.stdin.write(ENTER);
      await flushEffects();

      expect(configStore.get().config?.reviewer).toEqual(reviewer);
      ui.unmount();
    });
  });

  it('applies a crew preset and completes to workflow with the canonical config', async () => {
    await withTempDir('setup-complete', async (projectDir) => {
      configStore.load(projectDir);
      const request = beginDiscovery();
      freshDiscovery(request, 1);
      const attachedInputs: AttachedInput[] = [
        { path: join(projectDir, 'notes.md'), kind: 'text' },
        { path: join(projectDir, 'mock.png'), kind: 'image' },
      ];
      routerStore.init({
        screen: 'setup',
        onComplete: 'workflow',
        feature: 'Keep setup behavior',
        plannerContext: 'Use the selected planner',
        attachedInputs,
        allowRepoRunners: true,
      });
      terminalSizeStore.__testReset({ cols: 80, rows: 24 });
      const prepare = vi.fn(async (input: PrepareExecutionInput) => preparedOutcome(input));

      const ui = renderFeature(<SetupScreen prepare={prepare} />);
      await flushEffects();

      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame.split('\n').length).toBeLessThanOrEqual(24);
      expect(frame.split('\n').every((line) => getTerminalCellWidth(line) <= 80)).toBe(true);

      await focusRow(ui, UP, 'Claude crew, Codex review');
      ui.stdin.write(ENTER);
      // The store takes the saved revision after the write lands; Continue saves against it.
      await vi.waitFor(() => {
        expect(loadConfig(projectDir).config.reviewer).toMatchObject({
          kind: 'cli',
          tool: 'codex',
        });
        expect(configStore.get().revision).toEqual(loadConfig(projectDir).revision);
      });
      await continueSetup(ui);

      let routedExecution: PreparedExecution | undefined;
      await vi.waitFor(() => {
        const route = routerStore.get();
        expect(route.screen).toBe('workflow');
        if (route.screen === 'workflow' && route.execution.kind === 'local') {
          routedExecution = route.execution.prepared;
          expect(route.execution.prepared.runtime).toMatchObject({
            feature: 'Keep setup behavior',
            plannerContext: 'Use the selected planner',
            attachedInputs,
            allowRepoRunners: true,
          });
        }
      });
      expect(prepare).toHaveBeenCalledOnce();
      const preparationInput = prepare.mock.calls[0]?.[0];
      expect(preparationInput?.attachedInputs).toEqual(attachedInputs);
      expect(preparationInput?.effectiveConfig).toBe(configStore.get().config);
      expect(preparationInput?.policy).toMatchObject({
        purpose: 'new-workflow',
        interaction: 'interactive',
        allowRepoRunners: true,
        allowHooks: false,
        unverifiedAuth: 'disclosed',
        onTieredApproval: openApprovalPrompt,
      });
      if (routedExecution?.session.kind !== 'new') {
        throw new Error('Expected a routed new-session execution.');
      }
      const routedSessionDir = sessionDir(
        routedExecution.session.ref.projectDir,
        routedExecution.session.ref.sessionId,
      );
      expect(existsSync(routedSessionDir)).toBe(true);
      expect(existsSync(join(routedSessionDir, '.prepare-owner.json'))).toBe(false);
      expect(readActive(projectDir)).toBe(routedExecution.session.ref.sessionId);
      expect(configPath(projectDir)).toBe(join(projectDir, SPLITBRIEF_DIR, CONFIG_FILE));
      expect(existsSync(configPath(projectDir))).toBe(true);
      expect(readdirSync(join(projectDir, SPLITBRIEF_DIR))).toEqual(
        expect.arrayContaining([CONFIG_FILE, 'active', 'sessions']),
      );

      const persisted = loadConfig(projectDir).config;
      expect(persisted).toMatchObject({
        version: 3,
        planner: { kind: 'cli', tool: 'claude-code' },
        reviewer: { kind: 'cli', tool: 'codex' },
      });
      ui.unmount();
    });
  });

  it('completes to home for the init entry point, which carries no pending feature', async () => {
    await withTempDir('setup-init', async (projectDir) => {
      configStore.load(projectDir);
      const request = beginDiscovery();
      freshDiscovery(request, 1);
      // What `splitbrief init` routes to before rendering the app.
      routerStore.init({ screen: 'setup', onComplete: 'home' });

      const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />);
      await flushEffects();
      expect(routerStore.get().screen).toBe('setup');
      expect(ui.lastFrame() ?? '').toContain(CREW_TITLE);

      await continueSetup(ui);

      await vi.waitFor(() => expect(routerStore.get().screen).toBe('home'));
      expect(feedbackStore.get()).toMatchObject({
        message: 'Saved your crew to .splitbrief/config.yaml · Added .splitbrief/ to .gitignore',
        severity: 'info',
      });
      expect(existsSync(configPath(projectDir))).toBe(true);
      expect(readFileSync(join(projectDir, '.gitignore'), 'utf8')).toBe('.splitbrief/\n');
      ui.unmount();
    });
  });

  it('leaves .gitignore unchanged when Continue saves over an existing config', async () => {
    await withTempDir('setup-reconfigure-ignore', async (projectDir) => {
      configStore.load(projectDir);
      freshDiscovery(beginDiscovery(), 1);
      routerStore.init({ screen: 'setup', onComplete: 'home' });
      const first = renderFeature(
        <SetupScreen prepare={async (input) => preparedOutcome(input)} />,
      );
      await flushEffects();
      await continueSetup(first);
      await vi.waitFor(() => expect(routerStore.get().screen).toBe('home'));
      first.unmount();
      unlinkSync(join(projectDir, '.gitignore'));

      // What `splitbrief init --reconfigure` routes to before rendering the app.
      routerStore.init({ screen: 'setup', onComplete: 'home' });
      const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />);
      await flushEffects();
      await continueSetup(ui);

      await vi.waitFor(() => expect(routerStore.get().screen).toBe('home'));
      expect(feedbackStore.get()).toMatchObject({
        message: 'Saved your crew to .splitbrief/config.yaml',
        severity: 'info',
      });
      expect(existsSync(join(projectDir, '.gitignore'))).toBe(false);
      ui.unmount();
    });
  });

  it('reports the ignore rule on the first save, a ready-made crew, and not on Continue after it', async () => {
    await withTempDir('setup-first-save-ignore', async (projectDir) => {
      configStore.load(projectDir);
      const request = beginDiscovery();
      freshDiscovery(request, 1);
      routerStore.init({ screen: 'setup', onComplete: 'home' });
      terminalSizeStore.__testReset({ cols: 140, rows: 40 });
      const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />);
      await flushEffects();
      expect(existsSync(join(projectDir, SPLITBRIEF_DIR))).toBe(false);

      await focusRow(ui, UP, 'Claude crew, Codex review');
      ui.stdin.write(ENTER);

      const ignorePath = join(projectDir, '.gitignore');
      await vi.waitFor(() =>
        expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Added .splitbrief/ to .gitignore'),
      );
      expect(feedbackStore.get().message).toBe(
        'Saved Claude crew, Codex review to .splitbrief/config.yaml · Added .splitbrief/ to .gitignore',
      );
      expect(stripAnsiStyles(ui.lastFrame() ?? '').split('.gitignore')).toHaveLength(2);
      expect(existsSync(configPath(projectDir))).toBe(true);
      expect(readFileSync(ignorePath, 'utf8')).toBe('.splitbrief/\n');
      await vi.waitFor(() =>
        expect(configStore.get().revision).toEqual(loadConfig(projectDir).revision),
      );

      await continueSetup(ui);

      await vi.waitFor(() => expect(routerStore.get().screen).toBe('home'));
      expect(feedbackStore.get()).toMatchObject({
        message: 'Saved your crew to .splitbrief/config.yaml',
        severity: 'info',
      });
      expect(readFileSync(ignorePath, 'utf8')).toBe('.splitbrief/\n');
      ui.unmount();
    });
  });

  it('initializes ignore rules only on the first successful Setup save', async () => {
    await withTempDir('setup-ignore-once', async (projectDir) => {
      configStore.load(projectDir);
      const request = beginDiscovery();
      freshDiscovery(request, 1);
      routerStore.init({ screen: 'setup', onComplete: 'workflow', feature: 'Keep first setup' });
      const ui = renderFeature(
        <SetupScreen prepare={async () => ({ kind: 'blocked', report: prioritizedReport() })} />,
      );
      await flushEffects();
      await continueSetup(ui);

      const ignorePath = join(projectDir, '.gitignore');
      await vi.waitFor(() => expect(ui.lastFrame()).toContain('The primary blocker.'));
      expect(ui.lastFrame()).toContain(CREW_TITLE);
      expect(ui.lastFrame()).not.toContain('blocker.first');
      expect(readFileSync(ignorePath, 'utf8')).toBe('.splitbrief/\n');
      const before = 'node_modules/\n';
      writeFileSync(ignorePath, before);
      await flushEffects();
      ui.stdin.write(ESC);
      await vi.waitFor(() => expect(ui.lastFrame()).not.toContain('The primary blocker.'));
      await continueSetup(ui);

      await vi.waitFor(() => expect(ui.lastFrame()).toContain('The primary blocker.'));
      expect(readFileSync(ignorePath, 'utf8')).toBe(before);
      ui.unmount();
    });
  });

  it('reports ignore initialization failure and keeps Setup available for retry', async () => {
    await withTempDir('setup-ignore-failure', async (projectDir) => {
      configStore.load(projectDir);
      const request = beginDiscovery();
      freshDiscovery(request, 1);
      routerStore.init({ screen: 'setup', onComplete: 'home' });
      const sentinel = join(projectDir, 'external-ignore');
      writeFileSync(sentinel, 'external sentinel\n');
      const ignorePath = join(projectDir, '.gitignore');
      symlinkSync(sentinel, ignorePath);
      const ui = renderFeature(<SetupScreen prepare={async (input) => preparedOutcome(input)} />);
      await flushEffects();
      await continueSetup(ui);

      await vi.waitFor(() => expect(feedbackStore.get()).toMatchObject({ severity: 'error' }));
      expect(routerStore.get().screen).toBe('setup');
      expect(readFileSync(sentinel, 'utf8')).toBe('external sentinel\n');
      unlinkSync(ignorePath);
      ui.stdin.write(ENTER);

      await vi.waitFor(() => expect(routerStore.get().screen).toBe('home'));
      expect(readFileSync(ignorePath, 'utf8')).toBe('.splitbrief/\n');
      ui.unmount();
    });
  });

  it.each([
    ['none', '\u001bc'],
    ['worktree', '\u001bw'],
  ] as const)('one key saves %s from blocked Setup', async (choice, key) => {
    await withTempDir('setup-isolation', async (projectDir) => {
      writeFileSync(join(projectDir, 'package.json'), '{"workspaces":["packages/*"]}');
      configStore.load(projectDir);
      freshDiscovery(beginDiscovery(), 1);
      const feature = 'Keep the original Setup request';
      const plannerContext = 'Keep its planner context';
      const attachedInputs: AttachedInput[] = [
        { path: join(projectDir, 'notes.md'), kind: 'text' },
      ];
      routerStore.init({
        screen: 'setup',
        onComplete: 'workflow',
        feature,
        plannerContext,
        attachedInputs,
        allowRepoRunners: true,
      });
      const savedChoice = () =>
        readConfigDocument(projectDir).document.getIn(['workflow', 'isolation']);
      const prepare = vi.fn(async (input: PrepareExecutionInput): Promise<PreparationOutcome> => {
        const checks = buildIsolationChecks(
          projectDir,
          savedChoice() === undefined ? undefined : input.effectiveConfig.workflow.isolation,
        );
        const counts = countReadinessChecks(checks);
        const report = {
          ...prioritizedReport(),
          projectDir,
          status: aggregateReadinessStatus(counts),
          counts,
          sections: [{ id: 'repo', title: 'Repository', checks }],
        };
        return report.status === 'blocked'
          ? { kind: 'blocked', report }
          : {
              kind: 'failed',
              report,
              error: new Error('Stopped at the test runner boundary.'),
            };
      });
      const viewport = { cols: 60, rows: 18 };
      terminalSizeStore.__testReset({ ...viewport, isSmall: false });
      const ui = renderFeature(<SetupScreen prepare={prepare} />, viewport);
      try {
        await flushEffects();
        await continueSetup(ui);
        await vi.waitFor(() =>
          expect(ui.lastFrame()).toContain('The project links workspace packages'),
        );
        expect(ui.lastFrame()).toContain('alt+c checkout · alt+w worktree · ctrl+d details');
        expect(savedChoice()).toBeUndefined();
        ui.stdin.write(key);
        await vi.waitFor(() => expect(savedChoice()).toBe(choice));
        await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
        for (const [input] of prepare.mock.calls) {
          expect(input).toMatchObject({
            feature,
            plannerContext,
            attachedInputs,
            policy: { allowRepoRunners: true },
          });
        }
        expect(prepare.mock.calls[1]?.[0].effectiveConfig.workflow.isolation).toBe(choice);
        expect(routerStore.get().screen).toBe('setup');
      } finally {
        ui.unmount();
      }
    });
  });

  it.each([
    [{ cols: 60, rows: 18 }, 'alt+c checkout · alt+w worktree · ctrl+d details'],
    [{ cols: 80, rows: 24 }, 'alt+c use your checkout · alt+w keep the worktree · ctrl+d details'],
  ] as const)('keeps the key that opens a cut isolation notice at %o', async (viewport, legend) => {
    await withTempDir('setup-isolation-cut', async (projectDir) => {
      writeFileSync(join(projectDir, 'package.json'), '{"workspaces":["packages/*"]}');
      configStore.load(projectDir);
      freshDiscovery(beginDiscovery(), 1);
      routerStore.init({ screen: 'setup', onComplete: 'workflow', feature: 'Cut notice' });
      const checks = buildIsolationChecks(projectDir, undefined);
      const counts = countReadinessChecks(checks);
      const blocked: ReadinessReport = {
        ...prioritizedReport(),
        projectDir,
        status: aggregateReadinessStatus(counts),
        counts,
        sections: [{ id: 'repo', title: 'Repository', checks }],
      };
      const prepare = vi.fn(
        async (): Promise<PreparationOutcome> => ({ kind: 'blocked', report: blocked }),
      );
      terminalSizeStore.__testReset({ ...viewport, isSmall: false });
      const ui = renderFeature(<SetupScreen prepare={prepare} />, viewport);
      try {
        await flushEffects();
        await continueSetup(ui);
        await vi.waitFor(() =>
          expect(ui.lastFrame()).toContain('The project links workspace packages'),
        );
        const rows = contentRows(ui);
        expect(rows.some((row) => /… +\S/u.test(row))).toBe(true);
        expect(rows.map((row) => row.replace(/[│|]\s*$/u, '').trim())).toContain(legend);
        ui.stdin.write('\x04');
        await vi.waitFor(() => expect(overlayStore.get().active).toBe('preparation-details'));
      } finally {
        ui.unmount();
      }
    });
  });

  it('blocked preparation retries with config saved in Settings', async () => {
    await withTempDir('setup-blocked', async (projectDir) => {
      configStore.load(projectDir);
      const request = beginDiscovery();
      freshDiscovery(request, 1);
      routerStore.init({ screen: 'setup', onComplete: 'workflow', feature: 'Blocked start' });
      const blocked = prioritizedReport();
      const prepare = vi.fn(
        async (_input: PrepareExecutionInput): Promise<PreparationOutcome> => ({
          kind: 'blocked',
          report: blocked,
        }),
      );
      const ui = renderFeature(<SetupScreen prepare={prepare} />);
      await flushEffects();
      await continueSetup(ui);

      await vi.waitFor(() => expect(ui.lastFrame() ?? '').toContain('The primary blocker.'));
      const frame = ui.lastFrame() ?? '';
      expect(frame).toContain('Set up your crew');
      expect(frame).not.toContain('Another hidden warning.');
      expect(frame).toContain('r retry');
      expect(frame).toContain('esc dismiss');
      expect(frame).toContain('s settings');
      expect(routerStore.get().screen).toBe('setup');

      ui.stdin.write('s');
      await flushEffects();
      expect(overlayStore.get().active).toBe('settings');
      const settingsConfig = makeConfig({
        planner: { kind: 'cli', tool: 'codex' },
      });
      await expect(configStore.save(settingsConfig)).resolves.toMatchObject({ kind: 'saved' });
      overlayStore.close();
      await flushEffects();
      ui.stdin.write('r');
      await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
      expect(prepare.mock.calls[1]?.[0].effectiveConfig).toEqual(settingsConfig);
      ui.stdin.write(ESC);
      await flushEffects();
      await vi.waitFor(() => expect(ui.lastFrame() ?? '').toContain(CREW_TITLE));
      expect(routerStore.get().screen).toBe('setup');
      ui.unmount();
    });
  });

  it.each(['Escape', 'unmount'] as const)(
    'reports a real stale cleanup failure after %s without navigating',
    async (exitMode) => {
      await withTempDir(`setup-cleanup-${exitMode.toLowerCase()}`, async (projectDir) => {
        configStore.load(projectDir);
        const request = beginDiscovery();
        freshDiscovery(request, 1);
        routerStore.init({ screen: 'setup', onComplete: 'workflow', feature: 'Late result' });
        const pending = Promise.withResolvers<PreparationOutcome>();
        let signal: AbortSignal | undefined;
        const prepare = vi.fn((input: PrepareExecutionInput) => {
          signal = input.signal;
          return pending.promise;
        });
        const ui = renderFeature(<SetupScreen prepare={prepare} />);
        await flushEffects();

        await continueSetup(ui);
        await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(ui.lastFrame() ?? '').toContain('Checking tools'));
        expect(ui.lastFrame() ?? '').toContain(CREW_TITLE);

        if (exitMode === 'Escape') {
          // The crew panel never left, so the cancelled attempt is what this waits on.
          ui.stdin.write(ESC);
          await vi.waitFor(() => expect(signal?.aborted).toBe(true));
          expect(ui.lastFrame() ?? '').toContain(CREW_TITLE);
        } else {
          ui.unmount();
        }
        expect(signal?.aborted).toBe(true);

        const input = prepare.mock.calls[0]?.[0];
        if (!input) throw new Error('Expected a preparation input.');
        const late = preparedOutcome(input);
        if (late.kind !== 'prepared' || late.execution.session.kind !== 'new') {
          throw new Error('Expected a newly prepared late result.');
        }
        const lateSessionDir = sessionDir(
          late.execution.session.ref.projectDir,
          late.execution.session.ref.sessionId,
        );
        unlinkSync(join(lateSessionDir, '.prepare-owner.json'));
        pending.resolve(late);

        await vi.waitFor(() => {
          expect(feedbackStore.get()).toMatchObject({
            severity: 'error',
            message: expect.stringContaining('Could not clean up tool preparation'),
          });
        });
        expect(existsSync(lateSessionDir)).toBe(true);
        expect(routerStore.get().screen).toBe('setup');
        if (exitMode === 'Escape') ui.unmount();
      });
    },
  );

  it('closes the approval prompt of its own start when setup goes away', async () => {
    await withTempDir('setup-leave-approval', async (projectDir) => {
      configStore.load(projectDir);
      const request = beginDiscovery();
      freshDiscovery(request, 1);
      routerStore.init({
        screen: 'setup',
        onComplete: 'workflow',
        feature: 'Leave during approval',
      });
      const pending = Promise.withResolvers<PreparationOutcome>();
      const prepare = vi.fn(async (input: PrepareExecutionInput) => {
        const onTieredApproval = input.policy.onTieredApproval;
        if (!onTieredApproval) throw new Error('Expected the interactive approval callback.');
        await onTieredApproval({
          tier: 'confirm',
          actionClass: 'runner_trust',
          actionDescription: 'Run the configured custom tool',
          phase: 'planning',
        });
        return pending.promise;
      });
      const ui = renderFeature(<SetupScreen prepare={prepare} />);
      await flushEffects();
      await continueSetup(ui);
      await vi.waitFor(() =>
        expect(ui.lastFrame() ?? '').toContain('Run the configured custom tool'),
      );

      ui.unmount();
      expect(approvalPromptStore.get().status).toBe('idle');
      pending.resolve({ kind: 'aborted' });
      await flushEffects();
    });
  });

  it('leaves the approval prompt of a continuation open when setup goes away', async () => {
    await withTempDir('setup-leave-continue', async (projectDir) => {
      configStore.load(projectDir);
      const request = beginDiscovery();
      freshDiscovery(request, 1);
      const state = {
        ...createInitialState('continue under setup'),
        phase: 'implementing' as const,
      };
      const record = makeRunRecord({
        ref: { projectDir, sessionId: 'continue-under-setup' },
        feature: state.feature,
      });
      const pending = Promise.withResolvers<PreparationOutcome>();
      const deps: SessionSelectDeps = {
        applying: () => false,
        hydrateRun: async () => {},
        loadResumeState: () => ({ kind: 'loaded', state }),
        prepareResume: async () => {
          await openApprovalPrompt({
            tier: 'confirm',
            actionClass: 'runner_trust',
            actionDescription: 'Approve the configured runner for this continue',
            phase: 'implementing',
          });
          return pending.promise;
        },
        cancelPendingApproval: closeApprovalPrompt,
      };
      const ui = renderFeature(<SetupScreen />);
      await flushEffects();
      const selection = continueRunInPlace({ record, state, deps });
      await vi.waitFor(() => expect(approvalPromptStore.get().status).toBe('pending'));
      expect(sessionSelectStore.get().preparation.kind).toBe('preparing');

      ui.unmount();
      expect(approvalPromptStore.get().status).toBe('pending');
      closeApprovalPrompt();
      pending.resolve({ kind: 'aborted' });
      await selection;
      sessionSelectStore.reset();
    });
  });

  it('failed preparation keeps Setup available with the config blocker under details', async () => {
    await withTempDir('setup-failed', async (projectDir) => {
      configStore.load(projectDir);
      const request = beginDiscovery();
      freshDiscovery(request, 1);
      routerStore.init({ screen: 'setup', onComplete: 'workflow', feature: 'Failed start' });
      const failedReport = prioritizedReport();
      const prepare = vi.fn(
        async (): Promise<PreparationOutcome> => ({
          kind: 'failed',
          report: failedReport,
          error: new Error('The runner check did not complete.'),
        }),
      );
      function SetupAndDetails() {
        const details = overlayStore.use((state) => state.active === 'preparation-details');
        return (
          <>
            <SetupScreen prepare={prepare} />
            {details && <PreparationDetails />}
          </>
        );
      }
      const ui = renderFeature(<SetupAndDetails />);
      await flushEffects();
      await continueSetup(ui);

      await vi.waitFor(() =>
        expect(ui.lastFrame() ?? '').toContain('The runner check did not complete.'),
      );
      const frame = ui.lastFrame() ?? '';
      expect(frame).not.toContain('A lower-priority warning.');
      expect(frame).toContain('ctrl+d details');
      ui.stdin.write('\x04');
      await vi.waitFor(() => expect(ui.lastFrame()).toContain('The primary blocker.'));
      expect(ui.lastFrame()).toContain('Tool preparation · Details');
      expect(frame).toContain('r retry');
      expect(frame).toContain('esc dismiss');
      expect(frame).toContain('s settings');
      expect(routerStore.get().screen).toBe('setup');
      ui.unmount();
    });
  });
});
