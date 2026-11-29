import { seedStaleDiscovery } from '#testing/helpers/factories/detection.js';
import { existsSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import chalk from 'chalk';
import { defaultTheme } from '../../components/theme.js';
import { paint } from '../../core/theme/paint.js';
import {
  installClipboardExecFixture,
  readClipboardExecCalls,
  resetClipboardExecFixture,
  restoreClipboardExecFixture,
} from '#testing/helpers/clipboard-exec-fixture.js';
import { forceUnicodeGlyphs } from '#testing/helpers/glyphs.js';
import { LONG_COMPOSER_DRAFT } from '#testing/visual/fixtures/common.js';
import { acrossNoticeEdges } from '#testing/helpers/notice-text.js';
import { flushEffects, renderFeature, tick } from '#testing/helpers/ink.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { cliDetectionFor } from '#testing/helpers/factories/detection.js';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import { makeSession } from '#testing/helpers/factories/session.js';
import { makeSummary } from '#testing/helpers/factories/summary.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { writeConfigYaml } from '#testing/helpers/config-io.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { saveSummary } from '../../core/sessions/io.js';
import { LOCKFILE_PING_INTERVAL_MS } from '../../engine/orchestrator/run/heartbeat.js';
import { sessionsStore } from '../../stores/project/sessions.js';
import { prepareNewSession } from '../../core/sessions/prepare.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { loadOwnerWorkflowState } from '../../core/state/resume-hydration.js';
import { createInitialState } from '../../core/state/machine.js';
import { PLANNER_INHERITANCE } from '../../core/crew/identity.js';
import { configStore } from '../../stores/project/config.js';
import { detectionStore } from '../../stores/discovery/detection.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { overlayStore } from '../../stores/ui/overlay.js';
import { feedbackStore } from '../../stores/ui/feedback.js';
import { routerStore } from '../../stores/navigation/router.js';
import {
  continueRunInPlace,
  sessionSelectStore,
  type SessionSelectDeps,
} from '../../stores/navigation/session-select.js';
import { inputHistoryStore } from '../../stores/ui/input-history.js';
import { createDraftDocument } from '../../core/composer/document.js';
import { composerDraftStore } from '../../stores/ui/composer-draft.js';
import { getTerminalCellWidth } from '../../utils/display-text/width.js';
import type { RuntimeCommandDef } from '../../core/runtime/commands/types.js';
import type { ReadinessCheck, ReadinessReport } from '../../core/readiness/types.js';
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
import { CONFIRM_PHRASE, type TieredApprovalResponse } from '../../core/approval/types.js';
import { createMockFilteredStdin, pointerEvent } from '#testing/helpers/mouse-zones.js';
import { wireAppMouse } from '../mouse.js';
import { getLogo } from '../../features/home/logo.js';
import { formatNeedsSignInSaveFeedback } from '../../features/runners/picker/labels.js';
import { formatConfigSaveSuccess } from '../../stores/project/save-feedback.js';
import { SOFT_SEP } from '../../core/separators.js';
import { overlayRect } from '../../core/navigation/overlay-rect.js';
import { trackProbe } from '../../engine/probe-activity.js';
import { HomeScreen, type HomeScreenDeps } from './home.js';
import { testCliSeats } from '#testing/helpers/runner-gate.js';

// The composer lists the project files with a git child. Each test deletes its project folder at
// the end, and a git child that reads its working folder after that scans the whole temp folder.
vi.mock('../../lib/git/files.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/git/files.js')>()),
  listTrackedAndUntrackedFiles: async () => null,
}));

const prepareExecutionMock = vi.fn<(input: PrepareExecutionInput) => Promise<PreparationOutcome>>();

const originalPlatform = process.platform;

const CTRL_R = '\x12';
const ARROW_DOWN = '\u001b[B';
const ARROW_UP = '\u001b[A';
const ESC = '\u001b';
const ENTER = '\r';
const DEFAULT_HOME_HINT = '/help · /crew · /settings · /skills · ctrl+p commands';
const HOME_HINT = '/help · /crew · /settings · /skills · ctrl+r recent · ctrl+p commands';
const RECENT_SESSIONS_HINT = '↑↓ select · ⏎ open · y copy · esc back';
const CHECKING_STATUS = 'Checking tools · esc cancel';
const FOCUS_BAR = '▌';
const DISCOVERY_CONTEXTS = {
  readiness: 'home:readiness',
  modelsDev: 'home:models-dev',
  cliModels: 'home:cli-models',
};

const COMMANDS: RuntimeCommandDef[] = [
  {
    kind: 'noarg',
    name: '/help',
    label: 'Help',
    description: 'Show help',
    category: 'navigate',
    validScreens: ['home'],
    handler: () => {},
  },
  {
    kind: 'arg',
    name: '/image',
    label: 'Image',
    description: 'Attach an image',
    category: 'navigate',
    args: { kind: 'free', hint: '<path>' },
    validScreens: ['home'],
    handler: () => {},
  },
];

function readinessReport(checks: ReadinessCheck[] = []): ReadinessReport {
  const counts = {
    ok: checks.filter((check) => check.severity === 'ok').length,
    info: checks.filter((check) => check.severity === 'info').length,
    warning: checks.filter((check) => check.severity === 'warning').length,
    blocker: checks.filter((check) => check.severity === 'blocker').length,
  };
  const blocked = counts.blocker > 0;
  return {
    generatedAt: '2026-08-04T00:00:00.000Z',
    projectDir: '/project',
    status: blocked ? 'blocked' : 'ready',
    counts,
    nextAction: blocked
      ? { kind: 'exit', label: 'Exit', reason: 'Resolve the blocker.' }
      : { kind: 'continue', label: 'Continue', reason: 'Ready.' },
    sections: checks.length > 0 ? [{ id: 'tools', title: 'Configured tools', checks }] : [],
    metadata: {},
  };
}

function preparedExecution(input: PrepareExecutionInput): PreparedExecution {
  const report = readinessReport();
  const sessionId = 'existingSession' in input ? input.existingSession.sessionId : 'home-prepared';
  const receipt = {
    version: 1 as const,
    sessionId,
    generation: '11111111-1111-4111-8111-111111111111',
  };
  return {
    purpose: input.policy.purpose,
    config: input.effectiveConfig,
    sourceConfig: input.effectiveConfig,
    preparationId: 'home-preparation',
    report,
    gates: [],
    cliSeats: testCliSeats([]),
    session:
      'existingSession' in input
        ? { kind: 'existing', ref: input.existingSession, active: receipt }
        : newPreparedSession(input, report),
    runtime: {
      feature: input.feature,
      ...(input.plannerContext !== undefined && { plannerContext: input.plannerContext }),
      ...(input.resumeState !== undefined && { resumeState: input.resumeState }),
      allowRepoRunners: input.policy.allowRepoRunners,
      allowHooks: input.policy.allowHooks,
    },
  };
}

function newPreparedSession(
  input: Exclude<PrepareExecutionInput, { existingSession: object }>,
  report: ReadinessReport,
): Extract<PreparedExecution['session'], { kind: 'new' }> {
  const prepared = prepareNewSession({
    projectDir: input.projectDir,
    feature: input.feature,
    config: input.effectiveConfig,
    report,
  });
  if (prepared.kind === 'aborted') throw new Error('Expected the test session to be prepared.');
  return { kind: 'new', ...prepared.session };
}

function preparedResumeExecution(
  input: Parameters<HomeScreenDeps['sessionSelect']['prepareResume']>[0],
): PreparedExecution {
  const active = {
    version: 1 as const,
    sessionId: input.ref.sessionId,
    generation: '22222222-2222-4222-8222-222222222222',
  };
  return {
    purpose: 'resume',
    config: makeConfig(),
    sourceConfig: makeConfig(),
    preparationId: 'home-resume-preparation',
    report: readinessReport(),
    gates: [],
    cliSeats: testCliSeats([]),
    session: { kind: 'existing', ref: input.ref, active },
    runtime: {
      feature: input.state.feature,
      resumeState: input.state,
      allowRepoRunners: false,
      allowHooks: false,
    },
  };
}

const HOME_DEPS: HomeScreenDeps = {
  prepareExecution: prepareExecutionMock,
  sessionSelect: {
    applying: () => false,
    loadResumeState: loadOwnerWorkflowState,
    prepareResume: async (input) => ({
      kind: 'prepared',
      execution: preparedResumeExecution(input),
    }),
    hydrateRun: async () => {},
  },
};

// Ink lays out at stdout.columns, so a mount that ignores the seeded viewport
// renders the body at a width the screen never asked for: at 120 the wide body
// (108) overflows the helper's 100-column default and the frame loses its left
// edge — the outdent cursor first.
function seededViewport() {
  const { cols, rows } = terminalSizeStore.get();
  return { cols, rows };
}

// The temp project every suite in this file works in; `renderHome` seeds the session store from it.
let projectDir = '';

// A first tool check that settled without a result: it failed, or it could not run.
function settleColdDiscovery(readiness: 'failed' | 'not-run'): void {
  const request = detectionStore.beginRefresh({ contexts: DISCOVERY_CONTEXTS });
  expect(
    detectionStore.publish({
      request,
      result: {
        providers: [],
        cliTools: [],
        catalog: null,
        cliModels: [],
        generation: 1,
        outcomes: {
          readiness:
            readiness === 'failed'
              ? {
                  kind: 'failed',
                  source: 'readiness',
                  contextKey: DISCOVERY_CONTEXTS.readiness,
                  generation: 1,
                  requestId: 1,
                  checkedAt: 100,
                  error: { kind: 'timeout', message: 'Discovery request timed out.' },
                }
              : {
                  kind: 'not-run',
                  source: 'readiness',
                  contextKey: DISCOVERY_CONTEXTS.readiness,
                  reason: 'offline',
                },
          modelsDev: {
            kind: 'not-run',
            source: 'models-dev',
            contextKey: DISCOVERY_CONTEXTS.modelsDev,
            reason: 'offline',
          },
          cliModels: {
            kind: 'not-run',
            source: 'cli-models',
            contextKey: DISCOVERY_CONTEXTS.cliModels,
            reason: 'offline',
          },
        },
      },
    }),
  ).toBe(true);
}

// Boot loads the session list before the screen mounts; the screen never reads
// the directory itself, so a test seeds the store the same way.
function renderHome(deps: HomeScreenDeps = HOME_DEPS) {
  sessionsStore.load(projectDir);
  return renderFeature(
    <HomeScreen commands={COMMANDS} onRuntimeCommand={() => {}} deps={deps} />,
    seededViewport(),
  );
}

beforeEach(() => {
  prepareExecutionMock.mockReset();
  prepareExecutionMock.mockImplementation(async (input) => ({
    kind: 'prepared',
    execution: preparedExecution(input),
  }));
});

function lineContaining(frame: string, text: string): string {
  const line = stripAnsiStyles(frame)
    .split('\n')
    .find((candidate) => candidate.includes(text));
  expect(line).toBeDefined();
  return line ?? '';
}

function expectLineContains(frame: string, anchor: string, text: string): void {
  const line = lineContaining(frame, anchor);
  expect(line).toContain(text);
}

/** A notice box: the tone frame, one padding cell each side, the glyph on the first row only. */
function framedNotice(rows: readonly string[], lead: string, width: number): string[] {
  const inner = width - 4;
  return [
    `╭${'─'.repeat(width - 2)}╮`,
    ...rows.map((row, index) => {
      const text = `${index === 0 ? lead : ' '.repeat(lead.length)}${row}`;
      return `│ ${text.padEnd(inner)} │`;
    }),
    `╰${'─'.repeat(width - 2)}╯`,
  ];
}

/** The trimmed rows of the notice that sits directly on the composer box, and the box's top row. */
function noticeOnComposer(frame: string): { notice: string[]; composerTop: string } {
  const rows = stripAnsiStyles(frame)
    .split('\n')
    .map((row) => row.trim());
  const prompt = rows.findLastIndex((row) => row.includes('›'));
  const composerTop = prompt - 1;
  const noticeBottom = composerTop - 1;
  let noticeTop = noticeBottom;
  while (noticeTop > 0 && !(rows[noticeTop] ?? '').startsWith('╭')) noticeTop -= 1;
  return {
    notice: rows.slice(noticeTop, noticeBottom + 1),
    composerTop: rows[composerTop] ?? '',
  };
}

function columnIndexOf(frame: string, text: string): number {
  return lineContaining(frame, text).indexOf(text);
}

describe('HomeScreen', () => {
  beforeEach(() => {
    forceUnicodeGlyphs();
    resetAllStores();
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    projectDir = createTempDir('home-screen-test');
    configStore.__testReset({ config: makeConfig(), projectDir });
  });

  afterEach(() => {
    resetAllStores();
    cleanupTempDir(projectDir);
    projectDir = '';
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  it('shows the missing config and Setup save path once, then removes the notice after saving', async () => {
    configStore.load(projectDir);
    const ui = renderHome();
    await flushEffects();
    const notice = 'No config. Setup saves .splitbrief/config.yaml.';
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame.split(notice)).toHaveLength(2);
    const lines = frame.split('\n');
    const column = (text: string) => lines.find((line) => line.includes(text))?.indexOf(text);
    expect(column(notice)).toBe(column('skills:'));
    await configStore.save(makeConfig());
    await vi.waitFor(() => expect(ui.lastFrame() ?? '').not.toContain('No config.'));
    ui.unmount();
  });

  it('retries the visible draft with its attachments when Enter follows a failed start', async () => {
    const externalDir = createTempDir('home-outside-files-');
    const textPath = join(externalDir, 'notes.md');
    const imagePath = join(externalDir, 'shot.png');
    writeFileSync(textPath, 'Outside body\n');
    writeFileSync(imagePath, 'image');
    configStore.__testReset({
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
      projectDir,
    });
    prepareExecutionMock.mockResolvedValueOnce({ kind: 'failed', error: new Error('Try again') });
    prepareExecutionMock.mockResolvedValue({ kind: 'aborted' });
    const ui = renderHome();
    try {
      await flushEffects();
      composerDraftStore.requestDocument({
        version: 1,
        parts: [
          { kind: 'text', text: `read @${textPath} ` },
          {
            kind: 'image',
            attachment: {
              id: 'home-image',
              kind: 'image',
              path: imagePath,
              mimeType: 'image/png',
              sizeBytes: 5,
            },
          },
        ],
      });
      await flushEffects();
      ui.stdin.write(ENTER);
      await vi.waitFor(() => expect(ui.lastFrame()).toContain('Try again'));
      const feature = `read @${textPath} [image:home-image]`;
      const plannerContext = `--- @${textPath} ---\nOutside body\n`;
      const attachedInputs = [
        { path: realpathSync(textPath), kind: 'text' },
        { path: realpathSync(imagePath), kind: 'image' },
      ];
      expect(prepareExecutionMock.mock.calls[0]?.[0]).toMatchObject({
        feature,
        plannerContext,
        attachedInputs,
      });
      await flushEffects();
      ui.stdin.write(ENTER);
      await vi.waitFor(() => expect(prepareExecutionMock).toHaveBeenCalledTimes(2));
      expect(prepareExecutionMock.mock.calls[1]?.[0]).toMatchObject({
        feature,
        plannerContext,
        attachedInputs,
      });
    } finally {
      ui.unmount();
      cleanupTempDir(externalDir);
    }
  });

  it('passes undefined context and omits metadata when the submission has no files', async () => {
    prepareExecutionMock.mockResolvedValue({ kind: 'aborted' });
    const ui = renderHome();
    await flushEffects();
    ui.stdin.write('plain feature');
    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => expect(prepareExecutionMock).toHaveBeenCalledOnce());
    const input = prepareExecutionMock.mock.calls[0]?.[0];
    expect(input).toHaveProperty('plannerContext', undefined);
    expect(input).not.toHaveProperty('attachedInputs');
    ui.unmount();
  });

  it('starts on the config a hand edit saved while home was open', async () => {
    const crew = { planner: { kind: 'cli', tool: 'claude-code' } };
    writeConfigYaml(projectDir, crew);
    configStore.load(projectDir);
    writeConfigYaml(projectDir, { ...crew, workflow: { compaction_format: 'structured' } });
    prepareExecutionMock.mockResolvedValue({ kind: 'aborted' });
    const ui = renderHome();
    await flushEffects();
    ui.stdin.write('plain feature');
    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => expect(prepareExecutionMock).toHaveBeenCalledOnce());
    expect(prepareExecutionMock.mock.calls[0]?.[0].effectiveConfig?.workflow.compactionFormat).toBe(
      'structured',
    );
    ui.unmount();
  });

  it('keeps a home draft whose start was refused, and takes it with a run that starts', async () => {
    prepareExecutionMock.mockResolvedValueOnce({ kind: 'aborted' });
    const ui = renderHome();
    await flushEffects();
    ui.stdin.write('start this feature');
    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => expect(prepareExecutionMock).toHaveBeenCalledOnce());
    await flushEffects();
    ui.unmount();

    const kept = renderHome();
    await flushEffects();
    expect(kept.lastFrame()).toContain('start this feature');
    kept.stdin.write(ENTER);
    await vi.waitFor(() => expect(routerStore.get().screen).toBe('workflow'));
    kept.unmount();

    routerStore.navigate({ to: 'home' });
    const back = renderHome();
    await flushEffects();
    expect(back.lastFrame()).not.toContain('start this feature');
    back.unmount();
  });

  it('names all three seats on the wake card in the words the workflow header uses', async () => {
    configStore.__testReset({
      projectDir,
      config: makeConfig({
        planner: { kind: 'cli', tool: 'codex', model: 'gpt-6-astra', effort: 'xhigh' },
        implementer: { kind: 'cli', tool: 'antigravity', model: 'gemini-3.8-flash-high' },
        reviewer: { kind: 'cli', tool: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
      }),
    });
    terminalSizeStore.__testReset({ cols: 200, rows: 50, isSmall: false });
    detectionStore.beginRefresh({ contexts: DISCOVERY_CONTEXTS });

    const ui = renderHome();
    await flushEffects();
    expect(lineContaining(ui.lastFrame() ?? '', 'PLAN      ')).toContain(
      'OpenAI Codex CLI · GPT-6-Astra · xhigh',
    );
    expect(lineContaining(ui.lastFrame() ?? '', 'BUILD     ')).toContain(
      'Google Antigravity CLI · Gemini 3.8 Flash · high',
    );
    ui.unmount();
  });

  it('names the tool of each automatic seat on the wake card, as the seat rows do', async () => {
    configStore.__testReset({
      projectDir,
      config: makeConfig({
        planner: { kind: 'cli', tool: 'claude-code' },
        implementer: { kind: 'shell', command: './build.sh', model: 'auto' },
        reviewer: { kind: 'cli', tool: 'codex' },
      }),
    });
    terminalSizeStore.__testReset({ cols: 200, rows: 50, isSmall: false });
    detectionStore.beginRefresh({ contexts: DISCOVERY_CONTEXTS });

    const ui = renderHome();
    await flushEffects();
    expect(lineContaining(ui.lastFrame() ?? '', 'BUILD     ')).toContain('Custom Shell · auto');
    ui.unmount();
  });

  it('shows the running check as one box fitted to its sign, with no crew line and no cache note', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    detectionStore.beginRefresh({ contexts: DISCOVERY_CONTEXTS });

    const ui = renderHome();
    await flushEffects();
    const rows = stripAnsiStyles(ui.lastFrame() ?? '')
      .split('\n')
      .map((row) => row.trim());
    const title = rows.findIndex((row) => row.includes('Checking your tools…'));
    const sign = (rows[title] ?? '').replace(/^│ /u, '').replace(/ │$/u, '');
    const width = getTerminalCellWidth(sign) + 4;

    expect(rows[title]).toBe(`│ ${sign} │`);
    expect(sign).toMatch(/^\S Checking your tools…$/u);
    expect(rows[title - 1]).toBe(`╭${'─'.repeat(width - 2)}╮`);
    expect(rows[title + 1]).toBe(`╰${'─'.repeat(width - 2)}╯`);
    expect(rows.join('\n')).not.toContain('Tool detection is saved for next time');
    ui.unmount();
  });

  it('shows the cold initialization notice while first discovery runs, then hides it', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    detectionStore.beginRefresh({ contexts: DISCOVERY_CONTEXTS });

    const ui = renderHome();
    await flushEffects();
    const coldFrame = ui.lastFrame() ?? '';
    expect(coldFrame).toContain('Checking your tools…');
    const anchorRow = coldFrame.split('\n').findIndex((line) => line.includes('Recent sessions'));

    seedStaleDiscovery({
      providers: [],
      cliTools: [],
      fetchedAt: 100,
      validatedAt: 100,
      generation: 1,
      requestId: 1,
      contexts: DISCOVERY_CONTEXTS,
    });
    await flushEffects();
    const settledFrame = ui.lastFrame() ?? '';
    expect(settledFrame).not.toContain('Checking your tools…');
    expect(settledFrame).not.toContain('Tools ready');
    // The box floats in the slack between content and the bottom-anchored
    // composer: neither the recent-sessions block nor the input may move when
    // it disappears, and nothing may linger in its place.
    expect(settledFrame.split('\n').findIndex((line) => line.includes('Recent sessions'))).toBe(
      anchorRow,
    );
    expect(settledFrame.split('\n').findIndex((line) => line.includes('›'))).toBe(
      coldFrame.split('\n').findIndex((line) => line.includes('›')),
    );
    ui.unmount();
  });

  it('shows the refreshing notice during a warm background refresh', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    seedStaleDiscovery({
      providers: [],
      cliTools: [],
      fetchedAt: 100,
      validatedAt: 100,
      generation: 1,
      requestId: 1,
      contexts: DISCOVERY_CONTEXTS,
    });
    detectionStore.beginRefresh({ contexts: DISCOVERY_CONTEXTS });

    const ui = renderHome();
    await flushEffects();
    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain('Refreshing your tools…');
    expect(frame).not.toContain('Checking your tools…');
    ui.unmount();
  });

  it.each([
    ['failed', 'Tool check failed', '✗ '],
    ['not-run', 'Tools not checked', '⚠ '],
  ] as const)(
    'shows a %s first check as a notice directly above the composer at 120x40',
    async (outcome, title, lead) => {
      terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
      settleColdDiscovery(outcome);

      const ui = renderHome();
      await flushEffects();
      const text = `${title} · /refresh to retry`;
      const { notice, composerTop } = noticeOnComposer(ui.lastFrame() ?? '');
      expect(notice).toEqual(framedNotice([text], lead, getTerminalCellWidth(text) + 6));
      expect(composerTop).toBe(`╭${'─'.repeat(106)}╮`);
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame.split(title)).toHaveLength(2);
      expect(frame).not.toContain('Open /settings to retry.');
      expect(frame).not.toContain('detecting tools…');
      ui.unmount();
    },
  );

  it.each([
    ['failed', 'Tool check failed', '✗ ', 'error'],
    ['not-run', 'Tools not checked', '⚠ ', 'warning'],
  ] as const)(
    'shows a %s first check as the same notice, framed in its tone, at 60x18',
    async (outcome, title, lead, tone) => {
      const originalColorLevel = chalk.level;
      chalk.level = 3;
      terminalSizeStore.__testReset({ cols: 60, rows: 18, isSmall: false });
      settleColdDiscovery(outcome);

      const ui = renderHome();
      try {
        await flushEffects();
        const text = `${title} · /refresh to retry`;
        const { notice } = noticeOnComposer(ui.lastFrame() ?? '');
        expect(notice).toEqual(framedNotice([text], lead, getTerminalCellWidth(text) + 6));
        expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('detecting tools…');
        // Ink paints a whole border row in one run, so the tone opens at the corner.
        const toneOpen = paint(defaultTheme[tone], '╭').split('╭')[0] ?? '';
        expect(ui.lastFrame()).toContain(`${toneOpen}╭`);
      } finally {
        ui.unmount();
        chalk.level = originalColorLevel;
      }
    },
  );

  it('shows a feedback notice over the failed check while it lasts, then the check comes back', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    settleColdDiscovery('failed');

    const ui = renderHome();
    await flushEffects();
    feedbackStore.setError('Draft not saved');
    await flushEffects();
    expect(noticeOnComposer(ui.lastFrame() ?? '').notice).toEqual(
      framedNotice(['Draft not saved'], '✗ ', 21),
    );
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('Tool check failed');

    feedbackStore.setError(null);
    await flushEffects();
    const text = 'Tool check failed · /refresh to retry';
    expect(noticeOnComposer(ui.lastFrame() ?? '').notice).toEqual(
      framedNotice([text], '✗ ', getTerminalCellWidth(text) + 6),
    );
    ui.unmount();
  });

  it('offers no image drop on the row of a failed cold check', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 18, isSmall: false });
    settleColdDiscovery('failed');

    const ui = renderHome();
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('Tool check failed · /refresh to retry');
    expect(frame).not.toContain('drop an image');
    ui.unmount();
  });

  it('centers the main content on wide terminals while keeping the input visible', async () => {
    terminalSizeStore.__testReset({ cols: 160, rows: 42, isSmall: false });

    const ui = renderHome();
    await flushEffects();

    const frame = ui.lastFrame() ?? '';
    const plannerLine = frame.split('\n').find((line) => line.includes('Claude Code CLI')) ?? '';
    expect(plannerLine.indexOf('Claude Code CLI')).toBeGreaterThan(0);
    expect(frame).not.toContain('plan expensively · build cheaply');
    expect(frame).toContain(DEFAULT_HOME_HINT);
    ui.unmount();
  });

  it('keeps useful compact content on short terminals', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 20, isSmall: true });

    const ui = renderHome();
    await flushEffects();

    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain('|___/ .__/');
    expect(frame).toContain('seats: /crew');
    expect(frame).toContain('Describe your feature…');
    ui.unmount();
  });

  it('names the shell reviewer model on the compact crew line', async () => {
    configStore.__testReset({
      projectDir,
      config: makeConfig({
        planner: { kind: 'cli', tool: 'claude-code', model: 'opus' },
        implementer: { kind: 'shell', command: './build.sh', model: 'haiku' },
        reviewer: { kind: 'shell', command: './review.sh', model: 'sonnet' },
      }),
    });
    terminalSizeStore.__testReset({ cols: 60, rows: 18, isSmall: true });

    const ui = renderHome();
    try {
      await flushEffects();
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain(
        'PLAN Opus 5.5 · BUILD Haiku · REVIEW Sonnet',
      );
    } finally {
      ui.unmount();
    }
  });

  it('renders slash suggestions with the docked input', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 34, isSmall: false });

    const ui = renderHome();
    await flushEffects();
    ui.stdin.write('/');
    await flushEffects();

    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain('/help');
    expect(frame).toContain('tab fill');
    ui.unmount();
  });

  it('names ↑↓ in the slash list only while it holds more than one command', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 34, isSmall: false });

    const ui = renderHome();
    await flushEffects();
    ui.stdin.write('/');
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('↑↓ select · tab fill');

    ui.stdin.write('help');
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('▌ /help');
    expect(frame).toContain('tab fill · ⏎ run · esc close');
    expect(frame).not.toContain('↑↓');
    ui.unmount();
  });

  it('gives every seat its own bounded row above the composer', async () => {
    terminalSizeStore.__testReset({ cols: 100, rows: 30, isSmall: false });
    const longModel = 'provider-family-long';
    configStore.__testReset({
      projectDir,
      config: makeConfig({
        planner: { kind: 'cli', tool: 'codex', model: longModel },
        implementer: { model: longModel },
      }),
    });

    const ui = renderHome();
    await flushEffects();

    const frame = ui.lastFrame() ?? '';
    expect(lineContaining(frame, 'OpenAI Codex CLI')).not.toContain('Ollama');
    expect(lineContaining(frame, 'Ollama')).toContain('BUILD');
    expect(lineContaining(frame, 'REVIEW')).toContain(PLANNER_INHERITANCE.mark);
    expect(frame.split('\n').length).toBeLessThanOrEqual(30);
    expect(frame.split('\n').every((line) => getTerminalCellWidth(line) <= 100)).toBe(true);
    ui.unmount();
  });

  it('names every seat of the default crew whole on the rows an empty list leaves at 60x18', async () => {
    terminalSizeStore.__testReset({ cols: 60, rows: 18, isSmall: true });

    const ui = renderHome();
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('PLAN Claude Code CLI · BUILD Qwen2.5 Coder 7B');
    expect(lineContaining(frame, 'REVIEW').trim()).toBe('REVIEW = PLAN');
    ui.unmount();
  });

  it.each([
    [
      'a three-row notice',
      () =>
        feedbackStore.setError(
          'Draft not saved: permission denied · .splitbrief/sessions/run/draft.json · quit again leaves without it',
        ),
    ],
    ['a six-line draft', () => composerDraftStore.request(LONG_COMPOSER_DRAFT)],
  ])('keeps the model names of a project with no runs at 60x18 under %s', async (_dock, grow) => {
    terminalSizeStore.__testReset({ cols: 60, rows: 18, isSmall: true });
    await configStore.save(makeConfig());
    const ui = renderHome();
    try {
      await flushEffects();
      grow();
      await flushEffects();

      const lines = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
      expect(lines).toHaveLength(18);
      expect(lines.map((line) => line.trim())).toEqual(
        expect.arrayContaining(['PLAN Claude Code CLI · BUILD Qwen2.5 Coder 7B', 'REVIEW = PLAN']),
      );
    } finally {
      ui.unmount();
    }
  });

  it('caps recent sessions and reports a hidden count when capacity is tight', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 18, isSmall: true });

    for (let i = 0; i < 25; i++) {
      saveSummary(
        { projectDir: projectDir, sessionId: `session-${i}` },
        makeSession({
          id: `session-${i}`,
          feature: `feature ${i}`,
          startedAt: 1_700_000_000 + i,
        }),
      );
    }

    const ui = renderHome();
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('feature 24');
    expect(frame).toMatch(/\b\d+ more\b/);
    // Under the wordmark the focused list keeps rows to select, so the list can take focus.
    expect(frame).toContain('ctrl+r recent');
    ui.unmount();
  });

  it('omits the hidden-count row when a short terminal fits every session', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 18, isSmall: true });
    saveSummary(
      { projectDir: projectDir, sessionId: 'short-session' },
      makeSession({
        id: 'short-session',
        feature: 'short feature',
      }),
    );

    const ui = renderHome();
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('short feature');
    expect(frame).not.toMatch(/\b\d+ more\b/);
    ui.unmount();
  });

  it('opens slash suggestions as an overlay while keeping centered content visible', async () => {
    terminalSizeStore.__testReset({ cols: 160, rows: 42, isSmall: false });

    const ui = renderHome();
    await flushEffects();

    const before = ui.lastFrame() ?? '';
    const plannerLine = lineContaining(before, 'Claude Code CLI');
    const statusLine = lineContaining(before, 'seats: /crew');

    await flushEffects();
    ui.stdin.write('/');
    await flushEffects();

    const after = ui.lastFrame() ?? '';
    expect(after).toContain('tab fill');
    expect(lineContaining(after, 'Claude Code CLI')).toBe(plannerLine);
    expect(lineContaining(after, 'seats: /crew')).toBe(statusLine);
    ui.unmount();
  });

  it('renders the full ASCII wordmark on large terminals', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 30, isSmall: false });

    const ui = renderHome();
    await flushEffects();

    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain('|____/| .__/');
    const renderedLogoLines = getLogo('full')
      .split('\n')
      .filter((line) => frame.includes(line.trim()));
    expect(renderedLogoLines.length).toBeGreaterThanOrEqual(5);
    ui.unmount();
  });

  it('renders compact ASCII art on small terminals', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 15, isSmall: true });

    const ui = renderHome();
    await flushEffects();

    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain('|___/ .__/');
    const compactLines = new Set(
      getLogo('compact')
        .split('\n')
        .map((line) => line.trim()),
    );
    const fullOnlyLines = getLogo('full')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => !compactLines.has(line));
    expect(fullOnlyLines.filter((line) => frame.includes(line))).toEqual([]);
    ui.unmount();
  });

  it('uses all safe vertical space before cutting recent sessions on tall terminals', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 60, isSmall: false });

    for (let i = 0; i < 30; i++) {
      saveSummary(
        { projectDir: projectDir, sessionId: `session-${i}` },
        makeSession({
          id: `session-${i}`,
          feature: `tall feature ${i}`,
          startedAt: 1_700_000_000 + i,
        }),
      );
    }

    const ui = renderHome();
    await flushEffects();

    const frame = ui.lastFrame() ?? '';
    const visibleCount = Array.from({ length: 30 }, (_, i) => `tall feature ${i}`).filter((label) =>
      frame.includes(label),
    ).length;
    expect(visibleCount).toBe(30);
    expect(frame).not.toMatch(/\b\d+ more\b/);
    expect(frame).toContain(HOME_HINT);
    expect(frame).toContain('›');
    ui.unmount();
  });

  it('reads the run list again while it shows, and stops once it is gone', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      terminalSizeStore.__testReset({ cols: 120, rows: 30, isSmall: false });
      const first = { projectDir, sessionId: 'first-run' };
      saveSummary(first, makeSession({ id: 'first-run', feature: 'first feature' }));
      const refresh = vi.spyOn(sessionsStore, 'refresh');
      const ui = renderHome();
      await flushEffects();
      expect(lineContaining(ui.lastFrame() ?? '', 'first feature')).toContain('stopped');
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('second feature');

      // Another terminal finishes the first run and starts a second one while home shows.
      saveSummary(
        first,
        makeSession({ id: 'first-run', feature: 'first feature', status: 'complete' }),
      );
      saveSummary(
        { projectDir, sessionId: 'second-run' },
        makeSession({ id: 'second-run', feature: 'second feature', startedAt: 1_700_000_100 }),
      );
      vi.advanceTimersByTime(LOCKFILE_PING_INTERVAL_MS);
      await flushEffects();
      const frame = ui.lastFrame() ?? '';
      expect(stripAnsiStyles(frame)).toContain('second feature');
      expect(lineContaining(frame, 'first feature')).toContain('complete');

      ui.unmount();
      refresh.mockClear();
      vi.advanceTimersByTime(LOCKFILE_PING_INTERVAL_MS * 3);
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  describe('a hand edit of config.yaml while home shows', () => {
    const crewOn = (model: string) => ({
      planner: { kind: 'cli', tool: 'claude-code', model: 'claude-opus-4-1' },
      implementer: { kind: 'cli', tool: 'claude-code', model },
    });

    async function homeAfterTicks(edit: () => void, ticks = 1) {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      writeConfigYaml(projectDir, crewOn('claude-sonnet-4-5'));
      configStore.load(projectDir);
      const ui = renderHome();
      await flushEffects();
      const before = stripAnsiStyles(ui.lastFrame() ?? '');
      edit();
      for (let i = 0; i < ticks; i += 1) {
        vi.advanceTimersByTime(LOCKFILE_PING_INTERVAL_MS);
        await flushEffects();
      }
      return { ui, before, current: () => stripAnsiStyles(ui.lastFrame() ?? '') };
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([
      ['wide', 120, 40, 'BUILD     '],
      ['collapsed', 60, 18, 'BUILD'],
    ])(
      'shows a new BUILD model on the %s crew line within one refresh tick',
      async (_c, cols, rows, anchor) => {
        terminalSizeStore.__testReset({ cols, rows, isSmall: cols < 120 });
        const { ui, before, current } = await homeAfterTicks(() =>
          writeConfigYaml(projectDir, crewOn('claude-haiku-4-5')),
        );
        expect(lineContaining(before, anchor)).toContain('Sonnet 4.5');
        expect(lineContaining(current(), anchor)).toContain('Haiku 4.5');
        expect(current()).not.toContain('Sonnet 4.5');
        ui.unmount();
      },
    );

    it('leaves the store alone while the file stays as it was', async () => {
      terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
      const changes = vi.fn();
      const { ui } = await homeAfterTicks(() => {
        configStore.subscribe(changes);
      }, 3);
      expect(changes).not.toHaveBeenCalled();
      ui.unmount();
    });

    it('names an edit that does not load once, keeps the crew, keeps reading, and stays usable', async () => {
      terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
      const setError = vi.spyOn(feedbackStore, 'setError');
      const { ui, current } = await homeAfterTicks(
        () => writeConfigYaml(projectDir, { ...crewOn('claude-haiku-4-5'), version: 2 }),
        3,
      );
      const named = setError.mock.calls.filter(([message]) =>
        String(message).includes('Unsupported config version: 2'),
      );
      expect(named).toHaveLength(1);
      expect(String(named[0]?.[0])).toContain('SPLITBRIEF keeps the config it loaded before');
      expect(current()).toContain('Unsupported config version: 2');
      expect(lineContaining(current(), 'BUILD     ')).toContain('Sonnet 4.5');

      ui.stdin.write('still typing');
      await flushEffects();
      expect(current()).toContain('still typing');

      writeConfigYaml(projectDir, crewOn('claude-haiku-4-5'));
      vi.advanceTimersByTime(LOCKFILE_PING_INTERVAL_MS);
      await flushEffects();
      expect(lineContaining(current(), 'BUILD     ')).toContain('Haiku 4.5');
      ui.unmount();
    });

    it('keeps listing the runs while an edit does not load', async () => {
      terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
      saveSummary(
        { projectDir, sessionId: 'kept-run' },
        makeSession({ id: 'kept-run', feature: 'kept feature' }),
      );
      const { ui, current } = await homeAfterTicks(() => {
        writeConfigYaml(projectDir, { ...crewOn('claude-haiku-4-5'), version: 2 });
        saveSummary(
          { projectDir, sessionId: 'kept-run' },
          makeSession({ id: 'kept-run', feature: 'kept feature', status: 'complete' }),
        );
      }, 2);
      expect(lineContaining(current(), 'kept feature')).toContain('complete');
      ui.unmount();
    });

    it('shows the no-config state once the file is deleted', async () => {
      terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
      const { ui, before, current } = await homeAfterTicks(() =>
        unlinkSync(join(projectDir, '.splitbrief', 'config.yaml')),
      );
      expect(before).not.toContain('No config.');
      expect(current()).toContain('No config. Setup saves .splitbrief/config.yaml.');
      ui.unmount();
    });
  });

  it('renders logo and recent sessions within the terminal budget', async () => {
    const terminalRows = 30;
    terminalSizeStore.__testReset({ cols: 120, rows: terminalRows, isSmall: false });

    saveSummary(
      { projectDir: projectDir, sessionId: 'gap-session' },
      makeSession({
        id: 'gap-session',
        feature: 'gap test feature',
        startedAt: 1_700_000_000,
      }),
    );

    const ui = renderHome();
    await flushEffects();

    const frame = ui.lastFrame() ?? '';
    expect(frame.split('\n').length).toBeLessThanOrEqual(terminalRows);
    expect(frame).toContain('|____/| .__/');
    expect(frame).toContain('gap test feature');
    expect(frame).toContain(HOME_HINT);
    ui.unmount();
  });

  it('shows a fresh blocker above the editable Home draft even when cached tools were ready', async ({
    onTestFinished,
  }) => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    seedStaleDiscovery({
      providers: [],
      cliTools: [cliDetectionFor('ready', 'claude-code')],
      fetchedAt: 100,
      validatedAt: 100,
      generation: 1,
      requestId: 1,
      contexts: DISCOVERY_CONTEXTS,
    });
    prepareExecutionMock.mockResolvedValueOnce({
      kind: 'blocked',
      report: readinessReport([
        {
          id: 'runners.planner.fresh-evidence',
          severity: 'blocker',
          summary: 'The configured planner could not be verified.',
          fix: 'Review the configured runner and retry.',
        },
      ]),
    });

    const ui = renderHome();
    onTestFinished(ui.unmount);
    await flushEffects();
    ui.stdin.write('fresh denial');
    await vi.waitFor(() => expect(ui.lastFrame()).toContain('fresh denial'));
    await flushEffects();
    ui.stdin.write(ENTER);

    await vi.waitFor(() =>
      expect(ui.lastFrame()).toContain('The configured planner could not be verified.'),
    );
    const frame = stripAnsiStyles(ui.lastFrame());
    expect(frame).toContain('seats: /crew');
    expect(frame).toContain('⚠ The configured planner could not be verified.');
    expect(frame).toContain('Review the configured runner and retry.');
    expect(frame).not.toContain('runners.planner.fresh-evidence');
    expect(frame).toContain('› fresh denial');
    expect(frame.indexOf('Review the configured runner')).toBeLessThan(
      frame.indexOf('› fresh denial'),
    );
    expect(prepareExecutionMock).toHaveBeenCalledOnce();
    expect(prepareExecutionMock.mock.calls[0]?.[0]).toMatchObject({
      projectDir,
      feature: 'fresh denial',
      policy: { purpose: 'new-workflow', interaction: 'interactive' },
    });
    expect(routerStore.get()).toEqual({ screen: 'home' });
    expect(existsSync(join(projectDir, '.splitbrief', 'sessions'))).toBe(false);
    await flushEffects();
    ui.stdin.write(' revised');
    await vi.waitFor(() => expect(ui.lastFrame()).toContain('fresh denial revised'));
    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => expect(routerStore.get().screen).toBe('workflow'));
    expect(prepareExecutionMock.mock.calls[1]?.[0].feature).toBe('fresh denial revised');
  });

  it('start while background refresh is pending uses independent fresh preparation', async () => {
    seedStaleDiscovery({
      providers: [],
      cliTools: [cliDetectionFor('ready', 'claude-code')],
      fetchedAt: 100,
      validatedAt: 100,
      generation: 1,
      requestId: 1,
      contexts: DISCOVERY_CONTEXTS,
    });
    detectionStore.beginRefresh({ contexts: DISCOVERY_CONTEXTS });
    const pending = Promise.withResolvers<PreparationOutcome>();
    prepareExecutionMock.mockReturnValue(pending.promise);

    const ui = renderHome();
    await flushEffects();
    ui.stdin.write('independent preparation');
    await flushEffects();
    ui.stdin.write(ENTER);

    await vi.waitFor(() => expect(prepareExecutionMock).toHaveBeenCalledOnce());
    expect(detectionStore.get().refresh.readiness.refreshing).toBe(true);
    const input = prepareExecutionMock.mock.calls[0]?.[0];
    if (!input) throw new Error('Expected a preparation input.');
    const exactExecution = preparedExecution(input);
    pending.resolve({ kind: 'prepared', execution: exactExecution });

    await vi.waitFor(() => expect(routerStore.get().screen).toBe('workflow'));
    const route = routerStore.get();
    expect(route.screen).toBe('workflow');
    if (route.screen === 'workflow') {
      expect(route.execution).toEqual({ kind: 'local', prepared: exactExecution });
      if (route.execution.kind === 'local') {
        expect(route.execution.prepared).toBe(exactExecution);
      }
    }
    const exactSessionDir = join(
      exactExecution.session.ref.projectDir,
      '.splitbrief',
      'sessions',
      exactExecution.session.ref.sessionId,
    );
    expect(existsSync(join(exactSessionDir, '.prepare-owner.json'))).toBe(false);
    expect(existsSync(join(exactSessionDir, 'readiness.json'))).toBe(true);
    ui.unmount();
  });

  it('names Settings on a failed start and leaves letters in the Home draft', async ({
    onTestFinished,
  }) => {
    const checks: ReadinessCheck[] = [
      ...Array.from({ length: 5 }, (_, index) => ({
        id: `runners.warning-${index + 1}`,
        severity: 'warning' as const,
        summary: `Configured runner warning ${index + 1}.`,
      })),
      {
        id: 'runners.blocker',
        nextAction: 'fix-config',
        severity: 'blocker',
        summary: 'A configured runner must be fixed before starting.',
        fix: 'Open settings and review the runner.',
      },
    ];
    prepareExecutionMock.mockResolvedValue({
      kind: 'failed',
      report: readinessReport(checks),
      error: new Error('Fresh tool preparation could not finish.'),
    });

    const ui = renderHome();
    onTestFinished(ui.unmount);
    await flushEffects();
    ui.stdin.write('actionable failure');
    await vi.waitFor(() => expect(ui.lastFrame()).toContain('actionable failure'));
    await flushEffects();
    ui.stdin.write(ENTER);

    await vi.waitFor(() => {
      const frame = ui.lastFrame() ?? '';
      expect(frame).toContain('Fresh tool preparation could not finish.');
      expect(frame).not.toContain('Warnings');
      expect(frame).toContain('/settings');
      expect(frame).toContain('ctrl+d');
    });
    expect(routerStore.get()).toEqual({ screen: 'home' });
    expect(existsSync(join(projectDir, '.splitbrief', 'sessions'))).toBe(false);

    await flushEffects();
    ui.stdin.write('s');
    await vi.waitFor(() => expect(ui.lastFrame()).toContain('actionable failures'));
    expect(overlayStore.get().active).toBe('none');
    await flushEffects();
    ui.stdin.write(ESC);
    await vi.waitFor(() => {
      const frame = ui.lastFrame() ?? '';
      expect(frame).toContain(DEFAULT_HOME_HINT);
      expect(frame).not.toContain('Fresh tool preparation could not finish.');
      expect(frame).toContain('actionable failures');
    });
    expect(routerStore.get()).toEqual({ screen: 'home' });
  });

  it('states the check on the reserved row without moving the screen under it', async () => {
    const pending = Promise.withResolvers<PreparationOutcome>();
    prepareExecutionMock.mockReturnValue(pending.promise);

    const ui = renderHome();
    await flushEffects();
    const idleFrame = stripAnsiStyles(ui.lastFrame() ?? '');
    const idleRows = idleFrame.split('\n');
    const hintRow = idleRows.findIndex((row) => row.includes(DEFAULT_HOME_HINT));
    expect(hintRow).toBeGreaterThan(0);

    ui.stdin.write('background preparation');
    await flushEffects();
    ui.stdin.write(ENTER);

    await vi.waitFor(() => expect(prepareExecutionMock).toHaveBeenCalledOnce());
    await flushEffects();
    const submittedRows = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
    expect(submittedRows.join('\n')).toContain('background preparation');
    // The status borrows the hint's own row: same index, same row count, nothing else moves.
    expect(submittedRows[hintRow]).toContain(CHECKING_STATUS);
    expect(submittedRows[hintRow]).not.toContain('drop an image');
    expect(submittedRows.length).toBe(idleRows.length);
    // Only the status row and the line the draft sits on differ; every other row is byte-identical.
    expect(submittedRows.flatMap((row, index) => (row === idleRows[index] ? [] : [index]))).toEqual(
      [hintRow, idleRows.findIndex((row) => row.includes('Describe your feature…'))],
    );
    expect(submittedRows.join('\n')).not.toContain('Checking your tools…');

    await tick(500);
    expect(stripAnsiStyles(ui.lastFrame() ?? '').split('\n')[hintRow]).toContain(CHECKING_STATUS);

    ui.stdin.write(ESC);
    await vi.waitFor(() => {
      const rows = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
      expect(rows[hintRow]).toContain(DEFAULT_HOME_HINT);
    });
    const settledRows = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
    expect(settledRows.join('\n')).toContain('|____/| .__/');
    expect(settledRows.join('\n')).toContain('background preparation');
    expect(settledRows.length).toBe(idleRows.length);
    ui.unmount();
  });

  it('keeps the check status under a warning that shows while the check runs', async () => {
    const pending = Promise.withResolvers<PreparationOutcome>();
    prepareExecutionMock.mockReturnValue(pending.promise);
    detectionStore.beginRefresh({ contexts: DISCOVERY_CONTEXTS });
    const warning =
      '⚠ workflow.mode was retired and is ignored: every run plans in one session. Delete workflow.mode.';

    const ui = renderHome();
    await flushEffects();
    ui.stdin.write('background preparation');
    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => expect(prepareExecutionMock).toHaveBeenCalledOnce());
    feedbackStore.setError(warning);
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(acrossNoticeEdges(frame)).toContain(warning);
    expect(frame.split(CHECKING_STATUS)).toHaveLength(2);
    expect(frame).not.toContain('Checking your tools…');
    ui.stdin.write(ESC);
    await flushEffects();
    ui.unmount();
  });

  it('names the tool check that has run ten seconds on the reserved row', async () => {
    const pending = Promise.withResolvers<PreparationOutcome>();
    prepareExecutionMock.mockReturnValue(pending.promise);

    const ui = renderHome();
    await flushEffects();
    ui.stdin.write('background preparation');
    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => expect(prepareExecutionMock).toHaveBeenCalledOnce());

    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 12_000);
    const signIn = Promise.withResolvers<void>();
    const signInRun = trackProbe({ tool: 'opencode', check: 'sign-in' }, () => signIn.promise);
    clock.mockRestore();
    try {
      await flushEffects();

      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toContain('Checking tools · OpenCode CLI sign-in 12s · esc cancel');
      expect(frame.split('Checking tools')).toHaveLength(2);
    } finally {
      signIn.resolve();
      await signInRun;
    }

    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain(CHECKING_STATUS);
    ui.stdin.write(ESC);
    await flushEffects();
    ui.unmount();
  });

  it.each([60, 68])('identifies a slow Antigravity model check at %i columns', async (cols) => {
    terminalSizeStore.__testReset({ cols, rows: 24, isSmall: cols < 80 });
    const pending = Promise.withResolvers<PreparationOutcome>();
    prepareExecutionMock.mockReturnValue(pending.promise);

    const ui = renderHome();
    await flushEffects();
    ui.stdin.write('background preparation');
    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => expect(prepareExecutionMock).toHaveBeenCalledOnce());

    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 59_000);
    const models = Promise.withResolvers<void>();
    const modelsRun = trackProbe(
      { tool: 'antigravity', check: 'model list' },
      () => models.promise,
    );
    clock.mockRestore();
    try {
      await flushEffects();

      const row = stripAnsiStyles(ui.lastFrame() ?? '')
        .split('\n')
        .find((line) => line.includes('esc cancel'));
      expect(row).toMatch(/Antigravity(?: CLI)? model list \d+s · esc cancel/u);
      expect(row).not.toContain('…');
    } finally {
      models.resolve();
      await modelsRun;
    }

    ui.stdin.write(ESC);
    await flushEffects();
    ui.unmount();
  });

  it('esc during preparation leaves the submitted draft in the composer input', async () => {
    const pending = Promise.withResolvers<PreparationOutcome>();
    prepareExecutionMock.mockReturnValue(pending.promise);

    const ui = renderHome();
    await flushEffects();
    ui.stdin.write('restore this draft');
    await flushEffects();
    ui.stdin.write(ENTER);

    await vi.waitFor(() => expect(prepareExecutionMock).toHaveBeenCalledOnce());
    await vi.waitFor(() => {
      const frame = ui.lastFrame() ?? '';
      expect(frame).toContain('restore this draft');
      expect(frame).not.toContain('Checking your tools…');
    });

    ui.stdin.write(ESC);
    await vi.waitFor(() => {
      const frame = ui.lastFrame() ?? '';
      expect(frame).toContain('restore this draft');
      expect(frame).toContain(DEFAULT_HOME_HINT);
      expect(frame).not.toContain('Checking your tools…');
    });
    expect(routerStore.get()).toEqual({ screen: 'home' });
    ui.unmount();
  });

  it('a repeat Enter during preparation keeps the submitted draft in the composer', async () => {
    const pending = Promise.withResolvers<PreparationOutcome>();
    prepareExecutionMock.mockReturnValue(pending.promise);

    const ui = renderHome();
    await flushEffects();
    ui.stdin.write('keep this draft');
    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => {
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toContain('keep this draft');
      expect(frame).not.toContain('Checking your tools…');
    });

    await flushEffects();
    ui.stdin.write(ENTER);
    await flushEffects();
    await vi.waitFor(() => {
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toContain('keep this draft');
      expect(frame).not.toContain('Describe your feature…');
    });
    expect(prepareExecutionMock).toHaveBeenCalledOnce();

    await flushEffects();
    ui.stdin.write(ESC);
    await vi.waitFor(() => {
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toContain('keep this draft');
      expect(frame).toContain(DEFAULT_HOME_HINT);
    });
    expect(routerStore.get()).toEqual({ screen: 'home' });
    ui.unmount();
  });

  it('aborts on Escape and rolls back a late prepared completion without navigation', async () => {
    const pending = Promise.withResolvers<PreparationOutcome>();
    let signal: AbortSignal | undefined;
    prepareExecutionMock.mockImplementation((input) => {
      signal = input.signal;
      return pending.promise;
    });

    const ui = renderHome();
    await flushEffects();
    ui.stdin.write('cancel preparation');
    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => expect(prepareExecutionMock).toHaveBeenCalledOnce());
    await vi.waitFor(() => {
      const frame = ui.lastFrame() ?? '';
      expect(frame).toContain('cancel preparation');
      expect(frame).not.toContain('Checking your tools…');
    });

    ui.stdin.write(ESC);
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    expect(routerStore.get()).toEqual({ screen: 'home' });
    const input = prepareExecutionMock.mock.calls[0]?.[0];
    if (!input) throw new Error('Expected a preparation input.');
    const lateExecution = preparedExecution(input);
    const lateSessionDir = join(
      lateExecution.session.ref.projectDir,
      '.splitbrief',
      'sessions',
      lateExecution.session.ref.sessionId,
    );
    expect(existsSync(lateSessionDir)).toBe(true);
    pending.resolve({ kind: 'prepared', execution: lateExecution });

    await vi.waitFor(() => expect(existsSync(lateSessionDir)).toBe(false));
    expect(routerStore.get()).toEqual({ screen: 'home' });
    expect(existsSync(join(projectDir, '.splitbrief', 'active'))).toBe(false);
    ui.unmount();
  });

  it('leaves its check running when Escape lands under an open overlay', async () => {
    const pending = Promise.withResolvers<PreparationOutcome>();
    let signal: AbortSignal | undefined;
    prepareExecutionMock.mockImplementation((input) => {
      signal = input.signal;
      return pending.promise;
    });

    const ui = renderHome();
    await flushEffects();
    ui.stdin.write('escape under an overlay');
    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => expect(prepareExecutionMock).toHaveBeenCalledOnce());
    overlayStore.open('help');
    await flushEffects();

    ui.stdin.write(ESC);
    await flushEffects();
    expect(signal?.aborted).toBe(false);

    overlayStore.close();
    pending.resolve({ kind: 'aborted' });
    await flushEffects();
    ui.unmount();
  });

  it('leaves its check running when Escape lands on the approval prompt of that check', async () => {
    const pending = Promise.withResolvers<PreparationOutcome>();
    let signal: AbortSignal | undefined;
    prepareExecutionMock.mockImplementation(async (input) => {
      signal = input.signal;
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

    const ui = renderHome();
    await flushEffects();
    ui.stdin.write('escape on the approval');
    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() =>
      expect(ui.lastFrame() ?? '').toContain('Run the configured custom tool'),
    );

    ui.stdin.write(ESC);
    await flushEffects();
    expect(signal?.aborted).toBe(false);

    closeApprovalPrompt();
    pending.resolve({ kind: 'aborted' });
    await flushEffects();
    ui.unmount();
  });

  it('aborts an in-flight preparation on unmount', async () => {
    const pending = Promise.withResolvers<PreparationOutcome>();
    let signal: AbortSignal | undefined;
    prepareExecutionMock.mockImplementation((input) => {
      signal = input.signal;
      return pending.promise;
    });

    const ui = renderHome();
    await flushEffects();
    ui.stdin.write('unmount preparation');
    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => expect(prepareExecutionMock).toHaveBeenCalledOnce());

    ui.unmount();
    expect(signal?.aborted).toBe(true);
    const input = prepareExecutionMock.mock.calls[0]?.[0];
    if (!input) throw new Error('Expected a preparation input.');
    const lateExecution = preparedExecution(input);
    const lateSessionDir = join(
      lateExecution.session.ref.projectDir,
      '.splitbrief',
      'sessions',
      lateExecution.session.ref.sessionId,
    );
    expect(existsSync(lateSessionDir)).toBe(true);
    pending.resolve({ kind: 'prepared', execution: lateExecution });
    await vi.waitFor(() => expect(existsSync(lateSessionDir)).toBe(false));
    expect(routerStore.get()).toEqual({ screen: 'home' });
  });

  it('reports a stale cleanup failure without navigating or rejecting unobserved', async () => {
    const pending = Promise.withResolvers<PreparationOutcome>();
    let signal: AbortSignal | undefined;
    prepareExecutionMock.mockImplementation((input) => {
      signal = input.signal;
      return pending.promise;
    });

    const ui = renderHome();
    await flushEffects();
    ui.stdin.write('cleanup failure');
    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => expect(prepareExecutionMock).toHaveBeenCalledOnce());
    ui.stdin.write(ESC);
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));

    const input = prepareExecutionMock.mock.calls[0]?.[0];
    if (!input) throw new Error('Expected a preparation input.');
    const lateExecution = preparedExecution(input);
    const ownershipFile = join(
      lateExecution.session.ref.projectDir,
      '.splitbrief',
      'sessions',
      lateExecution.session.ref.sessionId,
      '.prepare-owner.json',
    );
    unlinkSync(ownershipFile);
    pending.resolve({ kind: 'prepared', execution: lateExecution });

    await vi.waitFor(() =>
      expect(feedbackStore.get().message).toContain('Could not clean up tool preparation'),
    );
    expect(ui.lastFrame() ?? '').toContain('Could not clean up tool preparation');
    expect(routerStore.get()).toEqual({ screen: 'home' });
    ui.unmount();
  });

  it('renders the existing tiered approval prompt during fresh preparation', async () => {
    const pending = Promise.withResolvers<PreparationOutcome>();
    prepareExecutionMock.mockImplementation(async (input) => {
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

    const ui = renderHome();
    await flushEffects();
    ui.stdin.write('custom tool approval');
    await flushEffects();
    ui.stdin.write(ENTER);

    await vi.waitFor(() => {
      const frame = ui.lastFrame() ?? '';
      expect(frame).toContain('Run the configured custom tool');
      expect(frame).not.toContain('Preparing your tools');
    });
    closeApprovalPrompt();
    pending.resolve({ kind: 'aborted' });
    await flushEffects();
    ui.unmount();
  });

  it('closes the approval prompt of its own start when home goes away', async () => {
    const pending = Promise.withResolvers<PreparationOutcome>();
    prepareExecutionMock.mockImplementation(async (input) => {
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

    const ui = renderHome();
    await flushEffects();
    ui.stdin.write('leave during approval');
    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() =>
      expect(ui.lastFrame() ?? '').toContain('Run the configured custom tool'),
    );

    ui.unmount();
    expect(approvalPromptStore.get().status).toBe('idle');
    pending.resolve({ kind: 'aborted' });
    await flushEffects();
  });

  it('leaves the approval prompt of a continuation open when home goes away', async () => {
    const state = { ...createInitialState('continue under home'), phase: 'implementing' as const };
    const record = makeRunRecord({
      ref: { projectDir, sessionId: 'continue-under-home' },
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

    const ui = renderHome();
    await flushEffects();
    const selection = continueRunInPlace({ record, state, deps });
    await vi.waitFor(() => expect(approvalPromptStore.get().status).toBe('pending'));
    expect(sessionSelectStore.get().preparation.kind).toBe('preparing');

    ui.unmount();
    expect(approvalPromptStore.get().status).toBe('pending');
    closeApprovalPrompt();
    pending.resolve({ kind: 'aborted' });
    await selection;
  });

  it('asks the runner trust question in the centred tool preparation card', async () => {
    forceUnicodeGlyphs();
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    const pending = Promise.withResolvers<PreparationOutcome>();
    prepareExecutionMock.mockImplementation(async (input) => {
      const onTieredApproval = input.policy.onTieredApproval;
      if (!onTieredApproval) throw new Error('Expected the interactive approval callback.');
      await onTieredApproval({
        tier: 'confirm',
        actionClass: 'runner_trust',
        actionDescription: `Filesystem: ${'Not an OS sandbox; the process can access files available to the current user. '.repeat(2).trim()}`,
        phase: 'planning',
      });
      return pending.promise;
    });

    const ui = renderHome();
    await flushEffects();
    ui.stdin.write('custom tool approval');
    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => expect(ui.lastFrame() ?? '').toContain('Deny'));

    const lines = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
    const card = overlayRect({ cols: 120, rows: 40, density: 'roomy' });
    const top = lines.find((line) => line.includes('╭')) ?? '';
    expect(getTerminalCellWidth(top.trim())).toBe(card.width);
    expect(lines.join('\n')).not.toContain('┏');
    expect(lines.find((line) => line.includes('Tool preparation'))?.trim()).toMatch(
      new RegExp(`^│ {2}Tool preparation${SOFT_SEP}Needs you +│$`),
    );
    // The disclosure wraps to the card, so no line of it runs past the card's text column.
    for (const line of lines.filter((row) => row.includes('│'))) {
      expect(getTerminalCellWidth(line.trim())).toBe(card.width);
    }
    closeApprovalPrompt();
    pending.resolve({ kind: 'aborted' });
    await flushEffects();
    ui.unmount();
  });

  describe('a click on the runner trust panel', () => {
    async function openTrustPanel() {
      terminalSizeStore.__testReset({ cols: 80, rows: 24, isSmall: true });
      const answer = Promise.withResolvers<TieredApprovalResponse>();
      prepareExecutionMock.mockImplementation(async (input) => {
        const onTieredApproval = input.policy.onTieredApproval;
        if (!onTieredApproval) throw new Error('Expected the interactive approval callback.');
        answer.resolve(
          await onTieredApproval({
            tier: 'confirm',
            actionClass: 'runner_trust',
            actionDescription:
              'Executable: "tools/review-bot"\nArguments: "--diff"\nContract: direct\nWorking directory: Project directory\nStaging: None\nEnvironment names: "REVIEW_BOT_TOKEN"\nEnvironment access: Declared environment references only\nFilesystem: Not an OS sandbox; the process can access files available to the current user\nNetwork: Network access is not restricted\nResult: Reviewed workspace diff; it writes directly into the project directory\n\nExact confirmation stores an owner-only reusable receipt.',
            phase: 'planning',
          }),
        );
        return { kind: 'aborted' };
      });
      const mouse = createMockFilteredStdin();
      const disposeMouse = wireAppMouse(mouse.filtered);
      const ui = renderHome();
      await flushEffects();
      ui.stdin.write('custom tool approval');
      await flushEffects();
      ui.stdin.write(ENTER);
      await vi.waitFor(() => expect(ui.lastFrame() ?? '').toContain('Deny'));
      await flushEffects();
      const lines = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
      const rowOf = (text: string) => lines.findIndex((line) => line.includes(text)) + 1;
      // The panel is a centred card, so a click lands on the column its option keys paint at.
      const column = (lines.find((line) => line.includes('x  Deny')) ?? '').indexOf('x  Deny') + 1;
      let settled: TieredApprovalResponse | undefined;
      void answer.promise.then((response) => {
        settled = response;
      });
      return {
        settled: () => settled,
        rowOf,
        /** The painted text between the card's borders on a 1-based row. */
        textOf: (row: number) => (lines[row - 1] ?? '').replace(/^\s*│|│\s*$/g, '').trim(),
        click: (row: number) => mouse.emit(pointerEvent('press', column, row)),
        close: () => {
          disposeMouse();
          ui.unmount();
        },
      };
    }

    it.each([
      ['y  Confirm', { decision: 'confirm', phrase: CONFIRM_PHRASE }],
      ['x  Deny', { decision: 'deny', reason: 'user_denied' }],
    ])('on the painted %s row takes that row', async (row, expected) => {
      const panel = await openTrustPanel();
      panel.click(panel.rowOf(row));
      await vi.waitFor(() => expect(panel.settled()).toMatchObject(expected), 1000);
      panel.close();
    });

    it.each([
      ['the blank row above the legend', -1, /^$/],
      ['the legend', 0, /^↑↓ select/],
    ])('on %s does nothing', async (_name, offset, painted) => {
      const panel = await openTrustPanel();
      const row = panel.rowOf('↑↓ select') + offset;
      expect(panel.textOf(row)).toMatch(painted);
      panel.click(row);
      await tick(20);
      expect(panel.settled()).toBeUndefined();
      panel.click(panel.rowOf('x  Deny'));
      await vi.waitFor(() => expect(panel.settled()).toMatchObject({ decision: 'deny' }), 1000);
      panel.close();
    });
  });
});

describe('HomeScreen recent-sessions focus (Ctrl+R navigation)', () => {
  function seedSessions(count: number): void {
    for (let i = 0; i < count; i++) {
      saveSummary(
        { projectDir, sessionId: `focus-session-${i}` },
        makeSession({
          id: `focus-session-${i}`,
          feature: `focus feature ${i}`,
          status: 'open',
          summary: null,
          startedAt: 1_700_000_000 + i,
        }),
      );
    }
  }

  beforeEach(() => {
    forceUnicodeGlyphs();
    resetAllStores();
    installClipboardExecFixture();
    resetClipboardExecFixture();
    projectDir = createTempDir('home-focus-test');
    configStore.__testReset({ config: makeConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 120, rows: 60, isSmall: false });
  });

  afterEach(() => {
    resetAllStores();
    restoreClipboardExecFixture();
    cleanupTempDir(projectDir);
    projectDir = '';
  });

  it('Ctrl+R focuses the recent-sessions list', async () => {
    seedSessions(3);
    const ui = renderHome();
    await flushEffects();

    expect(ui.lastFrame() ?? '').not.toContain(FOCUS_BAR);

    await flushEffects();
    ui.stdin.write(CTRL_R);
    await flushEffects();

    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain(FOCUS_BAR);
    expect(frame).toContain(RECENT_SESSIONS_HINT);
    ui.unmount();
  });

  it('names only the keys that act on the rows the filter leaves', async () => {
    seedSessions(3);
    const ui = renderHome();
    const legend = () =>
      (ui.lastFrame() ?? '')
        .split('\n')
        .find((line) => line.includes('esc back'))
        ?.trim();
    await flushEffects();
    ui.stdin.write(CTRL_R);
    await flushEffects();
    expect(legend()).toBe(RECENT_SESSIONS_HINT);

    ui.stdin.write('session-1');
    await flushEffects();
    expect(ui.lastFrame() ?? '').toContain('focus feature 1');
    expect(legend()).toBe('⏎ open · y copy · esc back');

    ui.stdin.write('zzzq');
    await flushEffects();
    expect(ui.lastFrame() ?? '').toContain('No matching sessions');
    expect(legend()).toBe('esc back');
    ui.unmount();
  });

  it('preserves the composer draft and selected session across viable resize changes', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    seedSessions(3);
    const target = {
      id: 'focus-session-1',
      feature: 'focus feature 1',
    };
    saveState(
      { projectDir, sessionId: target.id },
      {
        ...createInitialState(target.feature),
        phase: 'implementing',
      },
    );
    const ui = renderHome();
    await flushEffects();

    ui.stdin.write('preserved draft');
    await flushEffects();
    ui.stdin.write(CTRL_R);
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain(FOCUS_BAR);
    });
    await flushEffects();
    ui.stdin.write(ARROW_DOWN);
    await vi.waitFor(() => {
      expectLineContains(ui.lastFrame() ?? '', target.feature, FOCUS_BAR);
    });

    for (const viewport of [
      { cols: 80, rows: 24, isSmall: true },
      { cols: 120, rows: 40, isSmall: false },
    ]) {
      terminalSizeStore.__testReset(viewport);
      await flushEffects();

      const frame = ui.lastFrame() ?? '';
      expect(frame, `${viewport.cols}x${viewport.rows}`).toContain('preserved draft');
      expectLineContains(frame, target.feature, FOCUS_BAR);
      expect(frame.split('\n').length, `${viewport.cols}x${viewport.rows}`).toBeLessThanOrEqual(
        viewport.rows,
      );
    }

    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => {
      expect(routerStore.get().screen).toBe('workflow');
    });
    // Choosing a run opens it at rest on its own screen; continuing it is the next keystroke.
    const route = routerStore.get();
    expect(route.screen).toBe('workflow');
    if (route.screen === 'workflow') {
      expect(route.execution.kind).toBe('at-rest');
      expect(route.run.ref.sessionId).toBe(target.id);
      expect(route.run.feature).toBe(target.feature);
    }
    ui.unmount();
  });

  it('engages the bordered focused recent-sessions chrome at a viable small height', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 24, isSmall: true });
    seedSessions(30);
    const ui = renderHome();
    await flushEffects();

    ui.stdin.write(CTRL_R);
    await vi.waitFor(() => {
      const frame = ui.lastFrame() ?? '';
      expect(frame).toContain('Recent sessions');
      expect(frame).toContain('Type to filter…');
      expect(frame).toContain(RECENT_SESSIONS_HINT);
      expect(frame).toContain(FOCUS_BAR);
    });
    ui.unmount();
  });

  it('Ctrl+R is a no-op at 80x15 where the bordered filter cannot fit', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 15, isSmall: true });
    seedSessions(30);
    const ui = renderHome();
    await flushEffects();

    ui.stdin.write(CTRL_R);
    await flushEffects();

    const frame = ui.lastFrame() ?? '';
    expect(frame).not.toContain(FOCUS_BAR);
    expect(frame).not.toContain('Type to filter…');
    expect(frame).not.toContain('esc back');
    ui.unmount();
  });

  it('Ctrl+R does not shift the recent-session rows horizontally', async () => {
    seedSessions(3);
    const marker = 'focus feature 1';
    const ui = renderHome();
    await flushEffects();

    const before = columnIndexOf(ui.lastFrame() ?? '', marker);

    await flushEffects();
    ui.stdin.write(CTRL_R);
    await flushEffects();

    const after = columnIndexOf(ui.lastFrame() ?? '', marker);
    expect(after).toBe(before);
    ui.unmount();
  });

  it('Ctrl+R is a no-op when there are no sessions', async () => {
    const ui = renderHome();
    await flushEffects();

    ui.stdin.write(CTRL_R);
    await flushEffects();

    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain(DEFAULT_HOME_HINT);
    expect(frame).not.toContain(FOCUS_BAR);
    ui.unmount();
  });

  it('Down moves the cursor to the next visible session', async () => {
    seedSessions(3);
    const ui = renderHome();
    await flushEffects();

    ui.stdin.write(CTRL_R);
    await vi.waitFor(() => {
      expectLineContains(ui.lastFrame() ?? '', 'focus feature 2', FOCUS_BAR);
    });
    await flushEffects();

    ui.stdin.write(ARROW_DOWN);
    await vi.waitFor(() => {
      expectLineContains(ui.lastFrame() ?? '', 'focus feature 1', FOCUS_BAR);
    });
    ui.unmount();
  });

  it('Ctrl+R can filter beyond the unfocused preview budget', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 30, isSmall: false });
    for (let i = 0; i < 35; i++) {
      saveSummary(
        { projectDir, sessionId: `focus-session-${i}` },
        makeSession({
          id: `focus-session-${i}`,
          feature: i === 0 ? 'ancient hidden focus target' : `focus feature ${i}`,
          status: 'open',
          summary: null,
          startedAt: 1_700_000_000 + i,
        }),
      );
    }

    const ui = renderHome();
    await flushEffects();

    expect(ui.lastFrame() ?? '').not.toContain('ancient hidden focus target');

    await flushEffects();
    ui.stdin.write(CTRL_R);
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain(FOCUS_BAR);
    });
    await flushEffects();
    ui.stdin.write('ancient');
    await vi.waitFor(() => {
      const frame = ui.lastFrame() ?? '';
      expect(frame).toContain('ancient hidden focus target');
      expectLineContains(frame, 'ancient hidden focus target', FOCUS_BAR);
    });

    ui.unmount();
  });

  it('Esc returns focus to the composer', async () => {
    seedSessions(3);
    const ui = renderHome();
    await flushEffects();

    ui.stdin.write(CTRL_R);
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain(FOCUS_BAR);
    });
    await flushEffects();

    ui.stdin.write(ESC);
    await vi.waitFor(() => {
      const frame = ui.lastFrame() ?? '';
      expect(frame).not.toContain(FOCUS_BAR);
      expect(frame).toContain(HOME_HINT);
    });
    ui.unmount();
  });

  it('Up at the top returns focus to the composer without wrapping', async () => {
    seedSessions(3);
    const ui = renderHome();
    await flushEffects();

    ui.stdin.write(CTRL_R);
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain(FOCUS_BAR);
    });
    await flushEffects();

    ui.stdin.write(ARROW_UP);
    await vi.waitFor(() => {
      const frame = ui.lastFrame() ?? '';
      expect(frame).not.toContain(FOCUS_BAR);
      expect(frame).toContain(HOME_HINT);
    });
    ui.unmount();
  });

  it('Enter with a filter that matches nothing selects no session', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 24, isSmall: true });
    saveSummary(
      { projectDir, sessionId: 'invisible-complete' },
      makeSession({
        id: 'invisible-complete',
        feature: 'invisible feature',
        status: 'complete',
        summary: makeSummary({ feature: 'invisible feature' }),
        startedAt: 1_700_000_700,
      }),
    );

    const ui = renderHome();
    await flushEffects();

    ui.stdin.write(CTRL_R);
    await vi.waitFor(() => {
      const frame = ui.lastFrame() ?? '';
      expect(frame).toContain('Type to filter…');
      expect(frame).toContain('invisible feature');
    });
    await flushEffects();

    ui.stdin.write('zzznomatch');
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').not.toContain('invisible feature');
    });

    await flushEffects();
    ui.stdin.write(ENTER);
    await flushEffects();

    expect(routerStore.get().screen).toBe('home');
    ui.unmount();
  });

  it('y does not copy a session when the filtered list is empty', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 24, isSmall: true });
    saveSummary(
      { projectDir, sessionId: 'invisible-copy' },
      makeSession({
        id: 'invisible-copy',
        feature: 'invisible copy feature',
        status: 'complete',
        summary: makeSummary({ feature: 'invisible copy feature' }),
        startedAt: 1_700_000_800,
      }),
    );

    const ui = renderHome();
    await flushEffects();

    ui.stdin.write(CTRL_R);
    await vi.waitFor(() => {
      const frame = ui.lastFrame() ?? '';
      expect(frame).toContain('Type to filter…');
      expect(frame).toContain('invisible copy feature');
    });
    await flushEffects();

    ui.stdin.write('zzznomatch');
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').not.toContain('invisible copy feature');
    });

    await flushEffects();
    ui.stdin.write('y');
    await flushEffects();

    expect(readClipboardExecCalls()).toHaveLength(0);
    ui.unmount();
  });

  it('Enter opens an interrupted session on the workflow screen, at rest', async () => {
    saveSummary(
      { projectDir, sessionId: 'resume-me' },
      makeSession({
        id: 'resume-me',
        feature: 'resume feature',
        status: 'open',
        summary: null,
        startedAt: 1_700_000_500,
      }),
    );
    const savedState = {
      ...createInitialState('resume feature'),
      phase: 'implementing' as const,
    };
    saveState({ projectDir, sessionId: 'resume-me' }, savedState);

    const ui = renderHome();
    await flushEffects();

    ui.stdin.write(CTRL_R);
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain(FOCUS_BAR);
    });
    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => {
      expect(routerStore.get().screen).toBe('workflow');
    });

    const route = routerStore.get();
    expect(route.screen).toBe('workflow');
    if (route.screen === 'workflow') {
      expect(route.execution.kind).toBe('at-rest');
      expect(route.run.ref.sessionId).toBe('resume-me');
      expect(route.run.status.kind).toBe('open');
    }
    ui.unmount();
  });

  it('Enter opens a finished run on the workflow screen, at rest', async () => {
    const summary = makeSummary({ feature: 'completed feature' });
    saveSummary(
      { projectDir, sessionId: 'summary-me' },
      makeSession({
        id: 'summary-me',
        feature: 'completed feature',
        status: 'complete',
        summary,
        startedAt: 1_700_000_550,
      }),
    );

    const ui = renderHome();
    await flushEffects();

    ui.stdin.write(CTRL_R);
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain(FOCUS_BAR);
    });
    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => {
      expect(routerStore.get().screen).toBe('workflow');
    });

    const route = routerStore.get();
    if (route.screen === 'workflow') {
      expect(route.run.ref.sessionId).toBe('summary-me');
      expect(route.run.summary).toEqual(summary);
      expect(route.execution.kind).toBe('at-rest');
    }
    ui.unmount();
  });

  it('Enter on a stopped session opens it at rest rather than refusing to show it', async () => {
    saveSummary(
      { projectDir, sessionId: 'failed-one' },
      makeSession({
        id: 'failed-one',
        feature: 'broken feature',
        status: 'open',
        stop: 'stopped',
        summary: null,
        startedAt: 1_700_000_600,
      }),
    );

    const ui = renderHome();
    await flushEffects();

    ui.stdin.write(CTRL_R);
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain(FOCUS_BAR);
    });
    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => {
      expect(routerStore.get().screen).toBe('workflow');
    });

    const route = routerStore.get();
    if (route.screen === 'workflow') {
      expect(route.run.ref.sessionId).toBe('failed-one');
      expect(route.execution.kind).toBe('at-rest');
    }
    ui.unmount();
  });

  it('plain Up still recalls input history instead of focusing the list', async () => {
    seedSessions(3);
    inputHistoryStore.pushDocumentSubmission(createDraftDocument('recalled prompt'), {
      currentScreen: 'home',
    });

    const ui = renderHome();
    await flushEffects();

    ui.stdin.write(ARROW_UP);
    await flushEffects();

    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain('recalled prompt');
    expect(frame).not.toContain(FOCUS_BAR);
    ui.unmount();
  });

  it('keeps the wordmark, the crew block and one session row at 60x18 while a long draft and a four-row message show', async () => {
    terminalSizeStore.__testReset({ cols: 60, rows: 18, isSmall: true });
    await configStore.save(makeConfig());
    seedSessions(8);
    const ui = renderHome();
    await flushEffects();
    composerDraftStore.request(
      'Keep the receiving flow as it is, but make the scanner screen show the last three pallets with their weights and the time each one was scanned. Read docs/specs/receiving/scanner-screen/pallet-weights.md before you start, and do not change the label printer.',
    );
    feedbackStore.setInfo(
      [
        formatConfigSaveSuccess('BUILD · OpenCode CLI · Claude Haiku 4.5 · via anthropic', {
          ignoreRuleAdded: false,
        }),
        formatNeedsSignInSaveFeedback({ tool: 'opencode', provider: 'anthropic' }),
      ].join(SOFT_SEP),
    );
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('opencode auth login');
    expect(frame).toContain('label printer.');
    expect(frame.split('\n')[0]?.trim()).toBe('splitbrief');
    expect(frame).toContain('seats: /crew');
    expect(frame).toContain('focus feature 7');
    expect(frame).not.toMatch(/\d+ more/);
    ui.unmount();
  });

  const RETIRED_MODE =
    '⚠ workflow.mode was retired and is ignored: every run plans in one session. Delete workflow.mode.';
  const UNUSED_TEMPERATURE =
    'The planner temperature setting is not used: Codex CLI takes no temperature';
  const UNUSED_VARIANT =
    'The planner variant setting is not used: Codex CLI has no variant channel';
  const STARTUP_WARNINGS: Record<number, string> = {
    2: RETIRED_MODE,
    3: `${RETIRED_MODE} · ${UNUSED_TEMPERATURE}`,
    4: `${RETIRED_MODE} · ${UNUSED_TEMPERATURE} · ${UNUSED_VARIANT}`,
  };

  async function renderColdCheckUnder(message: string, sessions: number) {
    await configStore.save(makeConfig());
    seedSessions(sessions);
    detectionStore.beginRefresh({ contexts: DISCOVERY_CONTEXTS });
    const ui = renderHome();
    await flushEffects();
    feedbackStore.setError(message);
    await flushEffects();
    return ui;
  }

  function expectWholeFrame(frame: string, cols: number, rows: number): void {
    const lines = frame.split('\n');
    expect(lines).toHaveLength(rows);
    for (const line of lines) expect(getTerminalCellWidth(line)).toBeLessThanOrEqual(cols);
  }

  it.each([
    [2, 0],
    [3, 0],
    [4, 0],
    [2, 2],
    [3, 2],
    [4, 2],
  ])(
    'names the tool check at 80x24 under a %i-row warning with %i sessions',
    async (feedbackRows, sessions) => {
      terminalSizeStore.__testReset({ cols: 80, rows: 24, isSmall: true });
      const message = STARTUP_WARNINGS[feedbackRows] ?? '';
      const ui = await renderColdCheckUnder(message, sessions);

      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(acrossNoticeEdges(frame)).toContain(message);
      expect(frame.split('Checking your tools…')).toHaveLength(2);
      expectWholeFrame(frame, 80, 24);
      ui.unmount();
    },
  );

  it('names the tool check at 60x18 under a four-row save message', async () => {
    terminalSizeStore.__testReset({ cols: 60, rows: 18, isSmall: true });
    const message = [
      formatConfigSaveSuccess('BUILD · OpenCode CLI · Claude Haiku 4.5 · via anthropic', {
        ignoreRuleAdded: false,
      }),
      formatNeedsSignInSaveFeedback({ tool: 'opencode', provider: 'anthropic' }),
    ].join(SOFT_SEP);
    const ui = await renderColdCheckUnder(message, 3);

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(acrossNoticeEdges(frame)).toContain(message);
    expect(frame).toContain('Checking your tools…');
    expect(frame).toContain('seats: /crew');
    expectWholeFrame(frame, 60, 18);
    ui.unmount();
  });

  it('keeps the discovery status above the warning until it clears', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 24, isSmall: true });
    const ui = await renderColdCheckUnder(STARTUP_WARNINGS[2] ?? '', 2);
    const noticeRow = (frame: string) =>
      stripAnsiStyles(frame)
        .split('\n')
        .findIndex((line) => line.includes('Checking your tools…'));
    const underWarning = noticeRow(ui.lastFrame() ?? '');

    feedbackStore.setError(null);
    await flushEffects();

    expect(underWarning).toBeGreaterThanOrEqual(0);
    expect(noticeRow(ui.lastFrame() ?? '')).toBeGreaterThan(underWarning);
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Checking your tools… · drop an image');
    ui.unmount();
  });

  it('keeps the more row at 80x24 under a long draft when the project has no config', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 24, isSmall: true });
    configStore.load(projectDir);
    seedSessions(12);
    const ui = renderHome();
    await flushEffects();
    composerDraftStore.request(
      'Keep the receiving flow as it is, but make the scanner screen show the last three pallets with their weights and the time each one was scanned. Read docs/specs/receiving/scanner-screen/pallet-weights.md before you start, and do not change the label printer.',
    );
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('No config.');
    expect(frame).toContain('label printer.');
    const shownRows = frame.split('\n').filter((line) => /focus feature \d+/.test(line)).length;
    const hidden = Number(/(\d+) more/.exec(frame)?.[1] ?? 0);
    expect(shownRows).toBeGreaterThan(0);
    expect(shownRows + hidden).toBe(12);
    ui.unmount();
  });

  it('drops focus and keeps the composer usable when the terminal shrinks below the list', async () => {
    seedSessions(3);
    const ui = renderHome();
    await flushEffects();

    ui.stdin.write(CTRL_R);
    await flushEffects();
    expect(ui.lastFrame() ?? '').toContain(FOCUS_BAR);

    terminalSizeStore.__testReset({ cols: 80, rows: 12, isSmall: true });
    await flushEffects();
    expect(ui.lastFrame() ?? '').not.toContain(FOCUS_BAR);

    await flushEffects();
    ui.stdin.write('hi');
    await flushEffects();
    expect(ui.lastFrame() ?? '').toContain('hi');
    ui.unmount();
  });
});
