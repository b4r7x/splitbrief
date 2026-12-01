import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { ReactNode } from 'react';
import { REVIEW_FILE, sessionDir } from '../../core/paths.js';
import { writeSpecFile } from '../../core/sessions/spec-files.js';
import { writeLockfile } from '../../core/sessions/lock/file.js';
import { buildReviewFailedRecoveryIssue } from '../../engine/orchestrator/recovery/builders/review-failed.js';
import { buildApplyConflictRecoveryIssue } from '../../engine/orchestrator/recovery/builders/apply.js';
import { makeSummary } from '#testing/helpers/factories/summary.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { taskId } from '../../core/schemas/task.js';
import { createDraftDocument } from '../../core/composer/document.js';
import { loadState } from '../../core/state/persistence.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { questionsText } from '../../core/state/planning-conversation.js';
import { addEvent } from '../../stores/workflow/actions/event.js';
import { loadEvents } from '../../stores/workflow/actions/load.js';
import {
  flushSessionDrafts,
  reportDraftNotSaved,
  saveSessionDraft,
} from '../../stores/ui/session-drafts.js';
import { departureStore } from '../../stores/workflow/departure.js';
import { eventsStore } from '../../stores/workflow/events/state.js';
import { diffEventKey } from '../../core/sections/events.js';
import {
  readWorkflowConversationFrame,
  readWorkflowFrame,
} from '../../features/workflow/layout/frame.js';
import { makeDiffReadCounter } from '#testing/helpers/events/implementer.js';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  DEFAULT_RENDER_VIEWPORT,
  flushEffects,
  renderFeature,
  tick,
} from '#testing/helpers/ink.js';
import { waitPastGrace } from '#testing/helpers/typeahead-grace.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import type { ApprovalReviewResult } from '../../core/approval/types.js';
import type { Summary } from '../../core/schemas/summary.js';
import type { ClarificationQuestion } from '../../core/schemas/question.js';
import type { RecoveryAction } from '../../core/schemas/enums.js';
import type { SeatWait } from '../../core/schemas/workflow/seat.js';
import type { EngineEvent } from '../../engine/events/types.js';
import type { RunWorkflowOptions } from '../../engine/orchestrator/run/init/options.js';
import {
  parsePreparedConfig,
  type PreparedExecution,
} from '../../engine/runners/prepare-execution/prepared.js';
import { railConnectorString } from '../../features/workflow/layout/chrome-rows.js';
import { WorkflowScreen } from './workflow.js';
import type { WorkflowScreenDeps } from '../../features/workflow/hooks/workflow-screen/use-model.js';
import { questionPromptStore } from '../../stores/prompts/question.js';
import { openApprovalPrompt } from '../../stores/prompts/approval.js';
import { CommandPaletteOverlay } from '../overlays/palette.js';
import { useRuntimeCommands } from '../command-context.js';
import {
  activeApply,
  trackActiveApply,
} from '../../engine/orchestrator/session-lifecycle/shutdown.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../lib/terminal/typeahead-grace.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeCtx, runCommandInTest } from '#testing/helpers/runtime-commands.js';
import { workflowCommands } from '../../core/runtime/commands/defs/workflow.js';
import { hydrateResume } from '../../features/workflow/resume/hydration.js';
import { requestStopNow } from '../../features/workflow/run-requests/stop-resume.js';
import { listRowLead } from '../../components/list-row/lead.js';
import { glyph } from '../../lib/glyphs.js';
import { arrowSep } from '../../core/separators.js';
import { saveFinalSession } from '../../engine/orchestrator/session-lifecycle/finalize.js';
import {
  REVIEW_COMMENT_HINTS,
  REVIEW_DOCUMENT_HINTS,
  REVIEW_TYPED_ROW_HINTS,
} from '../../features/workflow/prompt-rows/review-document.js';
import { testCliSeats } from '#testing/helpers/runner-gate.js';
import { NO_CORRECTION_MESSAGE } from '../../features/workflow/recovery/actions.js';

// The composer lists the project files with a git child. Each test deletes its project folder at
// the end, and a git child that reads its working folder after that scans the whole temp folder.
vi.mock('../../lib/git/files.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/git/files.js')>()),
  listTrackedAndUntrackedFiles: async () => null,
}));

const runWorkflow = vi.fn<(opts: RunWorkflowOptions) => Promise<Summary>>();
const workflowDeps = { runWorkflow };

const { configStore } = await import('../../stores/project/config.js');
const { terminalSizeStore } = await import('../../stores/ui/terminal-size.js');
const { controlsStore } = await import('../../stores/ui/controls.js');
const { routerStore } = await import('../../stores/navigation/router.js');
const { overlayStore } = await import('../../stores/ui/overlay.js');
const { inputHistoryStore } = await import('../../stores/ui/input-history.js');
const { feedbackStore } = await import('../../stores/ui/feedback.js');
const { composerLiveStore } = await import('../../stores/ui/composer-live.js');
const { composerDraftStore } = await import('../../stores/ui/composer-draft.js');
const { stopStore } = await import('../../stores/workflow/stop.js');
const { COMMANDS_ONLY_NOTICE } = await import('../../components/composer/key-gate.js');
const { runViewStore } = await import('../../stores/workflow/run-view.js');
const { completionStore } = await import('../../stores/ui/completion.js');
const { useAppKeys } = await import('../keys.js');

const FIXED_TS = 1_783_958_400_000;
const SHIFT_ENTER = '\x1b[13;2u';
const CTRL_ENTER = '\x1b[13;5u';

function pendingWorkflow(): Promise<never> {
  return new Promise<never>(() => {});
}

function publishEvent(opts: RunWorkflowOptions, event: EngineEvent): void {
  const sink = opts.tuiSink;
  if (sink === undefined) throw new Error('Workflow screen did not provide its TUI event sink');
  sink(event);
}

function preparedExecution(projectDir: string, feature: string): PreparedExecution {
  const sessionId = 'workflow-screen-session';
  const active = {
    version: 1 as const,
    sessionId,
    generation: '44444444-4444-4444-8444-444444444444',
  };
  return {
    purpose: 'new-workflow',
    config: parsePreparedConfig(makeConfig()),
    sourceConfig: parsePreparedConfig(makeConfig()),
    preparationId: 'workflow-screen-preparation',
    report: {
      generatedAt: '2026-08-04T00:00:00.000Z',
      projectDir,
      status: 'ready',
      counts: { ok: 1, info: 0, warning: 0, blocker: 0 },
      nextAction: { kind: 'continue', label: 'Continue', reason: 'Ready' },
      sections: [],
      metadata: {},
    },
    gates: [],
    cliSeats: testCliSeats([]),
    session: {
      kind: 'new',
      ref: { projectDir, sessionId },
      ownership: active,
      active,
    },
    runtime: {
      feature,
      allowRepoRunners: false,
      allowHooks: false,
    },
  };
}

/** The record of a run that planned on Opus and moved its build from Haiku to auto. */
function builtOnOtherCrew(): Summary {
  const brief = {
    method: 'local',
    implementerTokens: 1,
    escalationTokens: 0,
    retryCount: 0,
  } as const;
  return makeSummary({
    feature: 'ready run',
    plannerTool: 'claude-code',
    plannerModel: 'opus',
    implementerTool: 'antigravity',
    implementerModel: 'auto',
    taskBreakdown: [
      { ...brief, taskId: taskId('T001'), taskTitle: 'First', tool: 'claude-code', model: 'haiku' },
      { ...brief, taskId: taskId('T002'), taskTitle: 'Second', tool: 'antigravity', model: 'auto' },
    ],
  });
}

/** The crew saved after that run built: BUILD on Sonnet. */
function sonnetBuildConfig() {
  return makeConfig({ implementer: { kind: 'cli', tool: 'claude-code', model: 'sonnet' } });
}

function AppKeysWith({ children }: { children: ReactNode }) {
  useAppKeys({ exit: () => undefined });
  return <>{children}</>;
}

/** The Ctrl+P palette over the screen, fed by the real command registry, as the app root mounts it. */
function WithPalette({ children }: { children: ReactNode }) {
  const phase = runViewStore.use((state) => state.phase);
  const { commands, handleRuntimeCommand } = useRuntimeCommands({ exit: () => {}, phase });
  const active = overlayStore.use((state) => state.active);
  return (
    <>
      {children}
      {active === 'command-palette' && (
        <CommandPaletteOverlay
          commands={commands}
          onRuntimeCommand={(raw) => handleRuntimeCommand(raw, 'workflow', 'row')}
        />
      )}
    </>
  );
}

/** Opens the palette, finds the command by its name and picks it, then types the argument. */
async function pickInPalette(
  ui: ReturnType<typeof renderFeature>,
  name: string,
  argument: string,
): Promise<void> {
  overlayStore.open('command-palette');
  await flushEffects();
  for (const key of name) {
    ui.stdin.write(key);
    await flushEffects();
  }
  ui.stdin.write('\r');
  await flushEffects();
  for (const key of argument) {
    ui.stdin.write(key);
    await flushEffects();
  }
}

function navigatePreparedWorkflow(projectDir: string, feature: string): void {
  const prepared = preparedExecution(projectDir, feature);
  routerStore.navigate({
    to: 'workflow',
    run: makeRunRecord({ ref: prepared.session.ref }),
    execution: { kind: 'local', prepared },
  });
}

describe('WorkflowScreen chrome calibration', () => {
  let projectDir = '';

  beforeEach(() => {
    resetAllStores();
    projectDir = createTempDir('workflow-chrome-calibration');
    runWorkflow.mockReset();
    runWorkflow.mockReturnValue(new Promise<never>(() => {}));
  });

  afterEach(() => {
    vi.useRealTimers();
    resetAllStores();
    if (projectDir) cleanupTempDir(projectDir);
  });

  it('paints the body on the row the committed frame uses for pointer top', async () => {
    const cols = 120;
    const rows = 40;
    configStore.__testReset({ config: makeConfig(), projectDir });
    terminalSizeStore.__testReset({ cols, rows, isSmall: false });
    navigatePreparedWorkflow(projectDir, 'chrome calibration');

    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
    );
    await tick();

    const lines = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
    const paintedBodyRow = lines.findIndex((line) => line.includes('no events yet'));
    expect(paintedBodyRow).toBeGreaterThanOrEqual(0);

    expect(readWorkflowFrame()?.contentRect.top).toBe(paintedBodyRow + 1);

    ui.unmount();
  });

  it('shows the one-stage rail and every seat by its tool at 60 columns', async () => {
    configStore.__testReset({ config: makeConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 60, rows: 18, isSmall: true });
    routerStore.init({
      screen: 'workflow',
      execution: { kind: 'at-rest' },
      run: makeRunRecord({
        status: {
          kind: 'open',
          stop: { kind: 'waiting-for-you', on: { kind: 'halt', issue: makeRecoveryIssue() } },
          resumeAt: { kind: 'brief', taskId: taskId('T001'), attempt: 1 },
        },
        hydration: { kind: 'loaded', state: makeWorkflowState({ phase: 'implementing' }) },
      }),
    });

    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
      { cols: 60, rows: 18 },
    );
    await flushEffects();
    const first = stripAnsiStyles(ui.lastFrame() ?? '').split('\n')[0] ?? '';
    expect(first).toContain(`${glyph('statusFailed')} Build`);
    expect(first).not.toContain('Review');
    expect(first).toContain('PLAN claude · BUILD ollama · REVIEW = PLAN');
    ui.unmount();
  });

  it('shows the one-stage rail and every seat by its tool on a halted run at 60 columns', async () => {
    configStore.__testReset({ config: makeConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 60, rows: 18, isSmall: true });
    const issue = makeRecoveryIssue({ phase: 'implementing' });
    const halted = makeWorkflowState({
      phase: 'implementing',
      tasks: [makeTask({ id: 'T001', title: 'Halted brief', status: 'in_progress' })],
      pendingRecovery: issue,
    });
    const record = makeRunRecord({
      ref: { projectDir, sessionId: 'halted-crew-strip' },
      status: {
        kind: 'open',
        stop: { kind: 'waiting-for-you', on: { kind: 'halt', issue } },
        resumeAt: { kind: 'brief', taskId: taskId('T001'), attempt: 1 },
      },
      hydration: { kind: 'loaded', state: halted },
    });
    saveState(record.ref, halted);
    const base = preparedExecution(projectDir, 'halted crew strip');
    routerStore.init({
      screen: 'workflow',
      run: record,
      execution: {
        kind: 'local',
        prepared: {
          ...base,
          purpose: 'resume' as const,
          session: { ...base.session, ref: record.ref },
          runtime: { ...base.runtime, resumeState: halted },
        },
      },
    });

    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
      { cols: 60, rows: 18 },
    );
    try {
      await vi.waitFor(() => {
        expect(runViewStore.get().halt).not.toBeNull();
      });
      await flushEffects();
      const first = stripAnsiStyles(ui.lastFrame() ?? '').split('\n')[0] ?? '';
      expect(first).toContain(`${glyph('statusFailed')} Build`);
      expect(first).not.toContain('Review');
      expect(first).toContain('PLAN claude · BUILD ollama · REVIEW = PLAN');
    } finally {
      ui.unmount();
    }
  });

  it('keeps a keyboard review action through resize and resets it for the next review owner', async () => {
    const firstReviewPath = join(projectDir, 'first-review.md');
    const secondReviewPath = join(projectDir, 'second-review.md');
    writeFileSync(firstReviewPath, '# First review\n\nFirst approval.', 'utf8');
    writeFileSync(secondReviewPath, '# Second review\n\nSecond approval.', 'utf8');
    const outcomes: ApprovalReviewResult[] = [];

    configStore.__testReset({ config: makeConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    navigatePreparedWorkflow(projectDir, 'review action lifecycle');
    runWorkflow.mockImplementation(async (opts) => {
      publishEvent(opts, {
        type: 'workflow_started',
        ts: FIXED_TS,
        phase: 'reviewing-plan',
        feature: 'review action lifecycle',
      });
      outcomes.push(await opts.callbacks.onApprovalNeeded('plan', firstReviewPath, []));
      publishEvent(opts, {
        type: 'planner_text',
        ts: FIXED_TS + 1,
        phase: 'reviewing-plan',
        role: 'planner',
        content: 'plain',
        text: 'Second review opened',
      });
      outcomes.push(await opts.callbacks.onApprovalNeeded('plan', secondReviewPath, []));
      return pendingWorkflow();
    });

    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('First review');
    });

    // The document gate lists approve · comment · edit · end run, so the third step down is the
    // end-run row this test drives.
    await flushEffects();
    ui.stdin.write('\x1b[B');
    await flushEffects();
    ui.stdin.write('\x1b[B');
    await flushEffects();
    ui.stdin.write('\x1b[B');
    await tick();
    terminalSizeStore.__testReset({ cols: 60, rows: 18 });
    await flushEffects();
    ui.stdin.write('\r');

    await vi.waitFor(() => {
      expect(outcomes).toEqual([{ approved: false, action: 'end-run' }]);
    });
    // The second gate's document is read from disk after its prompt opens, so the frame that
    // carries it lands a paint later than the answer that opened it.
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Second review');
    });

    // The next gate starts on its own first row again — the cursor never carries over.
    await flushEffects();
    ui.stdin.write('\x1b[B');
    await flushEffects();
    ui.stdin.write('\x1b[A');
    await flushEffects();
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(outcomes).toEqual([{ approved: false, action: 'end-run' }, { approved: true }]);
    });
    ui.unmount();
  });

  it('wraps the document cursor from the first row up to the end-run row', async () => {
    const reviewPath = join(projectDir, 'wrapped-review.md');
    writeFileSync(reviewPath, '# Wrapped review\n\nReview body.', 'utf8');
    let outcome: ApprovalReviewResult | undefined;
    configStore.__testReset({ config: makeConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    navigatePreparedWorkflow(projectDir, 'wrapped review');
    runWorkflow.mockImplementation(async (opts) => {
      publishEvent(opts, {
        type: 'workflow_started',
        ts: FIXED_TS,
        phase: 'reviewing-plan',
        feature: 'wrapped review',
      });
      outcome = await opts.callbacks.onApprovalNeeded('plan', reviewPath, []);
      return pendingWorkflow();
    });

    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Wrapped review');
    });

    await flushEffects();
    ui.stdin.write('\x1b[A');
    await flushEffects();
    ui.stdin.write('\r');

    await vi.waitFor(() => {
      expect(outcome).toEqual({ approved: false, action: 'end-run' });
    });
    ui.unmount();
  });

  it.each([
    {
      name: 'opens Request changes when ↓⏎ arrive in one read',
      before: '',
      chunk: '\x1b[B\r',
      settled: false,
    },
    {
      name: 'approves when ↑⏎ arrive in one read from Request changes',
      before: '\x1b[B',
      chunk: '\x1b[A\r',
      settled: true,
    },
  ])('$name', async ({ before, chunk, settled }) => {
    vi.useFakeTimers({ toFake: ['Date'], now: FIXED_TS });
    const reviewPath = join(projectDir, 'plan.md');
    writeFileSync(reviewPath, 'Greet people by name.', 'utf8');
    const outcomes: ApprovalReviewResult[] = [];
    configStore.__testReset({ config: makeConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    navigatePreparedWorkflow(projectDir, 'plan card burst');
    runWorkflow.mockImplementation(async (opts) => {
      publishEvent(opts, {
        type: 'workflow_started',
        ts: FIXED_TS,
        phase: 'reviewing-plan',
        feature: 'plan card burst',
      });
      outcomes.push(await opts.callbacks.onApprovalNeeded('plan', reviewPath, []));
      return pendingWorkflow();
    });

    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
      DEFAULT_RENDER_VIEWPORT,
      { inputTurns: false },
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Greet people by name.');
    });
    vi.advanceTimersByTime(PROMPT_TYPEAHEAD_GRACE_MS + 30);
    await flushEffects();
    if (before !== '') {
      ui.stdin.write(before);
      await flushEffects();
    }
    ui.stdin.write(chunk);

    if (settled) {
      await vi.waitFor(() => {
        expect(outcomes).toEqual([{ approved: true }]);
      });
    } else {
      await flushEffects();
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toContain(`${listRowLead('active')}Request changes`);
      expect(frame).toContain(REVIEW_COMMENT_HINTS);
      await tick();
      expect(outcomes).toEqual([]);
    }
    ui.unmount();
  });

  // On a terminal that gave no word on bracketed paste, a pasted word and its line break come as
  // the same bytes as the word typed with its Enter in one read.
  it.each([
    { typed: 'ok', answer: { approved: true } },
    { typed: 'q', answer: { approved: false, action: 'end-run' } },
  ])(
    'keeps the plan card waiting on $typed and ⏎ of one read through the input bridge on a terminal that gave no word, and answers on the next ⏎',
    async ({ typed, answer }) => {
      vi.useFakeTimers({ toFake: ['Date'], now: FIXED_TS });
      const reviewPath = join(projectDir, 'plan.md');
      writeFileSync(reviewPath, 'Greet people by name.', 'utf8');
      const outcomes: ApprovalReviewResult[] = [];
      configStore.__testReset({ config: makeConfig(), projectDir });
      terminalSizeStore.__testReset({ cols: 120, rows: 40 });
      navigatePreparedWorkflow(projectDir, 'plan card paste');
      runWorkflow.mockImplementation(async (opts) => {
        publishEvent(opts, {
          type: 'workflow_started',
          ts: FIXED_TS,
          phase: 'reviewing-plan',
          feature: 'plan card paste',
        });
        outcomes.push(await opts.callbacks.onApprovalNeeded('plan', reviewPath, []));
        return pendingWorkflow();
      });

      const ui = renderFeature(
        <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
        { cols: 120, rows: 40 },
        { terminalAnswers: false },
      );
      onTestFinished(() => ui.unmount());
      await vi.waitFor(() => {
        expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Greet people by name.');
      });
      vi.advanceTimersByTime(PROMPT_TYPEAHEAD_GRACE_MS + 30);
      await flushEffects();
      ui.stdin.write(`${typed}\r`);
      await flushEffects();
      await tick();
      expect(outcomes).toEqual([]);
      expect(composerLiveStore.get().text).toBe(`${typed}\n`);

      ui.stdin.write('\r');
      await vi.waitFor(() => {
        expect(outcomes).toEqual([answer]);
      });
    },
  );

  it('keeps Request changes marked while its composer draft owns the keys', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: FIXED_TS });
    const reviewPath = join(projectDir, 'plan.md');
    writeFileSync(reviewPath, 'Greet people by name.', 'utf8');
    let outcome: ApprovalReviewResult | undefined;
    configStore.__testReset({ config: makeConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    navigatePreparedWorkflow(projectDir, 'plan change request');
    runWorkflow.mockImplementation(async (opts) => {
      publishEvent(opts, {
        type: 'workflow_started',
        ts: FIXED_TS,
        phase: 'reviewing-plan',
        feature: 'plan change request',
      });
      outcome = await opts.callbacks.onApprovalNeeded('plan', reviewPath, []);
      return pendingWorkflow();
    });

    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Greet people by name.');
    });
    vi.advanceTimersByTime(PROMPT_TYPEAHEAD_GRACE_MS + 30);
    await flushEffects();
    ui.stdin.write('\x1b[B');
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    ui.stdin.write('Split the CLI change into a separate task.');
    await flushEffects();
    ui.stdin.write('\x1b[B');
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain(`${listRowLead('active')}Request changes`);
    expect(frame).not.toContain(`${listRowLead('active')}Edit plan.json`);
    expect(frame).toContain('Split the CLI change into a separate task.');
    expect(frame).not.toContain('comment Split');
    expect(frame).toContain(REVIEW_COMMENT_HINTS);
    expect(frame).not.toContain(REVIEW_DOCUMENT_HINTS);
    expect(outcome).toBeUndefined();

    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(outcome).toMatchObject({
        approved: false,
        action: 'revise',
        message: { text: 'Split the CLI change into a separate task.' },
      });
    });
    ui.unmount();
  });

  it('keeps multiline review arrows in the draft without loading command history', async () => {
    const reviewPath = join(projectDir, 'multiline-review.md');
    writeFileSync(reviewPath, '# Multiline review\n\nReview body.', 'utf8');
    inputHistoryStore.hydrate(['HISTORY_SENTINEL']);
    configStore.__testReset({ config: makeConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 60, rows: 18 });
    navigatePreparedWorkflow(projectDir, 'multiline review ownership');
    runWorkflow.mockImplementation(async (opts) => {
      publishEvent(opts, {
        type: 'workflow_started',
        ts: FIXED_TS,
        phase: 'reviewing-plan',
        feature: 'multiline review ownership',
      });
      await opts.callbacks.onApprovalNeeded('plan', reviewPath, []);
      return pendingWorkflow();
    });

    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Multiline review');
    });

    await flushEffects();
    ui.stdin.write('top');
    await flushEffects();
    ui.stdin.write(SHIFT_ENTER);
    await flushEffects();
    ui.stdin.write('bottom');
    await flushEffects();
    ui.stdin.write('\x1b[A');
    await flushEffects();
    ui.stdin.write('X');
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('topX');
    expect(frame).toContain('bottom');
    expect(frame).not.toContain('HISTORY_SENTINEL');
    ui.unmount();
  });

  it('invalidates a keyboard review action as soon as the draft is edited', async () => {
    const reviewPath = join(projectDir, 'stale-action-review.md');
    writeFileSync(reviewPath, '# Stale action review\n\nReview body.', 'utf8');
    let outcome: ApprovalReviewResult | undefined;
    configStore.__testReset({ config: makeConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    navigatePreparedWorkflow(projectDir, 'stale review action');
    runWorkflow.mockImplementation(async (opts) => {
      publishEvent(opts, {
        type: 'workflow_started',
        ts: FIXED_TS,
        phase: 'reviewing-plan',
        feature: 'stale review action',
      });
      outcome = await opts.callbacks.onApprovalNeeded('plan', reviewPath, []);
      return pendingWorkflow();
    });

    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Stale action review');
    });
    await flushEffects();
    ui.stdin.write('\x1b[B');
    await flushEffects();
    ui.stdin.write('\x1b[B');
    await flushEffects();
    ui.stdin.write('x');
    await flushEffects();
    const commentingFrame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(commentingFrame).toContain(`${listRowLead('active')}Request changes`);
    expect(commentingFrame).not.toContain(`${listRowLead('active')}Edit plan.json`);
    ui.stdin.write('\b');
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain(
      `${listRowLead('active')}Edit plan.json`,
    );
    ui.stdin.write('\r');
    await tick();
    expect(outcome).toBeUndefined();

    await flushEffects();
    ui.stdin.write('\x1b[B');
    await flushEffects();
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(outcome).toEqual({ approved: false, action: 'end-run' });
    });
    ui.unmount();
  });

  it('opens an empty change request on Request changes and sends what follows as the correction', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: FIXED_TS });
    const reviewPath = join(projectDir, 'plan.md');
    writeFileSync(reviewPath, 'Greet people by name.', 'utf8');
    let outcome: ApprovalReviewResult | undefined;
    configStore.__testReset({ config: makeConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    navigatePreparedWorkflow(projectDir, 'plan card request changes');
    runWorkflow.mockImplementation(async (opts) => {
      publishEvent(opts, {
        type: 'workflow_started',
        ts: FIXED_TS,
        phase: 'reviewing-plan',
        feature: 'plan card request changes',
      });
      outcome = await opts.callbacks.onApprovalNeeded('plan', reviewPath, []);
      return pendingWorkflow();
    });

    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Greet people by name.');
    });
    vi.advanceTimersByTime(PROMPT_TYPEAHEAD_GRACE_MS + 30);
    await flushEffects();
    ui.stdin.write('\x1b[B');
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();

    const requested = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(composerLiveStore.get().empty).toBe(true);
    expect(requested).toContain(`${listRowLead('active')}Request changes`);
    expect(requested).toContain(REVIEW_COMMENT_HINTS);
    // An empty ⏎ sends nothing and settles nothing: the keys belong to the change request.
    ui.stdin.write('\r');
    await tick();
    expect(outcome).toBeUndefined();

    // A word the card reads as a command is part of the change request once it was chosen.
    ui.stdin.write('n');
    await flushEffects();
    ui.stdin.write('o');
    await flushEffects();
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(outcome).toEqual({
        approved: false,
        action: 'revise',
        message: { text: 'no', displayText: 'no', images: [], attachedInputs: [] },
      });
    });
    ui.unmount();
  });

  it.each([
    ['e', 'Edit plan.json'],
    ['approve', 'Approve plan and start the build'],
    ['q', 'End run (close this run)'],
    ['c', 'Request changes (type what to change)'],
  ] as const)(
    'highlights the row ⏎ takes when %s is typed at the plan card',
    async (typed, row) => {
      vi.useFakeTimers({ toFake: ['Date'], now: FIXED_TS });
      const reviewPath = join(projectDir, 'plan.md');
      writeFileSync(reviewPath, 'Greet people by name.', 'utf8');
      configStore.__testReset({ config: makeConfig(), projectDir });
      terminalSizeStore.__testReset({ cols: 120, rows: 40 });
      navigatePreparedWorkflow(projectDir, 'plan card typed row');
      runWorkflow.mockImplementation(async (opts) => {
        publishEvent(opts, {
          type: 'workflow_started',
          ts: FIXED_TS,
          phase: 'reviewing-plan',
          feature: 'plan card typed row',
        });
        await opts.callbacks.onApprovalNeeded('plan', reviewPath, []);
        return pendingWorkflow();
      });

      const ui = renderFeature(
        <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
      );
      await vi.waitFor(() => {
        expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Greet people by name.');
      });
      vi.advanceTimersByTime(PROMPT_TYPEAHEAD_GRACE_MS + 30);
      await flushEffects();
      for (const key of typed) {
        ui.stdin.write(key);
        await flushEffects();
      }

      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toContain(`${listRowLead('active')}${row}`);
      expect(frame).toContain(REVIEW_TYPED_ROW_HINTS);
      ui.unmount();
    },
  );

  it('keeps a sentence that opens with a command word on Request changes', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: FIXED_TS });
    const reviewPath = join(projectDir, 'plan.md');
    writeFileSync(reviewPath, 'Greet people by name.', 'utf8');
    configStore.__testReset({ config: makeConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    navigatePreparedWorkflow(projectDir, 'plan card command word');
    runWorkflow.mockImplementation(async (opts) => {
      publishEvent(opts, {
        type: 'workflow_started',
        ts: FIXED_TS,
        phase: 'reviewing-plan',
        feature: 'plan card command word',
      });
      await opts.callbacks.onApprovalNeeded('plan', reviewPath, []);
      return pendingWorkflow();
    });

    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Greet people by name.');
    });
    vi.advanceTimersByTime(PROMPT_TYPEAHEAD_GRACE_MS + 30);
    await flushEffects();
    for (const key of 'q drop T003') {
      ui.stdin.write(key);
      await flushEffects();
    }

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain(`${listRowLead('active')}Request changes (type what to change)`);
    expect(frame).toContain(REVIEW_COMMENT_HINTS);
    ui.unmount();
  });

  it.each([
    ['quickly drop T003 and keep T002'],
    ['yes, but split T002 into two tasks'],
    ['edit nothing, just rename T001'],
    ['Split T002 into two tasks'],
  ])('sends "%s" typed at the plan card to the planner as a correction', async (typed) => {
    vi.useFakeTimers({ toFake: ['Date'], now: FIXED_TS });
    const reviewPath = join(projectDir, 'plan.md');
    writeFileSync(reviewPath, 'Greet people by name.', 'utf8');
    let outcome: ApprovalReviewResult | undefined;
    configStore.__testReset({ config: makeConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    navigatePreparedWorkflow(projectDir, 'plan card correction');
    runWorkflow.mockImplementation(async (opts) => {
      publishEvent(opts, {
        type: 'workflow_started',
        ts: FIXED_TS,
        phase: 'reviewing-plan',
        feature: 'plan card correction',
      });
      outcome = await opts.callbacks.onApprovalNeeded('plan', reviewPath, []);
      return pendingWorkflow();
    });

    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Greet people by name.');
    });
    vi.advanceTimersByTime(PROMPT_TYPEAHEAD_GRACE_MS + 30);
    await flushEffects();
    for (const char of typed) {
      ui.stdin.write(char);
      await flushEffects();
    }
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain(`${listRowLead('active')}Request changes`);
    expect(frame).not.toContain(`${listRowLead('active')}Approve plan`);
    expect(frame).toContain(REVIEW_COMMENT_HINTS);
    expect(frame).not.toContain(REVIEW_DOCUMENT_HINTS);
    ui.stdin.write('\r');

    await vi.waitFor(() => {
      expect(outcome).toEqual({
        approved: false,
        action: 'revise',
        message: { text: typed, displayText: typed, images: [], attachedInputs: [] },
      });
    });
    ui.unmount();
  });

  it('keeps queue copy on the running brief, then stands down while stopping', async () => {
    const brief = taskId('T001');
    configStore.__testReset({ config: makeConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    navigatePreparedWorkflow(projectDir, 'parked stand-down');
    runWorkflow.mockImplementation(async (opts) => {
      publishEvent(opts, {
        type: 'workflow_started',
        ts: FIXED_TS,
        phase: 'implementing',
        feature: 'parked stand-down',
      });
      publishEvent(opts, {
        type: 'tasks_planned',
        ts: FIXED_TS + 1,
        phase: 'implementing',
        total: 1,
        tasks: [
          { id: brief, title: 'Stand-down brief', index: 0, file: 'src/a.ts', action: 'modify' },
        ],
      });
      publishEvent(opts, {
        type: 'task_started',
        ts: FIXED_TS + 2,
        phase: 'implementing',
        taskId: brief,
        title: 'Stand-down brief',
        index: 0,
        total: 1,
        file: 'src/a.ts',
        action: 'modify',
        tool: 'opencode',
        model: 'stand-down-model',
      });
      publishEvent(opts, {
        type: 'queue_reader',
        ts: FIXED_TS + 2,
        phase: 'implementing',
        seat: 'build',
        taskId: brief,
        timing: 'ends',
      });
      publishEvent(opts, {
        type: 'message_queued',
        ts: FIXED_TS + 3,
        phase: 'implementing',
        id: 'queued-build-message',
        seat: 'build',
        taskId: brief,
        preview: 'Keep every word',
      });
      return pendingWorkflow();
    });

    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('briefs passed');
    });

    const runningFrame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(runningFrame.match(/Message BUILD on T001 · read when its call ends…/g)).toHaveLength(1);
    expect(runningFrame).toContain('1 queued for BUILD on T001');

    stopStore.request('stop-now');
    stopStore.park('mid-brief', brief, null);
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    // The stop's own words keep the frame: the footer states where it parked and the legend names
    // the key that lifts it. The block's rows stand down with the attempt that is no longer in
    // flight, so neither the brief fraction nor the freshness line paints over the parked run.
    expect(frame).toContain('Stopped at T001');
    expect(frame).toContain('esc home');
    expect(frame).not.toContain('briefs passed');
    expect(frame).not.toContain('no update yet');
    ui.unmount();
  });
});
describe('WorkflowScreen showing a run at rest', () => {
  let projectDir = '';

  beforeEach(() => {
    resetAllStores();
    projectDir = createTempDir('workflow-at-rest');
    configStore.__testReset({ config: makeConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    runWorkflow.mockReset();
    runWorkflow.mockReturnValue(pendingWorkflow());
  });

  afterEach(() => {
    resetAllStores();
    if (projectDir) cleanupTempDir(projectDir);
  });

  function openRun(overrides: Partial<Parameters<typeof makeRunRecord>[0]> = {}) {
    const record = makeRunRecord({
      ref: { projectDir, sessionId: 'at-rest-session' },
      status: {
        kind: 'open',
        stop: { kind: 'stopped', on: { kind: 'paused', at: 'mid-step' } },
        resumeAt: { kind: 'brief', taskId: taskId('T003'), attempt: 0 },
      },
      hydration: { kind: 'loaded', state: makeWorkflowState({ phase: 'implementing' }) },
      ...overrides,
    });
    routerStore.init({ screen: 'workflow', run: record, execution: { kind: 'at-rest' } });
    return record;
  }

  function closedRun(
    as: 'complete' | 'ended',
    extra: Partial<Parameters<typeof makeRunRecord>[0]> = {},
  ) {
    return openRun({
      status: { kind: 'closed', as },
      summary: makeSummary({ feature: 'closed at rest', totalTasks: 0 }),
      ...extra,
    });
  }

  it('shows the history the replay put on the screen, with nothing running', async () => {
    openRun();
    addEvent({
      type: 'planner_text',
      ts: FIXED_TS,
      phase: 'implementing',
      text: 'The signup form posts straight to the route handler.',
    });

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
    await flushEffects();

    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('signup form posts');
    expect(runWorkflow).not.toHaveBeenCalled();
    ui.unmount();
  });

  it('gives the ctrl+d row of help the row model that the screen built beside the sidebar, before and after a typed key', async () => {
    const { ref } = openRun();
    const diff = '+ export const total = 1;';
    const diffReads = makeDiffReadCounter();
    const done = diffReads.done(diff, FIXED_TS);
    eventsStore.__testReset({ events: [done] });
    terminalSizeStore.__testReset({ cols: 160, rows: 40, isSmall: false });
    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />, {
      cols: 160,
      rows: 40,
    });
    const frame = () => stripAnsiStyles(ui.lastFrame() ?? '');
    await vi.waitFor(() => {
      expect(frame()).toContain('Briefs');
      expect(frame()).toMatch(/src\/test\.ts .* ctrl\+d/);
      expect(frame()).toContain('Type a correction…');
    });

    diffReads.reset();
    expect(readWorkflowConversationFrame()?.latestDiffKey).toBe(diffEventKey(done, 0, ref));
    expect(diffReads.count()).toBe(0);

    ui.stdin.write('/');
    await vi.waitFor(() => expect(frame()).toMatch(/> \/ +\|/));
    expect(readWorkflowConversationFrame()?.latestDiffKey).toBe(diffEventKey(done, 0, ref));
    expect(diffReads.count()).toBe(0);

    ui.unmount();
  });

  it('keeps a draft that could not be saved at the tail of the transcript through a re-read', async () => {
    openRun();
    addEvent({
      type: 'planner_text',
      ts: FIXED_TS,
      phase: 'implementing',
      text: 'The signup form posts straight to the route handler.',
    });
    reportDraftNotSaved(
      new Error(
        'Draft not saved: permission denied · .splitbrief/sessions/at-rest-session/draft.json',
      ),
      true,
    );

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
    await flushEffects();
    loadEvents([
      {
        type: 'planner_text',
        ts: FIXED_TS,
        phase: 'implementing',
        text: 'The signup form posts straight to the route handler.',
      },
    ]);
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('Warning');
    expect(frame).toContain('.splitbrief/sessions/at-rest-session/draft.json');
    expect(frame.indexOf('signup form posts')).toBeLessThan(frame.indexOf('Warning'));
    expect(frame).toContain('esc or quit again leaves without it');
    ui.unmount();
  });

  it('shows an older run whose log has no closed round as it always did', async () => {
    openRun();
    loadEvents([
      {
        type: 'planner_text',
        ts: FIXED_TS,
        phase: 'planning',
        role: 'planner',
        content: 'plain',
        text: 'Questions before the plan · round 1 of 2',
      },
      { type: 'user_message', ts: FIXED_TS, phase: 'planning', text: 'Keep the public API.' },
    ]);

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('Questions before the plan · round 1 of 2');
    expect(frame).toContain('Keep the public API.');
    expect(frame).not.toContain('Answered ·');
    expect(frame).not.toContain('Unanswered ·');
    ui.unmount();
  });

  it.each([
    ['an open run at rest', () => openRun()],
    ['a closed run', () => closedRun('ended')],
  ])('shows a round answered in words as one answered block on %s', async (_run, open) => {
    open();
    loadEvents([
      {
        type: 'user_message',
        ts: FIXED_TS,
        phase: 'planning',
        text: 'Change src/session.ts and keep the public API.',
        questions: [
          {
            id: 'module',
            type: 'choice',
            text: 'Which module should change?',
            options: ['src/auth.ts', 'src/session.ts'],
            default: 'src/auth.ts',
          },
          { id: 'api', type: 'confirm', text: 'Keep the public API?', default: true },
        ],
      },
    ]);

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('Answered · 2 questions');
    expect(frame).toContain('· Which module should change?');
    expect(frame).toContain('· Keep the public API?');
    expect(frame).not.toContain('1. Which module should change?');
    expect(frame).not.toContain('(src/auth.ts / src/session.ts)');
    expect(frame).toContain('You → Change src/session.ts and keep the public API.');
    expect(frame.indexOf('· Keep the public API?')).toBeLessThan(
      frame.indexOf('You → Change src/session.ts and keep the public API.'),
    );
    expect(frame.split('Change src/session.ts and keep the public API.')).toHaveLength(2);
    expect(frame).not.toContain('Unanswered ·');
    expect(frame).not.toContain('Declined');
    ui.unmount();
  });

  it('shows the round an open run stopped at, and only the panel once it continues', async () => {
    const questions: ClarificationQuestion[] = [
      {
        id: 'module',
        type: 'choice',
        text: 'Which module should change?',
        options: ['src/auth.ts', 'src/session.ts'],
        default: 'src/auth.ts',
      },
      { id: 'api', type: 'confirm', text: 'Keep the public API?', default: true },
    ];
    const state = makeWorkflowState({
      phase: 'planning',
      pendingPlannerConversation: {
        call: 'plan',
        text: questionsText(questions),
        questions,
        answers: [],
        answered: false,
      },
    });
    const record = openRun({
      status: {
        kind: 'open',
        stop: { kind: 'waiting-for-you', on: { kind: 'question' } },
        resumeAt: { kind: 'planner', call: 'plan' },
      },
      hydration: { kind: 'loaded', state },
    });
    saveState(record.ref, state);
    const prepareResume = vi.fn(async () => ({
      kind: 'prepared' as const,
      execution: preparedExecution(projectDir, 'continued run'),
    }));
    runWorkflow.mockImplementation(async (opts) => {
      publishEvent(opts, {
        type: 'planner_questions_asked',
        ts: FIXED_TS,
        phase: 'planning',
        questions,
      });
      void opts.callbacks.onPlannerReply?.({
        call: 'plan',
        text: questionsText(questions),
        questions,
        answers: [],
        answered: false,
      });
      return pendingWorkflow();
    });

    const ui = renderFeature(
      <WorkflowScreen
        commands={[]}
        onRuntimeCommand={vi.fn()}
        deps={{
          runWorkflow,
          sessionSelect: {
            applying: () => false,
            loadResumeState: () => ({ kind: 'loaded', state }),
            prepareResume,
            hydrateRun: async () => {},
          },
        }}
      />,
    );
    await flushEffects();
    const frame = () => stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame()).toContain('Unanswered · 2 questions');
    expect(frame()).toContain('· Which module should change? (src/auth.ts / src/session.ts)');
    expect(frame()).toContain('· Keep the public API? (yes / no)');

    ui.stdin.write('\r');
    await vi.waitFor(() => expect(frame()).toContain('Question 1 of 2'));
    expect(frame()).not.toContain('Unanswered ·');
    expect(frame().match(/Which module should change\?/g)).toHaveLength(1);

    questionPromptStore.close();
    await vi.waitFor(() => expect(frame()).toContain('Unanswered · 2 questions'));
    expect(frame()).not.toContain('Declined');
    expect(frame().match(/Unanswered ·/g)).toHaveLength(1);
    expect(frame().match(/Which module should change\?/g)).toHaveLength(1);
    ui.unmount();
  });

  it('states what an open run takes and continues it on a typed correction', async () => {
    const state = makeWorkflowState({
      phase: 'implementing',
      tasks: [makeTask({ id: 'T003', status: 'in_progress' })],
      interruptedStep: {
        step: { kind: 'brief', taskId: taskId('T003'), attempt: 0 },
        source: 'user',
        at: '2026-10-13T08:00:00.000Z',
        cut: 'mid-step',
      },
    });
    const record = openRun({ hydration: { kind: 'loaded', state } });
    saveState(record.ref, state);
    const prepareResume = vi.fn(async () => ({
      kind: 'prepared' as const,
      execution: preparedExecution(projectDir, 'continued run'),
    }));

    const ui = renderFeature(
      <WorkflowScreen
        commands={[]}
        onRuntimeCommand={vi.fn()}
        deps={{
          runWorkflow,
          sessionSelect: {
            applying: () => false,
            loadResumeState: () => ({ kind: 'loaded', state }),
            prepareResume,
            hydrateRun: async () => {},
          },
        }}
      />,
    );
    await flushEffects();
    const byline = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(byline).toContain('Stopped at T003');
    expect(byline).toContain('type a correction or ⏎ to continue');
    // The focused composer keeps its hint; only the byline names what ⏎ does.
    expect(byline).toContain('Type a correction…');
    expect(byline.match(/⏎/g)).toHaveLength(1);

    ui.stdin.write('use the cached parser');
    await flushEffects();
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(prepareResume).toHaveBeenCalled();
    });

    const route = routerStore.get();
    if (route.screen === 'workflow' && route.execution.kind === 'local') {
      expect(route.execution.steer).toEqual({
        text: 'use the cached parser',
        displayText: 'use the cached parser',
        images: [],
        attachedInputs: [],
      });
    } else {
      throw new Error('expected the continuation to flip the execution in place');
    }
    ui.unmount();
  });

  it('gives a typed correction back when the run cannot continue with it', async () => {
    // No state is saved for this run, so the continuation finds nothing to continue.
    openRun();
    const prepareResume = vi.fn();
    const ui = renderFeature(
      <WorkflowScreen
        commands={[]}
        onRuntimeCommand={vi.fn()}
        deps={{
          runWorkflow,
          sessionSelect: {
            applying: () => false,
            loadResumeState: hydrateResume,
            prepareResume,
            hydrateRun: async () => {},
          },
        }}
      />,
    );
    await flushEffects();

    ui.stdin.write('use the cached parser');
    await flushEffects();
    ui.stdin.write('\r');

    await vi.waitFor(() => {
      expect(feedbackStore.get()).toEqual({
        message: 'No saved state to continue.',
        severity: 'warning',
      });
    });
    await vi.waitFor(() => {
      expect(composerLiveStore.get().text).toBe('use the cached parser');
    });
    expect(prepareResume).not.toHaveBeenCalled();
    ui.unmount();
  });

  it('names the reason when a bare ⏎ cannot continue the run, and leaves the spaces in the composer as they are', async () => {
    // No state is saved for this run, so the continuation finds nothing to continue.
    openRun();
    const ui = renderFeature(
      <WorkflowScreen
        commands={[]}
        onRuntimeCommand={vi.fn()}
        deps={{
          runWorkflow,
          sessionSelect: {
            applying: () => false,
            loadResumeState: hydrateResume,
            prepareResume: vi.fn(),
            hydrateRun: async () => {},
          },
        }}
      />,
    );
    await flushEffects();

    ui.stdin.write('  ');
    await flushEffects();
    ui.stdin.write('\r');

    await vi.waitFor(() => {
      expect(feedbackStore.get()).toEqual({
        message: 'No saved state to continue.',
        severity: 'warning',
      });
    });
    await flushEffects();
    expect(composerLiveStore.get().text).toBe('  ');
    ui.unmount();
  });

  /** A run at rest on a final review that failed after two fix cycles. */
  function renderFailedReviewRun() {
    const issue = buildReviewFailedRecoveryIssue({
      blocking: 1,
      phase: 'complete',
      createdAt: '2026-09-24T00:00:00.000Z',
    });
    const halted = makeWorkflowState({
      phase: 'complete',
      reviewStatus: 'failed',
      fixCycles: { used: 2, notes: [] },
      tasks: [makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' })],
      currentTaskIndex: 1,
      pendingRecovery: issue,
    });
    const record = openRun({
      status: {
        kind: 'open',
        stop: { kind: 'waiting-for-you', on: { kind: 'halt', issue } },
        resumeAt: { kind: 'review', cycle: 2 },
      },
      hydration: { kind: 'loaded', state: halted },
    });
    saveState(record.ref, halted);
    writeSpecFile(
      record.ref,
      REVIEW_FILE,
      '### Verdict\nfail\n\n### Findings\n- **Critical**: src/alpha.ts drops the error\n',
    );
    const base = preparedExecution(projectDir, 'continued run');
    const prepareResume = vi.fn(async () => ({
      kind: 'prepared' as const,
      execution: {
        ...base,
        purpose: 'resume' as const,
        session: { ...base.session, ref: record.ref },
        runtime: { ...base.runtime, resumeState: halted },
      },
    }));

    const ui = renderFeature(
      <WorkflowScreen
        commands={[]}
        onRuntimeCommand={vi.fn()}
        deps={{
          runWorkflow,
          sessionSelect: {
            applying: () => false,
            loadResumeState: hydrateResume,
            prepareResume,
            hydrateRun: async () => {},
          },
        }}
      />,
    );
    return { ui, record };
  }

  function loadKeptWait(wait: SeatWait): void {
    loadEvents([
      {
        type: 'seat_wait_started',
        ts: FIXED_TS - 1_000,
        phase: 'implementing',
        seat: wait.seat,
        resetAt: wait.resetAt,
        tool: 'OpenAI Codex CLI',
        wait,
      },
      {
        type: 'seat_wait_ended',
        ts: FIXED_TS - 500,
        phase: 'implementing',
        seat: wait.seat,
        kept: true,
      },
    ]);
  }

  it('shows no wait for a saved wait on a tool the seat no longer runs', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(FIXED_TS);
    const wait: SeatWait = {
      seat: 'build',
      resetAt: new Date(FIXED_TS + 60_000).toISOString(),
      tool: 'codex',
      kind: 'cli',
      holds: { tool: 'codex', kind: 'cli' },
    };
    openRun({
      hydration: {
        kind: 'loaded',
        state: makeWorkflowState({
          phase: 'implementing',
          tasks: [makeTask({ id: 'T003', status: 'in_progress' })],
          seatWait: wait,
        }),
      },
    });
    loadKeptWait(wait);

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('Stopped at T003');
    expect(frame).not.toContain('Waiting for');
    ui.unmount();
    vi.useRealTimers();
  });

  it('shows the wait of a run another process drives, though this crew runs another tool', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(FIXED_TS);
    const wait: SeatWait = {
      seat: 'build',
      resetAt: new Date(FIXED_TS + 60_000).toISOString(),
      tool: 'codex',
      kind: 'cli',
      holds: { tool: 'codex', kind: 'cli' },
    };
    openRun({
      status: { kind: 'running' },
      hydration: {
        kind: 'loaded',
        state: makeWorkflowState({
          phase: 'implementing',
          tasks: [makeTask({ id: 'T003', status: 'in_progress' })],
          seatWait: wait,
        }),
      },
    });
    loadEvents([
      {
        type: 'seat_wait_started',
        ts: FIXED_TS - 1_000,
        phase: 'implementing',
        seat: wait.seat,
        resetAt: wait.resetAt,
        tool: 'OpenAI Codex CLI',
        wait,
      },
    ]);

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('Waiting for OpenAI Codex CLI');
    expect(frame).toContain('resets');
    expect(frame).not.toContain('Running in another terminal');
    ui.unmount();
    vi.useRealTimers();
  });

  it('drops the wait of a run another process drives once its reset passes', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(FIXED_TS);
    const wait: SeatWait = {
      seat: 'build',
      resetAt: new Date(FIXED_TS + 2_500).toISOString(),
      tool: 'codex',
      kind: 'cli',
      holds: { tool: 'codex', kind: 'cli' },
    };
    // Another live process holds the run, so the screen's owner check keeps it running.
    mkdirSync(sessionDir(projectDir, 'at-rest-session'), { recursive: true });
    await writeLockfile(sessionDir(projectDir, 'at-rest-session'), {
      pid: process.pid,
      startTimeMs: 0,
      lastAliveMs: FIXED_TS,
      sessionId: 'at-rest-session',
      feature: 'held elsewhere',
    });
    openRun({
      status: { kind: 'running' },
      owner: { kind: 'live', pid: process.pid },
      hydration: {
        kind: 'loaded',
        state: makeWorkflowState({
          phase: 'implementing',
          tasks: [makeTask({ id: 'T003', status: 'in_progress' })],
          seatWait: wait,
        }),
      },
    });
    loadEvents([
      {
        type: 'seat_wait_started',
        ts: FIXED_TS - 1_000,
        phase: 'implementing',
        seat: wait.seat,
        resetAt: wait.resetAt,
        tool: 'OpenAI Codex CLI',
        wait,
      },
    ]);

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
    await flushEffects();
    const waiting = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(waiting).toContain('Waiting for OpenAI Codex CLI');
    expect(waiting).toContain('resets');
    expect(waiting).not.toContain('Viewing live');

    vi.advanceTimersByTime(3_000);
    await flushEffects();
    const passed = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(passed).toContain('Viewing live');
    expect(passed).not.toContain('Waiting for');

    ui.unmount();
    vi.useRealTimers();
  });

  it('drops a seat wait from the byline once its reset passes, and stops the clock', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(FIXED_TS);
    const wait = { seat: 'build' as const, resetAt: new Date(FIXED_TS + 2_500).toISOString() };
    const state = makeWorkflowState({
      phase: 'implementing',
      tasks: [makeTask({ id: 'T003', status: 'in_progress' })],
      seatWait: wait,
    });
    openRun({ hydration: { kind: 'loaded', state } });
    loadKeptWait(wait);

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
    await flushEffects();
    const waiting = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(waiting).toContain('Waiting for');
    expect(waiting).toContain('resets');
    const ticking = vi.getTimerCount();

    vi.advanceTimersByTime(3_000);
    await flushEffects();
    const passed = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(passed).toContain('Stopped at T003');
    expect(passed).toContain('⏎ to continue');
    expect(passed).not.toContain('Waiting for');
    // The shared clock was the one interval the wait added; with the wait gone it stops.
    expect(vi.getTimerCount()).toBe(ticking - 1);

    ui.unmount();
    vi.useRealTimers();
  });

  it('drops the wait of a run another process drives when a re-read lands between its reset and the next tick', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(FIXED_TS);
    const wait: SeatWait = {
      seat: 'build',
      resetAt: new Date(FIXED_TS + 2_500).toISOString(),
      tool: 'codex',
      kind: 'cli',
      holds: { tool: 'codex', kind: 'cli' },
    };
    mkdirSync(sessionDir(projectDir, 'at-rest-session'), { recursive: true });
    await writeLockfile(sessionDir(projectDir, 'at-rest-session'), {
      pid: process.pid,
      startTimeMs: 0,
      lastAliveMs: FIXED_TS,
      sessionId: 'at-rest-session',
      feature: 'held elsewhere',
    });
    const record = openRun({
      status: { kind: 'running' },
      owner: { kind: 'live', pid: process.pid },
      hydration: {
        kind: 'loaded',
        state: makeWorkflowState({
          phase: 'implementing',
          tasks: [makeTask({ id: 'T003', status: 'in_progress' })],
          seatWait: wait,
        }),
      },
    });
    loadEvents([
      {
        type: 'seat_wait_started',
        ts: FIXED_TS - 1_000,
        phase: 'implementing',
        seat: wait.seat,
        resetAt: wait.resetAt,
        tool: 'OpenAI Codex CLI',
        wait,
      },
    ]);

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
    await flushEffects();
    vi.advanceTimersByTime(2_000);
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Waiting for OpenAI Codex CLI');

    // The holder's heartbeat re-reads the record past the reset, before the clock's next tick.
    vi.setSystemTime(FIXED_TS + 2_600);
    routerStore.updateRun({ run: { ...record } });
    await flushEffects();
    vi.advanceTimersByTime(1_200);
    await flushEffects();
    const passed = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(passed).toContain('Viewing live');
    expect(passed).not.toContain('Waiting for');

    ui.unmount();
    vi.useRealTimers();
  });

  it('drops a kept seat wait from the byline when a resize lands between its reset and the next tick', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(FIXED_TS);
    const wait = { seat: 'build' as const, resetAt: new Date(FIXED_TS + 2_500).toISOString() };
    openRun({
      hydration: {
        kind: 'loaded',
        state: makeWorkflowState({
          phase: 'implementing',
          tasks: [makeTask({ id: 'T003', status: 'in_progress' })],
          seatWait: wait,
        }),
      },
    });
    loadKeptWait(wait);

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
    await flushEffects();
    vi.advanceTimersByTime(2_000);
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Waiting for');

    vi.setSystemTime(FIXED_TS + 2_600);
    terminalSizeStore.__testReset({ cols: 120, rows: 39 });
    await flushEffects();
    vi.advanceTimersByTime(60_000);
    await flushEffects();
    const passed = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(passed).toContain('Stopped at T003');
    expect(passed).not.toContain('Waiting for');

    ui.unmount();
    vi.useRealTimers();
  });

  it('sends a failed final review back with the correction typed into the at-rest composer', async () => {
    const { ui, record } = renderFailedReviewRun();
    await flushEffects();

    ui.stdin.write('log the error, then rethrow it');
    await flushEffects();
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(runWorkflow).toHaveBeenCalled();
    });

    const entered = runWorkflow.mock.calls[0]?.[0];
    expect(entered?.steer).toBeUndefined();
    expect(entered?.savedState?.phase).toBe('final-review');
    expect(entered?.savedState?.pendingRecovery).toBeUndefined();
    expect(entered?.savedState?.pendingTriage?.inputs).toContainEqual({
      id: 'U1',
      kind: 'defect',
      source: 'user',
      text: 'log the error, then rethrow it',
      file: null,
    });
    const log = readFileSync(
      join(sessionDir(projectDir, record.ref.sessionId), 'session.jsonl'),
      'utf-8',
    );
    expect(log).toContain('"type":"user_message"');
    expect(log).toContain('log the error, then rethrow it');
    expect(feedbackStore.get().severity).toBe('info');
    ui.unmount();
  });

  it('names the panel actions in the placeholder while the panel holds the keys', async () => {
    const { ui } = renderFailedReviewRun();
    await flushEffects();

    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Review again');
    });
    const panelFocused = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(panelFocused).toContain('Choose an action above, or tab to type a correction…');
    expect(panelFocused).not.toContain('tab to choose an action');

    ui.stdin.write('\t');
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain(
      'Type a correction, or tab to choose an action…',
    );
    ui.unmount();
  });

  it('sends a failed final review back with the correction typed into the panel field', async () => {
    const { ui } = renderFailedReviewRun();
    await flushEffects();

    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Review again');
    });
    ui.stdin.write('\t');
    await flushEffects();
    ui.stdin.write('log the error, then rethrow it');
    await flushEffects();
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(runWorkflow).toHaveBeenCalled();
    });

    const entered = runWorkflow.mock.calls[0]?.[0];
    expect(entered?.savedState?.phase).toBe('final-review');
    expect(entered?.savedState?.pendingTriage?.inputs).toContainEqual({
      id: 'U1',
      kind: 'defect',
      source: 'user',
      text: 'log the error, then rethrow it',
      file: null,
    });
    expect(feedbackStore.get().severity).toBe('info');
    ui.unmount();
  });

  function renderDependencyBlockedHalt(
    onRuntimeCommand = vi.fn(),
    size: { cols: number; rows: number } = { cols: 80, rows: 24 },
    availableActions: RecoveryAction[] = ['skip-current-task', 'end-run'],
  ) {
    return renderFeature(
      <WithPalette>
        <WorkflowScreen
          commands={[]}
          onRuntimeCommand={onRuntimeCommand}
          deps={openDependencyBlockedHalt(availableActions)}
        />
      </WithPalette>,
      size,
    );
  }

  /** Opens a run at rest on a dependency halt, and gives the screen deps that continue it. */
  function openDependencyBlockedHalt(availableActions: RecoveryAction[]): WorkflowScreenDeps {
    const issue = makeRecoveryIssue({
      reason: 'dependency-blocked',
      phase: 'implementing',
      availableActions,
      recommendedAction: availableActions[0] ?? 'skip-current-task',
    });
    const halted = makeWorkflowState({
      phase: 'implementing',
      tasks: [makeTask({ status: 'in_progress' }), makeTask({ id: 'T002' })],
      pendingRecovery: issue,
    });
    const record = openRun({
      status: {
        kind: 'open',
        stop: { kind: 'waiting-for-you', on: { kind: 'halt', issue } },
        resumeAt: { kind: 'brief', taskId: taskId('T001'), attempt: 0 },
      },
      hydration: { kind: 'loaded', state: halted },
    });
    saveState(record.ref, halted);
    const base = preparedExecution(projectDir, 'continued run');
    const prepareResume = vi.fn(async () => ({
      kind: 'prepared' as const,
      execution: {
        ...base,
        purpose: 'resume' as const,
        session: { ...base.session, ref: record.ref },
        runtime: { ...base.runtime, resumeState: halted },
      },
    }));
    return {
      runWorkflow,
      sessionSelect: {
        applying: () => false,
        loadResumeState: hydrateResume,
        prepareResume,
        hydrateRun: async () => {},
      },
    };
  }

  /** The halt screen fed by the real command registry, as the app root wires it. */
  function HaltWithAppCommands({ deps }: { deps: WorkflowScreenDeps }) {
    const phase = runViewStore.use((state) => state.phase);
    const model = useRuntimeCommands({ exit: () => {}, phase });
    return (
      <WorkflowScreen
        commands={model.commands}
        onRuntimeCommand={(raw, sentBy) => model.handleRuntimeCommand(raw, 'workflow', sentBy)}
        deps={deps}
      />
    );
  }

  describe('a recovery menu in a short terminal', () => {
    const openHalt = async (rows: number, actions?: RecoveryAction[]) => {
      terminalSizeStore.__testReset({ cols: 80, rows });
      const ui = renderDependencyBlockedHalt(vi.fn(), { cols: 80, rows }, actions);
      await flushEffects();
      ui.stdin.write('\r');
      await tick(PROMPT_TYPEAHEAD_GRACE_MS + 60);
      await flushEffects();
      return ui;
    };

    it.each([9, 10, 11, 12])('shows the row Enter acts on at %i rows', async (rows) => {
      const ui = await openHalt(rows);
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toContain('Skip brief');
      expect(frame).not.toContain('confirmmended');
      ui.unmount();
    });

    it('runs nothing on Enter with no row for the menu at 80 x 5', async () => {
      const ui = await openHalt(5);
      const before = runWorkflow.mock.calls.length;
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('Skip brief');
      ui.stdin.write('\r');
      await flushEffects();
      await tick(60);
      expect(runWorkflow.mock.calls.length).toBe(before);
      ui.unmount();
    });

    it.each([7, 8])('ends no run on the letter of a row out of view at %i rows', async (rows) => {
      const ui = await openHalt(rows);
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toContain('Skip brief');
      expect(frame).not.toContain('End run');
      ui.stdin.write('a');
      await flushEffects();
      await tick(60);
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('Run ended');

      const before = runWorkflow.mock.calls.length;
      ui.stdin.write('s');
      await flushEffects();
      await tick(60);
      expect(runWorkflow.mock.calls.length).toBe(before + 1);
      ui.unmount();
    });

    const fourActions: RecoveryAction[] = [
      'retry-same-worker',
      'revise',
      'skip-current-task',
      'end-run',
    ];

    it('takes the letter of a row in view when other rows are cut', async () => {
      const ui = await openHalt(11, fourActions);
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toMatch(/r\s+Try again/);
      expect(frame).not.toContain('End run');
      const before = runWorkflow.mock.calls.length;
      ui.stdin.write('r');
      await flushEffects();
      await tick(60);
      expect(runWorkflow.mock.calls.length).toBe(before + 1);
      ui.unmount();
    });

    it('ends no run on the letter of a row cut from a longer list', async () => {
      const ui = await openHalt(11, fourActions);
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('End run');
      ui.stdin.write('a');
      await flushEffects();
      await tick(60);
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('Run ended');
      ui.unmount();
    });

    it('keeps the mark of the cut rows over the key legend at 80 x 9', async () => {
      const ui = await openHalt(9, fourActions);
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toMatch(/^\s*↓ more\s*$/m);
      expect(frame).not.toContain('⏎ confirm');
      ui.unmount();
    });

    it.each([10, 11])('names only live details paging keys at 80 x %i', async (rows) => {
      const ui = await openHalt(rows, rows === 11 ? fourActions : undefined);
      onTestFinished(() => ui.unmount());
      const frame = () => stripAnsiStyles(ui.lastFrame() ?? '');
      const first = frame();
      expect(first).toContain('pgdn details');
      expect(first).not.toContain('pgup');

      ui.stdin.write('\u001b[6~');
      await flushEffects();
      expect(frame()).not.toBe(first);
      expect(frame()).toContain('pgup');

      ui.stdin.write('\u001b[5~');
      await flushEffects();
      expect(frame()).toBe(first);
    });

    it('keeps a row of the menu in view at 80 x 8, and Enter takes it', async () => {
      const ui = await openHalt(8);
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Skip brief');
      const before = runWorkflow.mock.calls.length;
      ui.stdin.write('\r');
      await flushEffects();
      await tick(60);
      expect(runWorkflow.mock.calls.length).toBe(before + 1);
      ui.unmount();
    });
  });

  it('hints at the panel alone on a halt that takes no typed correction', async () => {
    const ui = renderDependencyBlockedHalt();
    await flushEffects();

    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Skip brief');
    });
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('Choose an action above…');
    expect(frame).not.toContain('tab to choose an action…');
    expect(frame).not.toContain('type a correction');

    ui.stdin.write('\t');
    await flushEffects();
    const composerFocused = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(composerFocused).toContain('tab to choose an action…');
    expect(composerFocused).not.toContain('Type a correction, or tab to choose an action…');
    ui.unmount();
  });

  it('runs a slash command typed over a halt menu without taking its letter keys', async () => {
    const onRuntimeCommand = vi.fn();
    const ui = renderDependencyBlockedHalt(onRuntimeCommand);
    await flushEffects();
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Skip brief');
    });
    await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);

    for (const key of '/settings') {
      ui.stdin.write(key);
      await flushEffects();
    }
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(onRuntimeCommand).toHaveBeenCalledWith('/settings');
    });
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Skip brief');
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('tab back to the actions');
    ui.unmount();
  });

  it('hands the keys to the composer for a command picked in the palette over a halt menu', async () => {
    const onRuntimeCommand = vi.fn();
    const ui = renderDependencyBlockedHalt(onRuntimeCommand);
    await flushEffects();
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Skip brief');
    });
    await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);

    await pickInPalette(ui, 'scroll', 'top');
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('/scroll top');
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(onRuntimeCommand).toHaveBeenCalledWith('/scroll top');
    });
    expect(onRuntimeCommand.mock.calls).toEqual([['/scroll top']]);
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('Skip brief');
    expect(frame).toContain('tab back to the actions');
    ui.unmount();
  });

  const NO_CORRECTION = 'This halt takes no typed correction. Choose an action.';

  it('gives back the whole /steer line with its reason on a halt that takes no typed correction', async () => {
    const ui = renderFeature(
      <HaltWithAppCommands deps={openDependencyBlockedHalt(['skip-current-task', 'end-run'])} />,
    );
    await flushEffects();
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Skip brief');
    });

    for (const key of '/steer use the old name') {
      ui.stdin.write(key);
      await flushEffects();
    }
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(composerLiveStore.get().text).toBe('/steer use the old name');
      expect(feedbackStore.get()).toEqual({ message: NO_CORRECTION, severity: 'warning' });
    });
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain(NO_CORRECTION);
    expect(frame).toContain(`${glyph('prompt')} /steer use the old name`);
    expect(frame).toContain('Skip brief');
    expect(runWorkflow).not.toHaveBeenCalled();
    ui.unmount();
  });

  it.each(['reviewing-plan', 'validating-task'] as const)(
    'lists /steer and /resume with their descriptions in %s',
    async (phase) => {
      navigatePreparedWorkflow(projectDir, 'steer description');
      runWorkflow.mockImplementation(async (opts) => {
        publishEvent(opts, {
          type: 'workflow_started',
          ts: FIXED_TS,
          phase,
          feature: 'steer description',
        });
        return pendingWorkflow();
      });
      const ui = renderFeature(<HaltWithAppCommands deps={workflowDeps} />);
      await vi.waitFor(() => {
        expect(runViewStore.get().phase).toBe(phase);
      });
      await flushEffects();

      for (const key of '/st') {
        ui.stdin.write(key);
        await flushEffects();
      }
      const steerFrame = stripAnsiStyles(ui.lastFrame() ?? '');
      const steerRow = steerFrame.split('\n').find((line) => line.includes('/steer')) ?? '';
      expect(steerRow).toContain('Send a correction now; a running call stops first');

      for (const _ of '/st') {
        ui.stdin.write('\b');
        await flushEffects();
      }
      for (const key of '/res') {
        ui.stdin.write(key);
        await flushEffects();
      }
      const resumeFrame = stripAnsiStyles(ui.lastFrame() ?? '');
      const resumeRow = resumeFrame.split('\n').find((line) => line.includes('/resume')) ?? '';
      expect(resumeRow).toContain('Continue a paused or stopped run');
      ui.unmount();
    },
  );

  it('gives back the words sent with ctrl+⏎ as typed, with the reason, on a halt that takes no typed correction', async () => {
    const ui = renderDependencyBlockedHalt();
    await flushEffects();
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Skip brief');
    });
    ui.stdin.write('\t');
    await flushEffects();

    for (const key of 'use the old name') {
      ui.stdin.write(key);
      await flushEffects();
    }
    ui.stdin.write(CTRL_ENTER);
    await vi.waitFor(() => {
      expect(composerLiveStore.get().text).toBe('use the old name');
      expect(feedbackStore.get()).toEqual({ message: NO_CORRECTION, severity: 'warning' });
    });
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain(NO_CORRECTION);
    expect(frame).toContain(`${glyph('prompt')} use the old name`);
    expect(runWorkflow).not.toHaveBeenCalled();
    ui.unmount();
  });

  it('takes no halt letter typed into the palette over it', async () => {
    const ui = renderDependencyBlockedHalt();
    await flushEffects();
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Skip brief');
    });
    await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);

    overlayStore.open('command-palette');
    await flushEffects();
    ui.stdin.write('s');
    await flushEffects();
    await tick(30);
    overlayStore.close();
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).not.toContain('-> skipped');
    expect(frame).toContain('Choose an action above…');
    ui.unmount();
  });

  it('takes no halt letter read in the same stdin dispatch as the slash', async () => {
    const onRuntimeCommand = vi.fn();
    const ui = renderFeature(
      <WithPalette>
        <WorkflowScreen
          commands={[]}
          onRuntimeCommand={onRuntimeCommand}
          deps={openDependencyBlockedHalt(['skip-current-task', 'end-run'])}
        />
      </WithPalette>,
      { cols: 80, rows: 24 },
      { inputTurns: false },
    );
    await flushEffects();
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Skip brief');
    });
    await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);

    ui.stdin.write('/');
    ui.stdin.write('s');
    await flushEffects();
    await tick(30);
    ui.stdin.write('\b');
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('Skip brief');
    expect(frame).toContain('tab back to the actions');
    ui.unmount();
  });

  it('runs only the slash command typed over the stop sheet above a halt menu', async () => {
    const onRuntimeCommand = vi.fn();
    const ui = renderDependencyBlockedHalt(onRuntimeCommand);
    await flushEffects();
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Skip brief');
    });
    await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
    overlayStore.open('stop-sheet');
    await flushEffects();

    for (const key of '/settings') {
      ui.stdin.write(key);
      await flushEffects();
    }
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(onRuntimeCommand).toHaveBeenCalledWith('/settings');
    });
    await flushEffects();
    expect(onRuntimeCommand.mock.calls).toEqual([['/settings']]);
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('Skip brief');
    expect(frame).toContain('tab back to the actions');
    ui.unmount();
  });

  function holdApply(): void {
    const apply = Promise.withResolvers<void>();
    void trackActiveApply(apply.promise);
    onTestFinished(async () => {
      apply.resolve();
      await activeApply();
    });
  }

  function readyRun(override = false, findings = ['missing null check'], plannerNote?: string) {
    return openRun({
      status: { kind: 'ready-to-apply', override },
      hydration: {
        kind: 'loaded',
        state: makeWorkflowState({
          phase: 'complete',
          reviewStatus: override ? 'failed' : 'passed',
          workspace: {
            kind: 'worktree',
            path: join(projectDir, 'run-workspace'),
            base: { snapshotId: 'workspace-base', head: null },
          },
          ...(override && {
            acceptedAsIs: {
              at: '2026-09-14T00:00:00.000Z',
              findings,
              ...(plannerNote !== undefined && { note: plannerNote, by: 'planner' as const }),
            },
          }),
        }),
      },
    });
  }

  it('opens a ready run with the result menu above the composer', async () => {
    readyRun();
    const onRuntimeCommand = vi.fn();

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} />);
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('Ready to apply');
    expect(frame).toContain('Show diff');
    expect(frame).toContain('Discard');
    expect(frame).not.toContain('Closed');

    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(onRuntimeCommand).toHaveBeenCalledWith('/run accept', 'row');
    });
    ui.unmount();
  });

  it('hands the keys to the composer for a command picked in the palette over the result menu', async () => {
    readyRun();
    const onRuntimeCommand = vi.fn();
    const ui = renderFeature(
      <WithPalette>
        <WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} />
      </WithPalette>,
    );
    await flushEffects();

    await pickInPalette(ui, 'scroll', 'top');
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('/scroll top');
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(onRuntimeCommand).toHaveBeenCalledWith('/scroll top');
    });
    expect(onRuntimeCommand.mock.calls).toEqual([['/scroll top']]);
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('Show diff');
    expect(frame).toContain('tab back to the actions');
    ui.unmount();
  });

  it('names the crew that built a ready run, not the crew saved since', async () => {
    configStore.__testReset({ config: sonnetBuildConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 160, rows: 40 });
    const ready = readyRun();
    routerStore.init({
      screen: 'workflow',
      run: { ...ready, summary: builtOnOtherCrew() },
      execution: { kind: 'at-rest' },
    });

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />, {
      cols: 160,
      rows: 40,
    });
    await flushEffects();
    const lines = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
    const build = `Haiku 5.5${arrowSep()}Google Antigravity CLI`;
    expect(lines[0]).toContain(`PLAN Opus 5.5 · BUILD ${build}`);
    // The sidebar crew names the move too, broken after the arrow and never inside a name.
    const sidebarBuild = lines.findIndex((line) =>
      line.includes(`BUILD   Haiku 5.5${arrowSep().trimEnd()}`),
    );
    expect(sidebarBuild).toBeGreaterThan(0);
    expect(lines[sidebarBuild + 1]).toContain('Google Antigravity CLI');
    expect(lines.slice(sidebarBuild, sidebarBuild + 2).join('\n')).not.toContain('…');
    expect(lines.join('\n')).not.toContain('Sonnet');
    ui.unmount();
  });

  it('names the crew a stopped run will build on when it continues', async () => {
    configStore.__testReset({ config: sonnetBuildConfig(), projectDir });
    openRun({ summary: builtOnOtherCrew() });

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
    await flushEffects();
    const header = stripAnsiStyles(ui.lastFrame() ?? '').split('\n')[0] ?? '';
    expect(header).toContain('BUILD Sonnet 5.5');
    expect(header).not.toContain('Haiku');
    ui.unmount();
  });

  /**
   * A worktree run whose Apply halted on a binary conflict, built on another crew than the one
   * saved today, on the screen at rest. The at-rest watcher reads the record back from disk, so
   * the run's summary is there too.
   */
  function applyHaltRun() {
    configStore.__testReset({ config: sonnetBuildConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 160, rows: 40 });
    const workspacePath = join(projectDir, 'run-workspace');
    const workspace = {
      kind: 'worktree' as const,
      path: workspacePath,
      base: { snapshotId: 'b', head: null },
    };
    const halt = () =>
      makeWorkflowState({
        phase: 'complete',
        reviewStatus: 'passed',
        workspace,
        pendingRecovery: buildApplyConflictRecoveryIssue({
          conflicts: [{ path: 'assets/logo.png', kind: 'binary' }],
          workspacePath,
          createdAt: '2026-10-21T00:00:00.000Z',
        }),
      });
    const halted = halt();
    const issue = halted.pendingRecovery;
    if (issue === undefined) throw new Error('expected the Apply halt');
    const record = openRun({
      status: {
        kind: 'open',
        stop: { kind: 'waiting-for-you', on: { kind: 'halt', issue } },
        resumeAt: { kind: 'apply' },
      },
      hydration: { kind: 'loaded', state: halted },
      summary: builtOnOtherCrew(),
    });
    const save = (state: typeof halted) => {
      saveState(record.ref, state);
      saveFinalSession({
        ...record.ref,
        feature: 'ready run',
        startTime: FIXED_TS,
        summary: builtOnOtherCrew(),
        state,
      });
    };
    save(halted);
    const base = preparedExecution(projectDir, 'ready run');
    const prepareResume = vi.fn(async () => ({
      kind: 'prepared' as const,
      execution: {
        ...base,
        purpose: 'resume' as const,
        config: parsePreparedConfig(sonnetBuildConfig()),
        sourceConfig: parsePreparedConfig(sonnetBuildConfig()),
        session: { ...base.session, ref: record.ref },
        runtime: { ...base.runtime, resumeState: halted },
      },
    }));
    const ui = renderFeature(
      <WorkflowScreen
        commands={[]}
        onRuntimeCommand={vi.fn()}
        deps={{
          runWorkflow,
          sessionSelect: {
            applying: () => false,
            loadResumeState: hydrateResume,
            prepareResume,
            hydrateRun: async () => {},
          },
        }}
      />,
      { cols: 160, rows: 40 },
    );
    return { ui, workspace, halt, save };
  }

  /** ⏎ on the at-rest byline continues the run onto its halt panel; ⏎ again takes Re-run Apply. */
  async function rerunApply(ui: ReturnType<typeof applyHaltRun>['ui']) {
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Re-run Apply');
    });
    await flushEffects();
    const route = routerStore.get();
    expect(route.screen === 'workflow' && route.execution.kind).toBe('local');
    return () => {
      ui.stdin.write('\r');
    };
  }

  it('names the crew that built a run while you decide its Apply halt, and when Re-run Apply halts again', async () => {
    const reApply = Promise.withResolvers<void>();
    const { ui, halt, save } = applyHaltRun();
    runWorkflow.mockImplementation(async () => {
      await reApply.promise;
      save(halt());
      return builtOnOtherCrew();
    });
    const build = `Haiku 5.5${arrowSep()}Google Antigravity CLI`;
    const expectRecordedCrew = () => {
      const lines = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
      expect(lines[0]).toContain(`PLAN Opus 5.5 · BUILD ${build}`);
      // The sidebar crew names the move too, broken after the arrow and never inside a name.
      const sidebarBuild = lines.findIndex((line) =>
        line.includes(`BUILD   Haiku 5.5${arrowSep().trimEnd()}`),
      );
      expect(sidebarBuild).toBeGreaterThan(0);
      expect(lines[sidebarBuild + 1]).toContain('Google Antigravity CLI');
      expect(lines.slice(sidebarBuild, sidebarBuild + 2).join('\n')).not.toContain('…');
      expect(lines.join('\n')).not.toContain('Sonnet');
    };
    await flushEffects();
    expectRecordedCrew();

    const takeRerun = await rerunApply(ui);
    expectRecordedCrew();

    takeRerun();
    await vi.waitFor(() => {
      expect(runWorkflow).toHaveBeenCalledTimes(1);
    });
    reApply.resolve();
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Re-run Apply');
    });
    await flushEffects();
    expectRecordedCrew();
    for (const frame of ui.frames) expect(stripAnsiStyles(frame)).not.toContain('Sonnet');
    ui.unmount();
  });

  it('names the crew it builds on once Re-run Apply sends the merged result back to review', async () => {
    const reviewing = Promise.withResolvers<void>();
    const stop = Promise.withResolvers<void>();
    const { ui, workspace, save } = applyHaltRun();
    const review = makeWorkflowState({
      phase: 'final-review',
      workspace,
      applyReview: { merged: [], failures: [] },
    });
    // The engine as Apply drives it when the resolved workspace no longer matches the reviewed one.
    runWorkflow.mockImplementation(async (opts) => {
      publishEvent(opts, {
        type: 'workflow_resumed',
        ts: FIXED_TS,
        phase: 'complete',
        inProcess: true,
      });
      save(review);
      publishEvent(opts, {
        type: 'planner_text',
        ts: FIXED_TS,
        phase: 'final-review',
        text: 'The merged result goes through its checks and the review again before Apply.',
      });
      reviewing.resolve();
      await stop.promise;
      return builtOnOtherCrew();
    });
    // The crew the header names, and the BUILD seat of the sidebar crew.
    const crew = () => {
      const lines = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
      const header = lines[0] ?? '';
      const sidebar = lines.slice(1).find((line) => line.includes('BUILD')) ?? '';
      return {
        header: header.slice(header.indexOf('PLAN ')).trim(),
        build: /BUILD\s+(.+?)\s*[|│]/.exec(sidebar)?.[1],
      };
    };
    await flushEffects();
    (await rerunApply(ui))();
    await reviewing.promise;
    await flushEffects();
    const live = crew();
    expect(live).toEqual({
      header: 'PLAN Claude Code CLI · BUILD Sonnet 5.5 · REVIEW = PLAN',
      build: 'Claude Code CLI · Sonnet 5.5',
    });
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('Haiku');

    stop.resolve();
    await vi.waitFor(() => {
      const route = routerStore.get();
      expect(route.screen === 'workflow' && route.execution.kind).toBe('at-rest');
    });
    await flushEffects();
    // The same review state at rest names the same crew.
    expect(crew()).toEqual(live);
    ui.unmount();
  });

  it('says Apply is writing and queues home behind it on a bare Enter', async () => {
    const ready = readyRun();
    routerStore.init({
      screen: 'workflow',
      run: { ...ready, status: { kind: 'running' } },
      execution: { kind: 'at-rest' },
    });
    holdApply();

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('* Review -> * Apply');
    expect(frame).toContain('Applying to your checkout · 0:00');
    expect(frame).not.toContain('Show diff');

    ui.stdin.write('\r');
    await tick(30);

    expect(routerStore.get().screen).toBe('workflow');
    const queued = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(queued).toContain('Applying to your checkout · Returns home when Apply finishes · 0:00');
    expect(queued).toContain('/ for a command…');
    expect(queued).not.toContain('⏎ for home');
    ui.unmount();
  });

  // Apply saves the closed run before it removes the run workspace and releases the run lock.
  it('drops the Apply wait from the composer in the render that closes the run', async () => {
    const ready = readyRun();
    routerStore.init({
      screen: 'workflow',
      run: { ...ready, status: { kind: 'running' } },
      execution: { kind: 'at-rest' },
    });
    holdApply();

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain(
      '/ for a command · ⏎ for home when Apply finishes…',
    );

    routerStore.updateRun({
      run: {
        ...ready,
        status: { kind: 'closed', as: 'applied' },
        summary: makeSummary({ feature: 'applied at rest', totalTasks: 0 }),
      },
    });
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('Applied to your checkout');
    expect(frame).toContain('/ for a command…');
    expect(frame).not.toContain('⏎ for home');
    expect(frame).not.toContain('when Apply finishes');
    expect(frame).not.toContain('Applying to your checkout');
    ui.unmount();
  });

  it.each([
    ['home', 'Returns home when Apply finishes'],
    ['quit', 'Quits when Apply finishes'],
  ] as const)(
    'keeps a queued %s on the byline in the render that closes the run',
    async (kind, phrase) => {
      const ready = readyRun();
      routerStore.init({
        screen: 'workflow',
        run: { ...ready, status: { kind: 'running' } },
        execution: { kind: 'at-rest' },
      });
      holdApply();
      departureStore.__testReset({ kind, run: () => {} });

      const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
      await flushEffects();
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain(
        `Applying to your checkout · ${phrase} · 0:00`,
      );

      routerStore.updateRun({
        run: {
          ...ready,
          status: { kind: 'closed', as: 'applied' },
          summary: makeSummary({ feature: 'applied at rest', totalTasks: 0 }),
        },
      });
      await flushEffects();

      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain(
        `Finishing Apply cleanup · ${kind === 'quit' ? 'Quits after cleanup' : 'Returns home after cleanup'} · 0:00`,
      );
      ui.unmount();
    },
  );

  it('goes home at once from a run another process applies, and says that process runs it', async () => {
    const ready = readyRun();
    routerStore.init({
      screen: 'workflow',
      run: { ...ready, status: { kind: 'running' } },
      execution: { kind: 'at-rest' },
    });

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('Running in another terminal');
    expect(frame).toContain('/ for a command…');
    expect(frame).not.toContain('⏎ for home');
    expect(frame).not.toContain('Applying to your checkout');
    expect(frame).not.toContain('when Apply finishes');

    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(routerStore.get().screen).toBe('home');
    });
    ui.unmount();
  });

  it('queues home behind Apply on a typed /home, says so and no longer offers esc home', async () => {
    const ready = readyRun();
    routerStore.init({
      screen: 'workflow',
      run: { ...ready, status: { kind: 'running' } },
      execution: { kind: 'at-rest' },
    });
    holdApply();
    function ScreenWithCommands() {
      const model = useRuntimeCommands({ exit: () => {}, phase: 'complete' });
      return (
        <WorkflowScreen
          commands={model.commands}
          onRuntimeCommand={(raw, sentBy) => model.handleRuntimeCommand(raw, 'workflow', sentBy)}
        />
      );
    }

    const ui = renderFeature(<ScreenWithCommands />);
    await flushEffects();
    const before = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(before).toContain('/ for a command · ⏎ for home when Apply finishes…');
    expect(before).toContain('esc home');
    ui.stdin.write('/home');
    await tick(20);
    ui.stdin.write('\r');
    await tick(30);

    expect(routerStore.get().screen).toBe('workflow');
    const queued = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(queued).toContain('Applying to your checkout · Returns home when Apply finishes · 0:00');
    expect(queued).not.toContain('esc home');
    ui.unmount();
  });

  it('promises neither Esc nor Enter for home once a quit waits behind Apply', async () => {
    const ready = readyRun();
    routerStore.init({
      screen: 'workflow',
      run: { ...ready, status: { kind: 'running' } },
      execution: { kind: 'at-rest' },
    });
    holdApply();
    departureStore.__testReset({ kind: 'quit', run: () => {} });

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('Applying to your checkout · Quits when Apply finishes · 0:00');
    expect(frame).toContain('/ for a command…');
    expect(frame).not.toContain('for home');
    expect(frame).not.toContain('esc home');
    ui.unmount();
  });

  it('fits the at-rest byline inside the row past its mark slot', async () => {
    terminalSizeStore.__testReset({ cols: 60, rows: 18, isSmall: true });
    readyRun(true);

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
    await flushEffects();
    const lines = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
    expect(lines.at(-1)?.trim()).toBe('Pick Apply as is, Show diff or Discard');
    ui.unmount();
  });

  it('takes no result-menu keys while an overlay owns the keyboard', async () => {
    readyRun();
    const onRuntimeCommand = vi.fn();
    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} />);
    await flushEffects();
    overlayStore.open('help');
    await flushEffects();

    ui.stdin.write('\r');
    await tick(30);

    expect(onRuntimeCommand).not.toHaveBeenCalled();
    ui.unmount();
  });

  it('reserves the height of the override confirmation it paints', async () => {
    terminalSizeStore.__testReset({ cols: 60, rows: 40 });
    const findings = Array.from(
      { length: 8 },
      (_, index) => `Open finding ${index + 1} needs a fix`,
    );
    readyRun(true, findings);

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />, {
      cols: 60,
      rows: 40,
    });
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('Apply with 8 open findings?');
    expect(frame).toContain('Open finding 8 needs a fix');
    expect(frame).toMatch(/Back {2,}return to the result menu/);
    expect(frame).toContain('tab type a command');
    ui.unmount();
  });

  it('starts the confirmation with its findings after the planner gave the note', async () => {
    terminalSizeStore.__testReset({ cols: 60, rows: 40 });
    const findings = Array.from(
      { length: 8 },
      (_, index) => `Open finding ${index + 1} needs a fix`,
    );
    readyRun(true, findings, 'Kept as designed.');

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />, {
      cols: 60,
      rows: 40,
    });
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();

    const rows = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
    const title = rows.findIndex((row) => row.includes('Apply with 8 open findings?'));
    expect(title).toBeGreaterThan(-1);
    expect(rows.slice(title).join('\n')).not.toContain("Planner's note:");
    for (const [index, finding] of findings.entries()) {
      expect(rows[title + 1 + index]).toContain(`- ${finding}`);
    }
    expect(rows.join('\n')).not.toContain('more open finding');
    ui.unmount();
  });

  it.each([
    { rows: 13, title: true, legend: true },
    { rows: 12, title: true, legend: true },
    { rows: 11, title: true, legend: false },
    { rows: 10, title: true, legend: true },
    { rows: 9, title: true, legend: false },
  ])(
    'keeps both actions of the confirmation at $rows rows, with no row painted over another',
    async ({ rows, title, legend }) => {
      terminalSizeStore.__testReset({ cols: 80, rows });
      const note = Array.from({ length: 200 }, (_, index) => `word${index}`).join(' ');
      const findings = Array.from(
        { length: 8 },
        (_, index) => `Open finding ${index + 1} needs a fix`,
      );
      readyRun(true, findings, note);

      const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />, {
        cols: 80,
        rows,
      });
      await flushEffects();
      ui.stdin.write('\r');
      await flushEffects();

      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toMatch(/Apply as is {2,}write the changes; these findings stay open\s*\|?\n/);
      expect(frame).toMatch(/Back {2,}return to the result menu\s*\|?\n/);
      expect(frame.includes('Apply with 8 open findings?')).toBe(title);
      expect(frame.includes('tab type a command')).toBe(legend);
      expect(frame).not.toMatch(/stay open\S/);
      ui.unmount();
    },
  );

  it('reads findings and returns to both actions in the shortest confirmation', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 10 });
    readyRun(
      true,
      Array.from({ length: 6 }, (_, index) => `Open finding ${index + 1} needs a fix`),
    );
    const onRuntimeCommand = vi.fn();
    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} />, {
      cols: 80,
      rows: 10,
    });
    onTestFinished(() => ui.unmount());
    const frame = () => stripAnsiStyles(ui.lastFrame());
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    expect(frame()).toContain('+6 detail lines · pgdn details');
    expect(frame()).not.toContain('pgup actions');

    ui.stdin.write('\x1b[6~');
    await flushEffects();
    expect(frame()).toContain('- Open finding 1 needs a fix');
    expect(frame()).toContain('tab to type a command…');
    expect(frame()).toContain('pgup actions');
    expect(frame()).toContain('pgdn details');
    ui.stdin.write('\r');
    await flushEffects();
    expect(onRuntimeCommand).not.toHaveBeenCalled();

    for (let page = 0; page < 6 && !frame().includes('Open finding 6 needs a fix'); page++) {
      ui.stdin.write('\x1b[6~');
      await flushEffects();
    }
    expect(frame()).toContain('Open finding 6 needs a fix');
    expect(frame()).toContain('pgup actions');
    expect(frame()).not.toContain('pgdn details');

    ui.stdin.write('\x1b[5~');
    await flushEffects();
    expect(frame()).toMatch(/Apply as is {2,}write the changes/);
    expect(frame()).toMatch(/Back {2,}return to the result menu/);
  });

  it.each([14, 13, 12, 11])(
    'keeps the three rows of the result menu whole at %i rows',
    async (rows) => {
      terminalSizeStore.__testReset({ cols: 80, rows });
      readyRun(true, ['Open finding 1 needs a fix']);

      const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />, {
        cols: 80,
        rows,
      });
      await flushEffects();

      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toMatch(/Apply as is {2,}write the changes with the open findings; asks once/);
      expect(frame).toMatch(/Show diff {2,}open the run’s changes as a patch/);
      expect(frame).toMatch(/Discard {2,}close the run; save its changes in run\.patch/);
      ui.unmount();
    },
  );

  it.each([
    { cols: 80, rows: 11 },
    { cols: 80, rows: 10 },
    { cols: 80, rows: 9 },
    { cols: 60, rows: 12 },
    { cols: 60, rows: 10 },
    { cols: 40, rows: 12 },
    { cols: 40, rows: 10 },
  ])(
    'shows the row Enter acts on at $cols x $rows, and Enter runs that row',
    async ({ cols, rows }) => {
      terminalSizeStore.__testReset({ cols, rows, isSmall: cols < 80 });
      readyRun(true, ['Open finding 1 needs a fix']);
      const onRuntimeCommand = vi.fn();
      const ui = renderFeature(
        <WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} />,
        { cols, rows },
      );
      await flushEffects();
      const frame = () => stripAnsiStyles(ui.lastFrame() ?? '');

      expect(frame()).toMatch(/\| Apply as is\b/);
      ui.stdin.write('\u001B[B');
      await flushEffects();
      expect(frame()).toMatch(/\| Show diff\b/);
      ui.stdin.write('\u001B[B');
      await flushEffects();
      expect(frame()).toMatch(/\| Discard\b/);
      ui.stdin.write('\r');
      await flushEffects();
      expect(onRuntimeCommand).toHaveBeenCalledWith('/run reject confirm', 'row');
      ui.unmount();
    },
  );

  it('runs no row of the result menu at 80 x 6, and the composer still runs a command', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 6 });
    readyRun(
      true,
      Array.from({ length: 6 }, (_, index) => `Open finding ${index + 1} needs a fix`),
    );
    const onRuntimeCommand = vi.fn();
    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} />, {
      cols: 80,
      rows: 6,
    });
    await flushEffects();

    for (const key of ['\u001B[B', '\u001B[B', '\r']) {
      ui.stdin.write(key);
      await flushEffects();
    }
    expect(onRuntimeCommand).not.toHaveBeenCalled();

    for (const key of ['\t', ...'/settings', '\r']) {
      ui.stdin.write(key);
      await flushEffects();
    }
    await vi.waitFor(() => expect(onRuntimeCommand).toHaveBeenCalledWith('/settings'));
    ui.unmount();
  });

  it('leaves for home on Esc at 80 x 6, with no row of the result menu in view', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 6 });
    readyRun(true, ['Open finding 1 needs a fix']);
    const ui = renderFeature(
      <AppKeysWith>
        <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />
      </AppKeysWith>,
      { cols: 80, rows: 6 },
    );
    await flushEffects();

    ui.stdin.write('\u001B');
    await vi.waitFor(() => expect(routerStore.get().screen).toBe('home'));
    ui.unmount();
  });

  it('runs no row of the confirmation when a resize to 80 x 6 takes the rows from view', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 24 });
    readyRun(
      true,
      Array.from({ length: 6 }, (_, index) => `Open finding ${index + 1} needs a fix`),
    );
    const onRuntimeCommand = vi.fn();
    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} />, {
      cols: 80,
      rows: 24,
    });
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('pick Apply as is or Back');

    terminalSizeStore.__testReset({ cols: 80, rows: 6 });
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    expect(onRuntimeCommand).not.toHaveBeenCalled();
    ui.unmount();
  });

  it('names the two rows of the confirmation on the byline, and the menu rows after Back', async () => {
    readyRun(true, ['Open finding 1 needs a fix'], 'Kept as designed.');

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />, {
      cols: 120,
      rows: 40,
    });
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain(
      'Ready to apply as is · pick Apply as is, Show diff or Discard',
    );

    ui.stdin.write('\r');
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('Ready to apply as is · pick Apply as is or Back');
    expect(frame).not.toContain('Show diff or Discard');

    ui.stdin.write('\x1b[B');
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain(
      'Ready to apply as is · pick Apply as is, Show diff or Discard',
    );
    ui.unmount();
  });

  it('resets confirmation when the menu closes or the ready session changes', async () => {
    const record = readyRun(true);
    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Apply with 1 open finding?');

    routerStore.init({
      screen: 'workflow',
      run: { ...record, ref: { ...record.ref, sessionId: 'another-ready-session' } },
      execution: { kind: 'at-rest' },
    });
    await flushEffects();
    await tick(30);
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('open findings; asks once');
    ui.stdin.write('\r');
    await tick(30);
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Apply with 1 open finding?');

    overlayStore.open('stop-sheet');
    await flushEffects();
    overlayStore.close();
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('open findings; asks once');
    ui.unmount();
  });

  it('leaves the keys in the composer when a ready run opens over its saved draft', async () => {
    const record = readyRun();
    saveSessionDraft(record.ref, createDraftDocument('also fix the typo'));
    flushSessionDrafts();
    const onRuntimeCommand = vi.fn();

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} />);
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('also fix the typo');
    expect(frame).toContain('tab back to the actions');
    expect(frame).not.toContain(`${listRowLead('active')}Apply`);

    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(feedbackStore.get().message).toBe(COMMANDS_ONLY_NOTICE);
    });
    expect(onRuntimeCommand).not.toHaveBeenCalled();
    ui.unmount();
  });

  // The store still holds the words of the screen before this one when the run opens.
  it('gives the result menu the keys over an empty composer, whatever draft the last screen left', async () => {
    readyRun();
    composerLiveStore.setDraft(createDraftDocument('words typed at home'));
    const onRuntimeCommand = vi.fn();

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} />);
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain(`${listRowLead('active')}Apply`);

    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(onRuntimeCommand).toHaveBeenCalledWith('/run accept', 'row');
    });
    ui.unmount();
  });

  it('claims nothing about an empty line when it refuses a letter over the result menu', async () => {
    readyRun();

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
    await flushEffects();
    ui.stdin.write('\t');
    await flushEffects();
    ui.stdin.write('z');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Only /commands here');
    });
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('goes home');
    ui.unmount();
  });

  it('moves focus to the composer with Tab, and an empty Enter there hands it back to the menu', async () => {
    readyRun();
    const onRuntimeCommand = vi.fn();

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} />);
    await flushEffects();
    ui.stdin.write('\t');
    await flushEffects();
    ui.stdin.write('z');
    await flushEffects();
    expect(feedbackStore.get().message).toBe(COMMANDS_ONLY_NOTICE);

    ui.stdin.write('\r');
    await flushEffects();
    expect(onRuntimeCommand).not.toHaveBeenCalled();
    expect(runWorkflow).not.toHaveBeenCalled();

    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(onRuntimeCommand).toHaveBeenCalledWith('/run accept', 'row');
    });
    ui.unmount();
  });

  it('asks once before applying a run accepted as is', async () => {
    readyRun(true);
    const commands = workflowCommands(
      makeCtx({
        acceptRun: async (confirm) =>
          confirm ? { status: 'applied', files: ['src/form.ts'] } : { status: 'confirm-override' },
        setFeedbackMessage: feedbackStore.setInfo,
        setFeedbackError: feedbackStore.setError,
      }),
    );
    const onRuntimeCommand = vi.fn((raw: string) =>
      runCommandInTest({ commands, raw, screen: 'workflow', onError: feedbackStore.setError }),
    );

    const ui = renderFeature(
      <WorkflowScreen commands={commands} onRuntimeCommand={onRuntimeCommand} />,
    );
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Ready to apply as is');
    ui.stdin.write('\r');
    await flushEffects();
    expect(onRuntimeCommand).not.toHaveBeenCalled();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('missing null check');
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(onRuntimeCommand).toHaveBeenCalledWith('/run accept confirm', 'row');
      expect(feedbackStore.get()).toEqual({
        message: 'Applied 1 file to your checkout.',
        severity: 'info',
      });
    });
    ui.unmount();
  });

  it('names the red check of a run accepted as is first, on the result menu and in its confirmation', async () => {
    openRun({
      status: { kind: 'ready-to-apply', override: true },
      summary: makeSummary({ changedFiles: ['src/form.ts', 'src/form.test.ts'] }),
      hydration: {
        kind: 'loaded',
        state: makeWorkflowState({
          phase: 'complete',
          reviewStatus: 'failed',
          workspace: {
            kind: 'worktree',
            path: join(projectDir, 'run-workspace'),
            base: { snapshotId: 'workspace-base', head: null },
          },
          acceptedAsIs: {
            at: '2026-09-14T00:00:00.000Z',
            findings: [],
            redChecks: [{ id: 'V1', command: 'npm test', lastLine: 'Error: 2 specs failed' }],
          },
        }),
      },
    });
    const onRuntimeCommand = vi.fn();

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} />, {
      cols: 120,
      rows: 40,
    });
    const frame = () => stripAnsiStyles(ui.lastFrame() ?? '');
    await flushEffects();
    await vi.waitFor(() =>
      expect(frame()).toContain('Ready to apply as is · 1 red check · 2 files changed'),
    );
    expect(frame()).toMatch(/Apply as is {2,}write the changes with the red checks; asks once/);
    expect(frame()).not.toContain('open finding');

    ui.stdin.write('\r');
    await vi.waitFor(() => expect(frame()).toContain('Apply with 1 red check?'));
    const rows = frame().split('\n');
    const title = rows.findIndex((row) => row.includes('Apply with 1 red check?'));
    expect(rows[title + 1]).toContain('- V1 failed · npm test · Error: 2 specs failed');
    expect(rows[title + 2]).toMatch(/Apply as is {2,}write the changes; the red checks stay red/);
    expect(onRuntimeCommand).not.toHaveBeenCalled();
    ui.unmount();
  });

  it('hides the result panel while the command list is open and restores it on Escape', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    readyRun(true, [
      'The invoice approval flow still needs to show which customer authorized payment for the annual subscription.',
    ]);
    const ui = renderFeature(<HaltWithAppCommands deps={workflowDeps} />, { cols: 120, rows: 40 });
    const frame = () => stripAnsiStyles(ui.lastFrame() ?? '');
    await vi.waitFor(() => expect(frame()).toContain('Show diff'));
    ui.stdin.write('\r');
    await vi.waitFor(() => expect(frame()).toContain('annual subscription.'));
    for (const key of '/sk') {
      ui.stdin.write(key);
      await flushEffects();
    }
    await vi.waitFor(() => expect(frame()).toContain('/skills'));
    expect(frame()).not.toContain('annual subscription.');
    ui.stdin.write('\u001b');
    await vi.waitFor(() => expect(frame()).toContain('annual subscription.'));
    ui.unmount();
  });

  it('runs a slash command typed while the result menu holds the keys, never Apply', async () => {
    readyRun();
    const onRuntimeCommand = vi.fn();
    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} />);
    await flushEffects();

    ui.stdin.write('/settings');
    await flushEffects();
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(onRuntimeCommand).toHaveBeenCalledWith('/settings');
    });
    expect(onRuntimeCommand).not.toHaveBeenCalledWith('/run accept', 'row');
    ui.unmount();
  });

  it('gives the composer each key of a slash command typed one by one over the result menu', async () => {
    readyRun();
    const onRuntimeCommand = vi.fn();
    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} />);
    await flushEffects();

    for (const key of '/settings') {
      ui.stdin.write(key);
      await flushEffects();
    }
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('/settings');
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(onRuntimeCommand).toHaveBeenCalledWith('/settings');
    });
    expect(onRuntimeCommand).not.toHaveBeenCalledWith('/run accept', 'row');
    ui.unmount();
  });

  it('does not confirm the result menu on an Enter read in the same stdin dispatch as the slash', async () => {
    readyRun();
    const onRuntimeCommand = vi.fn();
    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} />,
      DEFAULT_RENDER_VIEWPORT,
      { inputTurns: false },
    );
    await flushEffects();

    ui.stdin.write('/');
    ui.stdin.write('\r');
    await flushEffects();
    await tick(30);
    ui.stdin.write('\b');
    await flushEffects();

    expect(onRuntimeCommand).not.toHaveBeenCalled();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('tab back to the actions');
    ui.unmount();
  });

  it('runs a slash command typed over Apply as is without asking to apply', async () => {
    readyRun(true);
    const onRuntimeCommand = vi.fn();
    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} />);
    await flushEffects();

    ui.stdin.write('/settings');
    await flushEffects();
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(onRuntimeCommand).toHaveBeenCalledWith('/settings');
    });
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('Apply with 1 open finding?');
    expect(onRuntimeCommand).not.toHaveBeenCalledWith('/run accept confirm', 'row');
    ui.unmount();
  });

  it('runs only the slash command typed over the stop sheet above the result menu, never Apply', async () => {
    readyRun();
    const onRuntimeCommand = vi.fn();
    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} />);
    await flushEffects();
    overlayStore.open('stop-sheet');
    await flushEffects();

    for (const key of '/settings') {
      ui.stdin.write(key);
      await flushEffects();
    }
    await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(onRuntimeCommand).toHaveBeenCalledWith('/settings');
    });
    await flushEffects();
    expect(onRuntimeCommand.mock.calls).toEqual([['/settings']]);
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('tab back to the actions');
    ui.unmount();
  });

  it('names the result menu in the placeholder while it holds the keys, and the composer after Tab', async () => {
    readyRun();
    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
    await flushEffects();
    const menuFocused = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(menuFocused).toContain('Choose an action above, or tab to type a command…');
    expect(menuFocused).not.toContain('tab for the result menu');

    ui.stdin.write('\t');
    await flushEffects();
    const composerFocused = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(composerFocused).toContain('/ for a command · tab for the result menu…');
    expect(composerFocused).not.toContain('Choose an action above');
    ui.unmount();
  });

  it('takes only commands on a closed run and paints its summary at the transcript tail', async () => {
    closedRun('complete');

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('Needs attention  no briefs');
    expect(frame).toContain('Review   final review not run');
    expect(frame).not.toContain('0 briefs');
    expect(frame).toContain('Session  at-rest-session');

    ui.stdin.write('z');
    await flushEffects();
    expect(feedbackStore.get().message).toBe(COMMANDS_ONLY_NOTICE);
    ui.unmount();
  });

  it('flips the byline when the run record says the run was accepted', async () => {
    const record = closedRun('complete');

    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} />);
    await flushEffects();
    const before = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(before).toContain('esc home');
    expect(before).not.toContain('/run accept');
    expect(before).not.toContain('Accepted');

    routerStore.updateRun({ run: { ...record, checkpoint: { kind: 'accepted' } } });
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('Accepted · nothing left to do');
    expect(frame).not.toContain('/run accept');
    ui.unmount();
  });
});

describe('WorkflowScreen stating a silent seat', () => {
  let projectDir = '';
  const brief = taskId('T001');
  const call = {
    phase: 'implementing',
    taskId: brief,
    callId: 'silent-call',
    role: 'implementer',
    backendKind: 'cli',
    runnerName: 'opencode',
    model: 'silent-model',
    attempt: 1,
  } as const;

  beforeEach(() => {
    resetAllStores();
    projectDir = createTempDir('workflow-silent-seat');
    runWorkflow.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetAllStores();
    if (projectDir) cleanupTempDir(projectDir);
  });

  // Only the clocks are faked: React still paints on setImmediate, so a flush paints and a second
  // passes only when the test advances it.
  it('states the silence in the block, and on the byline once the block stands down', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(FIXED_TS);
    configStore.__testReset({ config: makeConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    navigatePreparedWorkflow(projectDir, 'silent seat');
    runWorkflow.mockImplementation(async (opts) => {
      publishEvent(opts, {
        type: 'workflow_started',
        ts: FIXED_TS - 400_000,
        phase: 'implementing',
        feature: 'silent seat',
      });
      publishEvent(opts, {
        type: 'task_started',
        ts: FIXED_TS - 390_000,
        phase: 'implementing',
        taskId: brief,
        title: 'Silent brief',
        index: 0,
        total: 1,
        file: 'src/a.ts',
        action: 'modify',
        tool: 'opencode',
        model: 'silent-model',
      });
      publishEvent(opts, {
        type: 'runner_call_started',
        ts: FIXED_TS - 310_000,
        ...call,
        sequence: 0,
      });
      publishEvent(opts, {
        type: 'runner_call_stalled',
        ts: FIXED_TS - 10_000,
        ...call,
        sequence: 1,
        silentMs: 300_000,
      });
      return pendingWorkflow();
    });

    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
      { cols: 120, rows: 40 },
    );
    await flushEffects();

    const beside = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(beside).toContain('No output for 5:10 · tools report when done');
    expect(beside).toContain('Implementing…');
    expect(beside.match(/No output for/g)).toHaveLength(1);
    expect(beside).not.toContain('silent 5m');

    vi.advanceTimersByTime(3_000);
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain(
      'No output for 5:13 · tools report when done',
    );

    overlayStore.open('stop-sheet');
    await flushEffects();

    const menuOpen = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(menuOpen).toContain('Stop options');
    expect(menuOpen.match(/No output for 5:13/g)).toHaveLength(1);
    expect(menuOpen).toContain('No output for 5:13 · tools report when done');

    vi.advanceTimersByTime(2_000);
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('No output for 5:15');

    ui.unmount();
  });
});

describe('WorkflowScreen when the final review passes', () => {
  let projectDir = '';

  beforeEach(() => {
    resetAllStores();
    projectDir = createTempDir('workflow-review-passed');
    runWorkflow.mockReset();
  });

  afterEach(() => {
    resetAllStores();
    if (projectDir) cleanupTempDir(projectDir);
  });

  // The engine tears the run down between its passing review and the at-rest hand-off. The run is
  // ready to apply then, not done, so no header of that window reads done.
  it('keeps the stages on the header until the ready run opens its result menu', async () => {
    configStore.__testReset({ config: makeConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    navigatePreparedWorkflow(projectDir, 'ready run');
    const brief = taskId('T001');
    let finishTeardown = () => {};
    const teardown = new Promise<void>((resolve) => {
      finishTeardown = resolve;
    });
    runWorkflow.mockImplementation(async (opts) => {
      publishEvent(opts, {
        type: 'workflow_started',
        ts: FIXED_TS,
        phase: 'implementing',
        feature: 'ready run',
      });
      publishEvent(opts, {
        type: 'tasks_planned',
        ts: FIXED_TS + 1,
        phase: 'implementing',
        total: 1,
        tasks: [{ id: brief, title: 'Ready brief', index: 0, file: 'src/a.ts', action: 'modify' }],
      });
      publishEvent(opts, {
        type: 'task_started',
        ts: FIXED_TS + 2,
        phase: 'implementing',
        taskId: brief,
        title: 'Ready brief',
        index: 0,
        total: 1,
        file: 'src/a.ts',
        action: 'modify',
        tool: 'opencode',
        model: 'ready-model',
      });
      publishEvent(opts, {
        type: 'task_completed',
        ts: FIXED_TS + 3,
        phase: 'implementing',
        taskId: brief,
        title: 'Ready brief',
        method: 'local',
        retries: 0,
        duration: 1_000,
        tool: 'opencode',
        model: 'ready-model',
      });
      publishEvent(opts, {
        type: 'workflow_complete',
        ts: FIXED_TS + 4,
        phase: 'complete',
        review: 'passed',
        completedTasks: 1,
      });
      await teardown;
      saveState(
        opts.prepared.session.ref,
        makeWorkflowState({
          phase: 'complete',
          reviewStatus: 'passed',
          tasks: [makeTask({ id: 'T001', title: 'Ready brief', status: 'done' })],
          workspace: {
            kind: 'worktree',
            path: join(projectDir, 'run-workspace'),
            base: { snapshotId: 'workspace-base', head: null },
          },
        }),
      );
      return makeSummary({ feature: 'ready run', totalTasks: 1, completedByLocal: 1 });
    });

    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
      { cols: 120, rows: 40 },
    );
    const header = (frame: string) => stripAnsiStyles(frame).split('\n')[0] ?? '';
    const done = glyph('stageDone');
    await vi.waitFor(() => {
      expect(runViewStore.get().phase).toBe('complete');
    });
    await flushEffects();

    const live = header(ui.lastFrame());
    for (const stage of ['Plan', 'Build', 'Review']) expect(live).toContain(`${done} ${stage}`);
    expect(live).not.toContain('done');
    expect(live).not.toContain('Apply');
    const route = routerStore.get();
    expect(route.screen === 'workflow' && route.execution.kind).toBe('local');

    finishTeardown();
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).toContain('Ready to apply');
    });
    const rail = live.trim().split('  ')[0] ?? '';
    expect(header(ui.lastFrame())).toContain(
      `${rail}${railConnectorString()}${glyph('stagePending')} Apply`,
    );
    for (const frame of ui.frames) expect(header(frame)).not.toContain('done');
    ui.unmount();
  });

  it('names the crew that built the run once it is ready to apply, not the crew saved since', async () => {
    configStore.__testReset({ config: sonnetBuildConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    navigatePreparedWorkflow(projectDir, 'ready run');
    runWorkflow.mockImplementation(async (opts) => {
      const state = makeWorkflowState({
        phase: 'complete',
        reviewStatus: 'passed',
        workspace: {
          kind: 'worktree',
          path: join(projectDir, 'run-workspace'),
          base: { snapshotId: 'workspace-base', head: null },
        },
      });
      saveState(opts.prepared.session.ref, state);
      const summary = builtOnOtherCrew();
      saveFinalSession({
        ...opts.prepared.session.ref,
        feature: 'ready run',
        startTime: FIXED_TS,
        summary,
        state,
      });
      return summary;
    });

    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
      { cols: 120, rows: 40 },
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).toContain('Ready to apply');
    });
    const header = stripAnsiStyles(ui.lastFrame()).split('\n')[0] ?? '';
    expect(header).toContain(`BUILD Haiku 5.5${arrowSep()}Google Antigravity CLI`);
    expect(header).not.toContain('Sonnet');
    ui.unmount();
  });

  it('says Apply is writing while Re-run Apply writes live after an Apply halt', async () => {
    configStore.__testReset({ config: makeConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    navigatePreparedWorkflow(projectDir, 'live apply');
    const apply = Promise.withResolvers<void>();
    onTestFinished(async () => {
      apply.resolve();
      await activeApply();
    });
    runWorkflow.mockImplementation(async (opts) => {
      publishEvent(opts, {
        type: 'workflow_resumed',
        ts: FIXED_TS,
        phase: 'complete',
        inProcess: true,
      });
      await trackActiveApply(apply.promise);
      return makeSummary({ feature: 'live apply' });
    });

    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
      { cols: 120, rows: 40 },
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).toContain('Applying to your checkout · 0:00');
    });
    const frame = stripAnsiStyles(ui.lastFrame());
    expect(frame).toContain('/ for a command · ⏎ for home when Apply finishes…');
    expect(frame).toContain('esc home');
    expect(frame).not.toContain('esc stop options');
    const route = routerStore.get();
    expect(route.screen === 'workflow' && route.execution.kind).toBe('local');

    apply.resolve();
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).not.toContain('Applying to your checkout');
    });
    ui.unmount();
  });
});

describe('WorkflowScreen when a menu opens over a draft', () => {
  const DRAFT = 'also fix the typo';
  let projectDir = '';

  beforeEach(() => {
    resetAllStores();
    projectDir = createTempDir('workflow-menu-over-draft');
    configStore.__testReset({ config: makeConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    runWorkflow.mockReset();
    navigatePreparedWorkflow(projectDir, 'ready run');
  });

  afterEach(() => {
    resetAllStores();
    if (projectDir) cleanupTempDir(projectDir);
  });

  // The run holds while the test types, then saves the state whose menu opens.
  async function typeDraftDuringRun(end: Parameters<typeof saveState>[1]) {
    const hold = Promise.withResolvers<void>();
    runWorkflow.mockImplementation(async (opts) => {
      publishEvent(opts, {
        type: 'workflow_started',
        ts: FIXED_TS,
        phase: 'implementing',
        feature: 'ready run',
      });
      await hold.promise;
      saveState(opts.prepared.session.ref, end);
      return makeSummary({ feature: 'ready run', totalTasks: 1, completedByLocal: 1 });
    });
    const onRuntimeCommand = vi.fn();
    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} deps={workflowDeps} />,
      { cols: 120, rows: 40 },
    );
    await vi.waitFor(() => {
      expect(runViewStore.get().phase).toBe('implementing');
    });
    await flushEffects();
    ui.stdin.write(DRAFT);
    await vi.waitFor(() => {
      expect(composerLiveStore.get().text).toBe(DRAFT);
    });
    await flushEffects();
    const framesBefore = ui.frames.length;
    const firstFrameWith = (words: string) =>
      ui.frames
        .slice(framesBefore)
        .map((frame) => stripAnsiStyles(frame))
        .find((frame) => frame.includes(words));
    return { ui, onRuntimeCommand, release: hold.resolve, firstFrameWith };
  }

  async function typeLetters(ui: ReturnType<typeof renderFeature>, letters: string) {
    const before = composerLiveStore.get().text;
    for (const letter of letters) {
      ui.stdin.write(letter);
      await flushEffects();
    }
    await vi.waitFor(() => {
      expect(composerLiveStore.get().text).toBe(`${before}${letters}`);
    });
  }

  it('paints the result menu without the keys and keeps every key in the draft', async () => {
    const { ui, onRuntimeCommand, release, firstFrameWith } = await typeDraftDuringRun(
      makeWorkflowState({
        phase: 'complete',
        reviewStatus: 'passed',
        tasks: [makeTask({ id: 'T001', title: 'Ready brief', status: 'done' })],
        workspace: {
          kind: 'worktree',
          path: join(projectDir, 'run-workspace'),
          base: { snapshotId: 'workspace-base', head: null },
        },
      }),
    );

    release();
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).toContain('Ready to apply');
    });
    const first = firstFrameWith('Ready to apply');
    expect(first).toContain('tab back to the actions');
    expect(first).not.toContain(`${listRowLead('active')}Apply`);

    await typeLetters(ui, ' in the second helper');
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(feedbackStore.get().message).toBe(COMMANDS_ONLY_NOTICE);
    });
    expect(onRuntimeCommand).not.toHaveBeenCalled();
    expect(composerLiveStore.get().text).toBe(`${DRAFT} in the second helper`);

    ui.stdin.write('\t');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).toContain(`${listRowLead('active')}Apply`);
    });
    ui.unmount();
  });

  it('paints a recovery menu without the keys and keeps its row letters in the draft', async () => {
    const issue = makeRecoveryIssue({
      reason: 'runner-usage-limit',
      phase: 'implementing',
      facts: { tool: 'OpenCode CLI', cause: 'balance' },
      availableActions: ['retry-same-worker', 'skip-current-task', 'end-run'],
      recommendedAction: 'retry-same-worker',
    });
    const { ui, release, firstFrameWith } = await typeDraftDuringRun(
      makeWorkflowState({
        phase: 'implementing',
        tasks: [makeTask({ id: 'T001', title: 'Ready brief', status: 'pending' })],
        pendingRecovery: issue,
      }),
    );
    const route = routerStore.get();
    if (route.screen !== 'workflow') throw new Error('The run left the workflow screen.');

    release();
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).toContain('Try again');
    });
    const first = firstFrameWith('Try again');
    expect(first).toContain('tab back to the actions');
    expect(first).not.toContain(`${listRowLead('active')}r`);

    await typeLetters(ui, ' second and more');
    expect(runWorkflow).toHaveBeenCalledTimes(1);
    expect(loadState(route.run.ref)?.pendingRecovery?.id).toBe(issue.id);
    expect(stripAnsiStyles(ui.lastFrame())).toContain('Try again');
    ui.unmount();
  });

  function LiveRunWithAppKeys() {
    const phase = runViewStore.use((state) => state.phase);
    const { commands, handleRuntimeCommand } = useRuntimeCommands({
      exit: () => undefined,
      phase,
      createContext: () => makeCtx(),
    });
    return (
      <AppKeysWith>
        <WorkflowScreen
          commands={commands}
          onRuntimeCommand={(raw, sentBy) => handleRuntimeCommand(raw, 'workflow', sentBy)}
          deps={workflowDeps}
        />
      </AppKeysWith>
    );
  }

  async function haltLiveRun(end: Parameters<typeof saveState>[1]) {
    const hold = Promise.withResolvers<void>();
    runWorkflow.mockImplementation(async (opts) => {
      publishEvent(opts, {
        type: 'workflow_started',
        ts: FIXED_TS,
        phase: 'implementing',
        feature: 'ready run',
      });
      await hold.promise;
      saveState(opts.prepared.session.ref, end);
      return makeSummary({ feature: 'ready run', totalTasks: 1, completedByLocal: 1 });
    });
    const ui = renderFeature(<LiveRunWithAppKeys />, { cols: 120, rows: 40 });
    await vi.waitFor(() => {
      expect(runViewStore.get().phase).toBe('implementing');
    });
    await flushEffects();
    return { ui, release: hold.resolve };
  }

  it('paints no command list while the recovery menu holds the keys over a slash draft, and one esc opens Stop options', async () => {
    const issue = makeRecoveryIssue({
      reason: 'dependency-blocked',
      phase: 'implementing',
      availableActions: ['skip-current-task', 'end-run'],
      recommendedAction: 'skip-current-task',
    });
    const { ui, release } = await haltLiveRun(
      makeWorkflowState({
        phase: 'implementing',
        tasks: [makeTask({ id: 'T001', title: 'Ready brief', status: 'pending' })],
        pendingRecovery: issue,
      }),
    );

    for (const key of '/scr') {
      ui.stdin.write(key);
      await flushEffects();
    }
    await vi.waitFor(() => {
      expect(completionStore.get().open).toBe(true);
    });
    expect(stripAnsiStyles(ui.lastFrame())).toContain('Scroll conversation');
    for (const _ of '/scr') {
      ui.stdin.write('\b');
      await flushEffects();
    }
    await vi.waitFor(() => {
      expect(composerLiveStore.get().empty).toBe(true);
    });

    release();
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).toContain('Skip brief');
    });
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame())).toContain('↑↓ select · ⏎ confirm');

    composerDraftStore.request('/scr');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).toContain(
        '↑↓ select · ⏎ confirm · tab edit the words',
      );
    });
    expect(composerLiveStore.get().text).toBe('/scr');
    expect(completionStore.get().open).toBe(false);
    expect(stripAnsiStyles(ui.lastFrame())).not.toContain('Scroll conversation');

    ui.stdin.write('\u001B');
    await vi.waitFor(() => {
      expect(overlayStore.get().active).toBe('stop-sheet');
    });
    expect(stripAnsiStyles(ui.lastFrame())).toContain('Stop options');
    ui.unmount();
  });

  it('leaves the keys in the draft when a second question opens on the same halt', async () => {
    const issue = makeRecoveryIssue({
      reason: 'dependency-blocked',
      phase: 'implementing',
      availableActions: ['skip-current-task', 'end-run'],
      recommendedAction: 'skip-current-task',
    });
    const { ui, release } = await haltLiveRun(
      makeWorkflowState({
        phase: 'implementing',
        tasks: [makeTask({ id: 'T001', title: 'Ready brief', status: 'pending' })],
        pendingRecovery: issue,
      }),
    );

    release();
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).toContain('Skip brief');
    });
    expect(stripAnsiStyles(ui.lastFrame())).toContain('Choose an action above…');

    ui.stdin.write('\t');
    await flushEffects();
    await typeLetters(ui, 'use the old name');
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(feedbackStore.get().message).toBe(NO_CORRECTION_MESSAGE);
      expect(composerLiveStore.get().text).toBe('use the old name');
    });
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).toContain(
        'typing goes to the composer · tab back to the actions',
      );
    });
    expect(stripAnsiStyles(ui.lastFrame())).not.toContain(`${listRowLead('active')}s`);

    await typeLetters(ui, ' exactly');
    expect(runWorkflow).toHaveBeenCalledTimes(1);
    ui.unmount();
  });

  it('gives the composer the keys when the same halt asks again after Accept as is refused the words', async () => {
    const issue = buildReviewFailedRecoveryIssue({
      blocking: 1,
      acceptAsIs: true,
      phase: 'final-review',
      createdAt: '2026-09-24T00:00:00.000Z',
    });
    const { ui, release } = await haltLiveRun(
      makeWorkflowState({
        phase: 'final-review',
        reviewStatus: 'failed',
        tasks: [makeTask({ id: 'T001', title: 'Ready brief', status: 'done' })],
        currentTaskIndex: 1,
        pendingRecovery: issue,
      }),
    );

    release();
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).toContain('Accept as is');
    });
    ui.stdin.write('\t');
    await flushEffects();
    await typeLetters(ui, 'the lockfile is generated');
    ui.stdin.write('\t');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).not.toContain('tab back to the actions');
    });
    await flushEffects();
    ui.stdin.write('k');
    await vi.waitFor(() => {
      expect(feedbackStore.get().message).toBe(
        'Accept as is takes no message. Clear the input first.',
      );
    });
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).toContain('tab back to the actions');
    });

    await typeLetters(ui, ' k');
    expect(composerLiveStore.get().text).toBe('the lockfile is generated k');
    expect(runWorkflow).toHaveBeenCalledTimes(1);
    ui.unmount();
  });

  const APPROVE_ROW = 'Approve plan and start the build';

  function holdPlanCard() {
    const reviewPath = join(projectDir, 'plan.md');
    writeFileSync(reviewPath, 'Greet people by name.', 'utf8');
    const hold = Promise.withResolvers<void>();
    const outcomes: ApprovalReviewResult[] = [];
    runWorkflow.mockImplementation(async (opts) => {
      publishEvent(opts, {
        type: 'workflow_started',
        ts: FIXED_TS,
        phase: 'planning',
        feature: 'ready run',
      });
      await hold.promise;
      publishEvent(opts, { type: 'plan_card_opened', ts: FIXED_TS + 1, phase: 'reviewing-plan' });
      outcomes.push(await opts.callbacks.onApprovalNeeded('plan', reviewPath, []));
      return pendingWorkflow();
    });
    return { hold, outcomes };
  }

  // The planner holds while the test types, then the plan card opens over what the composer holds.
  async function openPlanCardAfter(draft: string) {
    const { hold, outcomes } = holdPlanCard();
    const onRuntimeCommand = vi.fn();
    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} deps={workflowDeps} />,
      { cols: 120, rows: 40 },
    );
    await vi.waitFor(() => {
      expect(runViewStore.get().phase).toBe('planning');
    });
    await flushEffects();
    for (const letter of draft) {
      ui.stdin.write(letter);
      await flushEffects();
    }
    await vi.waitFor(() => {
      expect(composerLiveStore.get().text).toBe(draft);
    });
    const framesBefore = ui.frames.length;
    hold.resolve();
    const marker = draft.startsWith('/') ? draft : APPROVE_ROW;
    await vi.waitFor(() => {
      expect(runViewStore.get().phase).toBe('reviewing-plan');
      expect(stripAnsiStyles(ui.lastFrame())).toContain(marker);
    });
    const first = ui.frames
      .slice(framesBefore)
      .map((frame) => stripAnsiStyles(frame))
      .find((frame) => frame.includes(marker));
    return { ui, onRuntimeCommand, outcomes, first: first ?? '' };
  }

  const changeRequest = (text: string) => ({
    approved: false,
    action: 'revise',
    message: { text, displayText: text, images: [], attachedInputs: [] },
  });

  it.each(
    ['no', 'ok', 'edit', DRAFT, 'approve'].flatMap((draft) => [
      { draft, timing: 'before' },
      { draft, timing: 'after' },
    ]),
  )('submits "$draft" $timing the plan card commits', async ({ draft, timing }) => {
    const { hold, outcomes } = holdPlanCard();
    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
      { cols: 120, rows: 40 },
    );
    onTestFinished(ui.unmount);
    const frame = () => stripAnsiStyles(ui.lastFrame() ?? '');
    await vi.waitFor(() => expect(runViewStore.get().phase).toBe('planning'));
    await flushEffects();
    ui.stdin.write(draft);
    await flushEffects();
    expect(composerLiveStore.get().text).toBe(draft);

    const sends: { mode: string; cardPainted: boolean }[] = [];
    const sendEnter = () => {
      sends.push({
        mode: controlsStore.get().inputMode,
        cardPainted: frame().includes(APPROVE_ROW),
      });
      ui.stdin.write('\r');
    };
    if (timing === 'before') {
      const off = controlsStore.subscribe(() => {
        if (controlsStore.get().inputMode !== 'review') return;
        off();
        sendEnter();
      });
      onTestFinished(off);
    }
    hold.resolve();
    if (timing === 'after') {
      await vi.waitFor(() => expect(frame()).toContain(APPROVE_ROW));
      await flushEffects();
      sendEnter();
    }
    await flushEffects();
    expect(sends).toEqual([{ mode: 'review', cardPainted: timing === 'after' }]);
    expect(outcomes).toEqual([draft === 'approve' ? { approved: true } : changeRequest(draft)]);
  });

  it('paints the plan card without the keys and sends the whole draft as a change request', async () => {
    const { ui, outcomes, first } = await openPlanCardAfter(DRAFT);
    expect(first).toContain(`${glyph('prompt')} ${DRAFT}`);
    expect(first).not.toContain(`${listRowLead('active')}Approve plan`);
    expect(first).toContain(
      '⏎ request changes with the typed correction · tab back to the actions',
    );

    await typeLetters(ui, ' in the second helper');
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(outcomes).toEqual([changeRequest(`${DRAFT} in the second helper`)]);
    });
    ui.unmount();
  });

  it.each(['ok', 'end', 'no', 'edit', 'approve it'])(
    'sends a draft "%s" over the plan card as a change request, not as a command',
    async (word) => {
      const { ui, outcomes } = await openPlanCardAfter(word);
      ui.stdin.write('\r');
      await vi.waitFor(() => {
        expect(outcomes).toEqual([changeRequest(word)]);
      });
      ui.unmount();
    },
  );

  it.each(['approve', 'Approve', '  APPROVE  '])(
    'approves the plan on ⏎ when the draft over the waiting plan card is only "%s"',
    async (word) => {
      const { ui, outcomes, first } = await openPlanCardAfter(word);
      expect(first).toContain(`${listRowLead('active')}Approve plan`);
      expect(first).toContain('⏎ confirm · tab back to the actions');
      ui.stdin.write('\r');
      await vi.waitFor(() => {
        expect(outcomes).toEqual([{ approved: true }]);
      });
      ui.unmount();
    },
  );

  it('gives the plan card the keys on tab, and the rows answer ⏎', async () => {
    const { ui, outcomes } = await openPlanCardAfter(DRAFT);
    expect(stripAnsiStyles(ui.lastFrame())).not.toContain(`${listRowLead('active')}Approve plan`);
    ui.stdin.write('\t');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).toContain(`${listRowLead('active')}Approve plan`);
    });
    expect(outcomes).toEqual([]);
    await flushEffects();
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(outcomes).toEqual([{ approved: true }]);
    });
    ui.unmount();
  });

  it('gives the plan card the keys on ⏎ once the draft is deleted', async () => {
    const { ui, outcomes } = await openPlanCardAfter(DRAFT);
    expect(stripAnsiStyles(ui.lastFrame())).not.toContain(`${listRowLead('active')}Approve plan`);
    for (const _ of DRAFT) {
      ui.stdin.write('\b');
      await flushEffects();
    }
    await vi.waitFor(() => {
      expect(composerLiveStore.get().empty).toBe(true);
    });
    expect(stripAnsiStyles(ui.lastFrame())).toContain('tab/⏎ back to the actions');
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).toContain(`${listRowLead('active')}Approve plan`);
    });
    expect(outcomes).toEqual([]);
    ui.unmount();
  });

  it('names tab and ⏎ over a draft of spaces, and ⏎ gives the plan card the keys', async () => {
    const { ui, outcomes, first } = await openPlanCardAfter('   ');
    expect(first).toContain('tab/⏎ back to the actions');
    expect(first).not.toContain(`${listRowLead('active')}Approve plan`);
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).toContain(`${listRowLead('active')}Approve plan`);
    });
    expect(outcomes).toEqual([]);
    ui.unmount();
  });

  it('runs a slash command typed before the plan card opened', async () => {
    const { ui, outcomes, onRuntimeCommand, first } = await openPlanCardAfter('/settings');
    // The command list of the composer takes the rows of the card legend here.
    expect(first).not.toContain(`${listRowLead('active')}Approve plan`);
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(onRuntimeCommand).toHaveBeenCalledWith('/settings');
    });
    expect(outcomes).toEqual([]);
    ui.unmount();
  });

  it('gives the plan card the keys when it opens over an empty composer', async () => {
    const { ui, outcomes, first } = await openPlanCardAfter('');
    expect(first).toContain(`${listRowLead('active')}Approve plan`);
    expect(first).toContain(REVIEW_DOCUMENT_HINTS);
    await flushEffects();
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(outcomes).toEqual([{ approved: true }]);
    });
    ui.unmount();
  });

  // An overlay covers the plan card, then closes, and the card is painted again.
  async function openAndCloseOverlay(
    ui: ReturnType<typeof renderFeature>,
    overlay: Parameters<typeof overlayStore.open>[0],
  ) {
    overlayStore.open(overlay);
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).not.toContain(APPROVE_ROW);
    });
    await flushEffects();
    overlayStore.close();
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).toContain(APPROVE_ROW);
    });
    await flushEffects();
  }

  it.each(['help', 'command-palette', 'settings', 'stop-sheet'] as const)(
    'leaves the keys in the draft when %s closes over the waiting plan card',
    async (overlay) => {
      const { ui, outcomes } = await openPlanCardAfter(DRAFT);
      await openAndCloseOverlay(ui, overlay);
      const frame = stripAnsiStyles(ui.lastFrame());
      expect(frame).toContain(`${glyph('prompt')} ${DRAFT}`);
      // No row of the card is marked, so ⏎ takes none.
      for (const row of ['Approve plan', 'Request changes', 'Edit plan', 'End run']) {
        expect(frame).toContain(`${listRowLead('default')}${row}`);
      }

      ui.stdin.write('\r');
      await vi.waitFor(() => {
        expect(outcomes).toEqual([changeRequest(DRAFT)]);
      });
      ui.unmount();
    },
  );

  it.each(['help', 'command-palette', 'settings'] as const)(
    'keeps a comment typed in the plan card when %s closes over it',
    async (overlay) => {
      const { ui, outcomes } = await openPlanCardAfter('');
      await flushEffects();
      await typeLetters(ui, 'rename the helper');
      await openAndCloseOverlay(ui, overlay);
      expect(composerLiveStore.get().text).toBe('rename the helper');
      expect(stripAnsiStyles(ui.lastFrame())).toContain(`${glyph('prompt')} rename the helper`);

      ui.stdin.write('\r');
      await vi.waitFor(() => {
        expect(outcomes).toEqual([changeRequest('rename the helper')]);
      });
      ui.unmount();
    },
  );

  it('gives the keys back to a plan card that held them when an overlay closes', async () => {
    const { ui, outcomes } = await openPlanCardAfter('');
    await flushEffects();
    await openAndCloseOverlay(ui, 'help');
    expect(stripAnsiStyles(ui.lastFrame())).toContain(`${listRowLead('active')}Approve plan`);

    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(outcomes).toEqual([{ approved: true }]);
    });
    ui.unmount();
  });

  it.each(['help', 'command-palette', 'settings', 'stop-sheet'] as const)(
    'keeps the highlighted row of the plan card when %s closes',
    async (overlay) => {
      const { ui, outcomes } = await openPlanCardAfter('');
      await flushEffects();
      ui.stdin.write('\x1b[B');
      await flushEffects();
      ui.stdin.write('\x1b[B');
      await vi.waitFor(() => {
        expect(stripAnsiStyles(ui.lastFrame())).toContain(`${listRowLead('active')}Edit plan.json`);
      });

      await openAndCloseOverlay(ui, overlay);
      expect(stripAnsiStyles(ui.lastFrame())).toContain(`${listRowLead('active')}Edit plan.json`);
      expect(outcomes).toEqual([]);
      ui.unmount();
    },
  );

  it('starts a new plan card on its first row', async () => {
    const firstPath = join(projectDir, 'first-plan.md');
    const secondPath = join(projectDir, 'second-plan.md');
    writeFileSync(firstPath, 'Greet people by name.', 'utf8');
    writeFileSync(secondPath, 'Greet people by their full name.', 'utf8');
    const outcomes: ApprovalReviewResult[] = [];
    runWorkflow.mockImplementation(async (opts) => {
      publishEvent(opts, {
        type: 'workflow_started',
        ts: FIXED_TS,
        phase: 'reviewing-plan',
        feature: 'ready run',
      });
      outcomes.push(await opts.callbacks.onApprovalNeeded('plan', firstPath, []));
      publishEvent(opts, {
        type: 'planner_text',
        ts: FIXED_TS + 1,
        phase: 'reviewing-plan',
        role: 'planner',
        content: 'plain',
        text: 'Second plan opened',
      });
      outcomes.push(await opts.callbacks.onApprovalNeeded('plan', secondPath, []));
      return pendingWorkflow();
    });
    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
      { cols: 120, rows: 40 },
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).toContain('Greet people by name.');
    });

    await flushEffects();
    ui.stdin.write('\x1b[B');
    await flushEffects();
    ui.stdin.write('\x1b[B');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).toContain(`${listRowLead('active')}Edit plan.json`);
    });

    ui.stdin.write('\x1b[B');
    await flushEffects();
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame())).toContain('Greet people by their full name.');
    });
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame())).toContain(`${listRowLead('active')}Approve plan`);
    expect(stripAnsiStyles(ui.lastFrame())).not.toContain(`${listRowLead('active')}Edit plan.json`);
    expect(outcomes).toEqual([{ approved: false, action: 'end-run' }]);
    ui.unmount();
  });

  it('sends the whole draft as a change request on ctrl+⏎ over the waiting plan card, and stops nothing', async () => {
    const { ui, outcomes } = await openPlanCardAfter(DRAFT);
    ui.stdin.write(CTRL_ENTER);
    await vi.waitFor(() => {
      expect(outcomes).toEqual([changeRequest(DRAFT)]);
    });
    expect(stopStore.get().intent).toBe('none');
    ui.unmount();
  });
});

describe('WorkflowScreen handing a slash command from a live panel to the composer', () => {
  let projectDir = '';
  const brief = taskId('T001');

  beforeEach(() => {
    resetAllStores();
    projectDir = createTempDir('workflow-panel-slash');
    configStore.__testReset({ config: makeConfig(), projectDir });
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    runWorkflow.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetAllStores();
    if (projectDir) cleanupTempDir(projectDir);
  });

  function startBrief(opts: RunWorkflowOptions): void {
    publishEvent(opts, {
      type: 'workflow_started',
      ts: FIXED_TS,
      phase: 'implementing',
      feature: 'panel slash',
    });
    publishEvent(opts, {
      type: 'queue_reader',
      ts: FIXED_TS + 1,
      phase: 'implementing',
      seat: 'build',
      taskId: brief,
      timing: 'starts',
    });
    publishEvent(opts, {
      type: 'task_started',
      ts: FIXED_TS + 2,
      phase: 'implementing',
      taskId: brief,
      title: 'Panel brief',
      index: 0,
      total: 1,
      file: 'src/a.ts',
      action: 'modify',
      tool: 'opencode',
      model: 'panel-model',
    });
  }

  function askPlannerQuestion(
    replies: unknown[],
    questions: readonly ClarificationQuestion[] = [
      {
        id: 'scope',
        type: 'choice',
        text: 'Which module should change?',
        options: ['src/auth.ts', 'src/session.ts'],
        default: 'src/auth.ts',
      },
    ],
  ): void {
    navigatePreparedWorkflow(projectDir, 'panel slash');
    runWorkflow.mockImplementation(async (opts) => {
      publishEvent(opts, {
        type: 'workflow_started',
        ts: FIXED_TS,
        phase: 'researching',
        feature: 'panel slash',
      });
      void opts.callbacks
        .onPlannerReply?.({
          call: 'research',
          text: '',
          questions: [...questions],
          answers: [],
          answered: false,
        })
        .then((reply) => replies.push(reply));
      return pendingWorkflow();
    });
  }

  async function typeSlashSettings(ui: ReturnType<typeof renderFeature>): Promise<void> {
    for (const key of '/settings') {
      ui.stdin.write(key);
      await flushEffects();
    }
    ui.stdin.write('\r');
  }

  const down = '\u001B[B';
  const up = '\u001B[A';

  async function pressKeys(
    ui: ReturnType<typeof renderFeature>,
    keys: readonly string[],
  ): Promise<void> {
    for (const key of keys) {
      ui.stdin.write(key);
      await flushEffects();
    }
  }

  it('runs a slash command typed over the stop sheet and names the sheet in the placeholder', async () => {
    navigatePreparedWorkflow(projectDir, 'panel slash');
    runWorkflow.mockImplementation(async (opts) => {
      startBrief(opts);
      return pendingWorkflow();
    });
    const onRuntimeCommand = vi.fn();
    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} deps={workflowDeps} />,
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Message BUILD on T001');
    });

    overlayStore.open('stop-sheet');
    await flushEffects();
    const sheetOpen = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(sheetOpen).toContain('Stop options');
    expect(sheetOpen).toContain('Choose an action above…');
    expect(sheetOpen).not.toContain('Message BUILD on T001');

    await typeSlashSettings(ui);
    await vi.waitFor(() => {
      expect(onRuntimeCommand).toHaveBeenCalledWith('/settings');
    });
    expect(stopStore.get().intent).toBe('none');
    ui.unmount();
  });

  it.each([
    { cols: 80, rows: 15 },
    { cols: 80, rows: 14 },
    { cols: 80, rows: 12 },
    { cols: 80, rows: 11 },
    { cols: 80, rows: 10 },
    { cols: 80, rows: 9 },
    { cols: 60, rows: 12 },
    { cols: 60, rows: 10 },
    { cols: 40, rows: 12 },
  ])(
    'keeps the row of the stop sheet in view at $cols x $rows, with no row painted over another',
    async ({ cols, rows }) => {
      terminalSizeStore.__testReset({ cols, rows, isSmall: cols < 80 });
      navigatePreparedWorkflow(projectDir, 'panel slash');
      runWorkflow.mockImplementation(async (opts) => {
        startBrief(opts);
        return pendingWorkflow();
      });
      const ui = renderFeature(
        <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
        { cols, rows },
      );
      const frame = () => stripAnsiStyles(ui.lastFrame() ?? '');
      await vi.waitFor(() => expect(frame()).toContain('Message BUILD on T001'));
      overlayStore.open('stop-sheet');
      await flushEffects();

      expect(frame()).toMatch(/\| Stop now\b/);
      expect(frame()).not.toMatch(/tab close\S/);
      ui.stdin.write('\u001B[B');
      await flushEffects();
      expect(frame()).toMatch(/\| Pause after this brief/);
      ui.stdin.write('\u001B[B');
      await flushEffects();
      expect(frame()).toMatch(/\| End run/);
      ui.unmount();
    },
  );

  async function openShortStopSheet(ui: ReturnType<typeof renderFeature>): Promise<void> {
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Message BUILD on T001');
    });
    overlayStore.open('stop-sheet');
    await flushEffects();
  }

  it('runs no row of the stop sheet at 80 x 6, and tab still closes it', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 6 });
    navigatePreparedWorkflow(projectDir, 'panel slash');
    runWorkflow.mockImplementation(async (opts) => {
      startBrief(opts);
      return pendingWorkflow();
    });
    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
      { cols: 80, rows: 6 },
    );
    await openShortStopSheet(ui);

    await pressKeys(ui, [down, down, '\r']);
    expect(stopStore.get().intent).toBe('none');
    expect(overlayStore.get().active).toBe('stop-sheet');

    await pressKeys(ui, ['\t']);
    expect(overlayStore.get().active).not.toBe('stop-sheet');
    ui.unmount();
  });

  it('stops on Esc at 80 x 6, with no row of the stop sheet in view', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 6 });
    navigatePreparedWorkflow(projectDir, 'panel slash');
    runWorkflow.mockImplementation(async (opts) => {
      startBrief(opts);
      return pendingWorkflow();
    });
    const ui = renderFeature(
      <AppKeysWith>
        <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />
      </AppKeysWith>,
      { cols: 80, rows: 6 },
    );
    await openShortStopSheet(ui);

    await pressKeys(ui, ['\u001B']);
    await vi.waitFor(() => expect(stopStore.get().intent).not.toBe('none'));
    expect(overlayStore.get().active).not.toBe('stop-sheet');
    ui.unmount();
  });

  it.each([
    { cols: 80, rows: 15 },
    { cols: 80, rows: 14 },
    { cols: 80, rows: 13 },
    { cols: 80, rows: 12 },
    { cols: 80, rows: 11 },
    { cols: 80, rows: 10 },
    { cols: 80, rows: 9 },
    { cols: 60, rows: 14 },
    { cols: 60, rows: 12 },
    { cols: 60, rows: 10 },
  ])(
    'keeps every row of a planner question in view at $cols x $rows, and Enter takes the marked row',
    async ({ cols, rows }) => {
      terminalSizeStore.__testReset({ cols, rows, isSmall: cols < 80 });
      const replies: unknown[] = [];
      askPlannerQuestion(replies);
      const ui = renderFeature(
        <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
        { cols, rows },
      );
      const frame = () => stripAnsiStyles(ui.lastFrame() ?? '');
      await waitPastGrace(ui, /\| src\/auth\.ts/);

      expect(frame()).toMatch(/\| src\/auth\.ts/);
      expect(frame()).not.toContain('+-|');
      await pressKeys(ui, [down]);
      expect(frame()).toMatch(/\| src\/session\.ts/);
      await pressKeys(ui, [down]);
      expect(frame()).toMatch(/\| Write your own answer/);
      await pressKeys(ui, [down]);
      expect(frame()).toMatch(/\| Decide for me/);
      await pressKeys(ui, [up, up, '\r']);
      await vi.waitFor(() => expect(replies).toHaveLength(1));
      expect(replies[0]).toMatchObject({
        qa: [{ question: 'Which module should change?', answer: 'src/session.ts' }],
      });
      ui.unmount();
    },
  );

  it.each([
    { cols: 80, rows: 10 },
    { cols: 80, rows: 9 },
    { cols: 80, rows: 8 },
    { cols: 60, rows: 10 },
  ])(
    'keeps every row of a confirm prompt in view at $cols x $rows, and Enter takes the marked row',
    async ({ cols, rows }) => {
      terminalSizeStore.__testReset({ cols, rows, isSmall: cols < 80 });
      navigatePreparedWorkflow(projectDir, 'panel slash');
      runWorkflow.mockImplementation(async (opts) => {
        startBrief(opts);
        return pendingWorkflow();
      });
      const ui = renderFeature(
        <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
        { cols, rows },
      );
      const frame = () => stripAnsiStyles(ui.lastFrame() ?? '');
      await tick(30);
      const answer = openApprovalPrompt({
        tier: 'confirm',
        actionClass: 'destructive',
        actionDescription: 'write .github/workflows/ci.yml',
        phase: 'implementing',
      });
      await waitPastGrace(ui, /\|\s+Confirm/);

      expect(frame()).toMatch(/\|\s+Confirm/);
      await pressKeys(ui, [down]);
      expect(frame()).toMatch(/\| r\s+Confirm with a reason/);
      await pressKeys(ui, [down]);
      expect(frame()).toMatch(/\| x\s+Deny/);
      await pressKeys(ui, ['\r']);
      await expect(answer).resolves.toMatchObject({ decision: 'deny' });
      ui.unmount();
    },
  );

  it.each([
    { cols: 80, rows: 9 },
    { cols: 80, rows: 8 },
  ])('keeps the reason in view at $cols x $rows while it is typed', async ({ cols, rows }) => {
    terminalSizeStore.__testReset({ cols, rows, isSmall: false });
    navigatePreparedWorkflow(projectDir, 'panel slash');
    runWorkflow.mockImplementation(async (opts) => {
      startBrief(opts);
      return pendingWorkflow();
    });
    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
      { cols, rows },
    );
    await tick(30);
    const answer = openApprovalPrompt({
      tier: 'confirm',
      actionClass: 'destructive',
      actionDescription: 'write .github/workflows/ci.yml',
      phase: 'implementing',
    });
    await waitPastGrace(ui, /\|\s+Confirm/);

    await pressKeys(ui, [down, '\r', ...'ok by me']);
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('ok by me');
    await pressKeys(ui, ['\r']);
    await expect(answer).resolves.toMatchObject({ decision: 'confirm', reason: 'ok by me' });
    ui.unmount();
  });

  describe('a confirm prompt in a short terminal', () => {
    const openConfirm = async (rows: number, shown: string) => {
      terminalSizeStore.__testReset({ cols: 80, rows });
      navigatePreparedWorkflow(projectDir, 'panel slash');
      runWorkflow.mockImplementation(async (opts) => {
        startBrief(opts);
        return pendingWorkflow();
      });
      const ui = renderFeature(
        <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
        { cols: 80, rows },
      );
      await tick(30);
      const answered = vi.fn();
      void openApprovalPrompt({
        tier: 'confirm',
        actionClass: 'package_change',
        actionDescription: 'write package.json',
        phase: 'implementing',
      }).then(answered);
      await waitPastGrace(ui, shown);
      return { ui, answered, frame: () => stripAnsiStyles(ui.lastFrame() ?? '') };
    };

    it('moves back to Confirm on y with Confirm out of view at 80 x 9', async () => {
      const { ui, answered, frame } = await openConfirm(9, 'Change a package manifest:');
      await pressKeys(ui, [down, down]);
      expect(frame()).toMatch(/\| x\s+Deny/);
      expect(frame()).not.toContain('Confirm');

      await pressKeys(ui, ['y']);
      await tick(30);
      expect(answered).not.toHaveBeenCalled();
      expect(frame()).toMatch(/\| y\s+Confirm/);

      terminalSizeStore.__testReset({ cols: 80, rows: 24 });
      await flushEffects();
      expect(frame()).toContain('confirms this write');
      ui.unmount();
    });

    it('moves to the reason row on r with that row out of view at 80 x 9', async () => {
      const { ui, answered, frame } = await openConfirm(9, 'Change a package manifest:');
      await pressKeys(ui, [down, down, 'r']);
      expect(frame()).toMatch(/\| r\s+Confirm with a reason/);

      await pressKeys(ui, ['r', ...'ok', '\r']);
      await vi.waitFor(() =>
        expect(answered).toHaveBeenCalledWith(
          expect.objectContaining({ decision: 'confirm', reason: 'ok' }),
        ),
      );
      ui.unmount();
    });

    it('names the action in the reason step at 80 x 9', async () => {
      const { ui, frame } = await openConfirm(9, 'Change a package manifest:');
      await pressKeys(ui, [down, '\r']);
      expect(frame()).toContain('write package.json');
      ui.unmount();
    });

    it('answers nothing at 80 x 6, where no row of the prompt is in view', async () => {
      const { ui, answered, frame } = await openConfirm(6, 'Waiting for your answer');
      expect(frame()).not.toContain('Confirm');
      await pressKeys(ui, ['\r', 'y']);
      await tick(30);
      expect(answered).not.toHaveBeenCalled();
      ui.unmount();
    });
  });

  it('answers nothing at 80 x 6, where no row of a planner question is in view', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 6 });
    const replies: unknown[] = [];
    askPlannerQuestion(replies);
    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
      { cols: 80, rows: 6 },
    );
    await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
    await flushEffects();

    expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('src/auth.ts');
    await pressKeys(ui, ['\r']);
    await tick(30);
    expect(replies).toEqual([]);
    ui.unmount();
  });

  function reachPlanGate(
    onOutcome: (outcome: ApprovalReviewResult) => void,
    confirms = ['delete generated files'],
  ): void {
    const reviewPath = join(projectDir, 'plan.md');
    writeFileSync(reviewPath, 'Greet people by name.', 'utf8');
    navigatePreparedWorkflow(projectDir, 'panel slash');
    runWorkflow.mockImplementation(async (opts) => {
      publishEvent(opts, {
        type: 'workflow_started',
        ts: FIXED_TS,
        phase: 'reviewing-plan',
        feature: 'panel slash',
      });
      onOutcome(await opts.callbacks.onApprovalNeeded('plan', reviewPath, confirms));
      return pendingWorkflow();
    });
  }

  it.each([
    { cols: 80, rows: 11 },
    { cols: 80, rows: 10 },
    { cols: 80, rows: 9 },
    { cols: 80, rows: 8 },
    { cols: 60, rows: 11 },
    { cols: 60, rows: 10 },
    { cols: 60, rows: 9 },
  ])(
    'keeps every row of the plan gate in view at $cols x $rows, and Enter takes the marked row',
    async ({ cols, rows }) => {
      terminalSizeStore.__testReset({ cols, rows, isSmall: cols < 80 });
      let outcome: ApprovalReviewResult | undefined;
      reachPlanGate((result) => {
        outcome = result;
      });
      const ui = renderFeature(
        <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
        { cols, rows },
      );
      const frame = () => stripAnsiStyles(ui.lastFrame() ?? '');
      await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
      await flushEffects();

      expect(frame()).toMatch(/\| Approve plan/);
      await pressKeys(ui, [down]);
      expect(frame()).toMatch(/\| Request changes/);
      await pressKeys(ui, [down]);
      expect(frame()).toMatch(/\| Edit plan\.json/);
      await pressKeys(ui, [down]);
      expect(frame()).toMatch(/\| End run/);
      expect(frame()).not.toContain('at to change)');
      await pressKeys(ui, ['\r']);
      await vi.waitFor(() => expect(outcome).toEqual({ approved: false, action: 'end-run' }));
      ui.unmount();
    },
  );

  it('says what approving confirms in a one-row plan gate', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 8 });
    reachPlanGate(() => undefined, ['delete generated files', 'rewrite the lockfile']);
    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
      { cols: 80, rows: 8 },
    );
    await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
    await flushEffects();

    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toMatch(
      /\| Approve plan.*confirms 2 protected operations/,
    );
    ui.unmount();
  });

  it.each([
    // The row keeps its whole action, so the mark shortens to its arrow.
    [8, /^ *\| Approve plan and start the build · confirms 2 protected operations {2,}↓$/mu],
    [9, /^ *\| Approve plan and start the build {2,}↓ more$/mu],
  ])('marks the actions a one-row plan gate hides at 80x%i', async (rows, row) => {
    terminalSizeStore.__testReset({ cols: 80, rows });
    reachPlanGate(() => undefined, ['delete generated files', 'rewrite the lockfile']);
    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
      { cols: 80, rows },
    );
    await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '')
      .split('\n')
      .map((line) => line.trimEnd())
      .join('\n');
    expect(frame).not.toContain('Request changes');
    expect(frame).toMatch(row);
    ui.unmount();
  });

  it('cuts the count in a one-row plan gate instead of wrapping it', async () => {
    terminalSizeStore.__testReset({ cols: 48, rows: 8 });
    reachPlanGate(() => undefined, ['delete generated files', 'rewrite the lockfile']);
    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
      { cols: 48, rows: 8 },
    );
    await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toMatch(/\| Approve plan and start the build · c.*… {2}↓$/mu);
    expect(frame).not.toContain('operations');
    ui.unmount();
  });

  it('runs no row of the plan gate at 80 x 6, and a typed comment still goes to the planner', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 6 });
    let outcome: ApprovalReviewResult | undefined;
    reachPlanGate((result) => {
      outcome = result;
    });
    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
      { cols: 80, rows: 6 },
    );
    await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
    await flushEffects();

    await pressKeys(ui, [down, down, down, '\r']);
    await flushEffects();
    expect(outcome).toBeUndefined();

    await pressKeys(ui, [...'rename it', '\r']);
    await vi.waitFor(() => expect(outcome).toMatchObject({ approved: false, action: 'revise' }));
    ui.unmount();
  });

  it('does not stop on an Enter read in the same stdin dispatch as a slash typed over the stop sheet', async () => {
    navigatePreparedWorkflow(projectDir, 'panel slash');
    runWorkflow.mockImplementation(async (opts) => {
      startBrief(opts);
      return pendingWorkflow();
    });
    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
      DEFAULT_RENDER_VIEWPORT,
      { inputTurns: false },
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Message BUILD on T001');
    });
    overlayStore.open('stop-sheet');
    await flushEffects();

    ui.stdin.write('/');
    ui.stdin.write('\r');
    await flushEffects();
    await tick(30);

    expect(stopStore.get().intent).toBe('none');
    expect(overlayStore.get().active).not.toBe('stop-sheet');
    ui.unmount();
  });

  it('opens no stop sheet over a draft typed while the stop settles, and the composer stays enabled', async () => {
    navigatePreparedWorkflow(projectDir, 'panel slash');
    const toolEnded = Promise.withResolvers<void>();
    runWorkflow.mockImplementation(async (opts) => {
      startBrief(opts);
      saveState(opts.prepared.session.ref, makeWorkflowState({ phase: 'implementing' }));
      await toolEnded.promise;
      return makeSummary();
    });
    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Message BUILD on T001');
    });

    expect(requestStopNow()).toBe(true);
    await flushEffects();
    await pressKeys(ui, [...'also fix']);
    expect(composerLiveStore.get().text).toBe('also fix');

    toolEnded.resolve();
    await vi.waitFor(() =>
      expect(routerStore.get()).toMatchObject({ execution: { kind: 'at-rest' } }),
    );
    await flushEffects();
    expect(overlayStore.get().active).toBe('none');

    await pressKeys(ui, ['!']);
    expect(composerLiveStore.get().text).toBe('also fix!');
    ui.unmount();
  });

  it('continues the run with the words of a ctrl+⏎ sent while no call is live, and opens no stop sheet', async () => {
    navigatePreparedWorkflow(projectDir, 'panel slash');
    const stopped = makeWorkflowState({
      phase: 'implementing',
      tasks: [makeTask({ id: 'T001', status: 'in_progress' })],
      interruptedStep: {
        step: { kind: 'brief', taskId: brief, attempt: 0 },
        source: 'user',
        at: '2026-10-13T08:00:00.000Z',
        cut: 'mid-step',
      },
    });
    // No call takes the steer, so the whole run stops and saves where it stopped.
    runWorkflow.mockImplementationOnce(async (opts) => {
      startBrief(opts);
      const aborted = Promise.withResolvers<void>();
      opts.signal?.addEventListener('abort', () => aborted.resolve(), { once: true });
      await aborted.promise;
      saveState(opts.prepared.session.ref, stopped);
      return makeSummary();
    });
    runWorkflow.mockImplementation(pendingWorkflow);
    const ui = renderFeature(
      <WorkflowScreen
        commands={[]}
        onRuntimeCommand={vi.fn()}
        deps={{
          runWorkflow,
          sessionSelect: {
            applying: () => false,
            loadResumeState: () => ({ kind: 'loaded', state: stopped }),
            prepareResume: async () => ({
              kind: 'prepared' as const,
              execution: preparedExecution(projectDir, 'panel slash'),
            }),
            hydrateRun: async () => {},
          },
        }}
      />,
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Message BUILD on T001');
    });

    await pressKeys(ui, [...'also fix']);
    ui.stdin.write(CTRL_ENTER);
    await vi.waitFor(() => {
      expect(runWorkflow).toHaveBeenCalledTimes(2);
    });
    const continued = runWorkflow.mock.calls[1]?.[0];
    expect(continued?.steer).toMatchObject({ text: 'also fix' });
    expect(continued?.resumeCause).toBeUndefined();
    expect(overlayStore.get().active).toBe('none');
    ui.unmount();
  });

  describe('a planner question in a short terminal', () => {
    const openQuestion = async (rows: number, replies: unknown[]) => {
      terminalSizeStore.__testReset({ cols: 80, rows });
      askPlannerQuestion(replies);
      const ui = renderFeature(
        <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
        { cols: 80, rows },
      );
      await waitPastGrace(ui, 'Which module should change?');
      return ui;
    };

    it.each([11, 13, 15])('names the question beside its choices at %i rows', async (rows) => {
      const ui = await openQuestion(rows, []);
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toContain('Which module should change?');
      expect(frame).toContain('src/auth.ts');
      ui.unmount();
    });

    it('names the question on the row of the choice in a one-row box', async () => {
      const ui = await openQuestion(8, []);
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toMatch(
        /\| src\/auth\.ts.*Which module should change\?/,
      );
      ui.unmount();
    });

    it.each([11, 13])(
      'sends no answer for a choice scrolled out of view at %i rows',
      async (rows) => {
        const replies: unknown[] = [];
        const ui = await openQuestion(rows, replies);
        ui.stdin.write('\u001B[5~');
        await flushEffects();
        ui.stdin.write('\u001B[5~');
        await flushEffects();
        expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('src/auth.ts');
        ui.stdin.write('\r');
        await flushEffects();
        await tick(60);
        expect(replies).toEqual([]);
        expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('src/auth.ts');
        ui.unmount();
      },
    );
  });

  it('runs a slash command typed over the planner question without answering it', async () => {
    const replies: unknown[] = [];
    askPlannerQuestion(replies);
    const onRuntimeCommand = vi.fn();
    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} deps={workflowDeps} />,
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Question 1 of 1');
    });
    await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);

    await typeSlashSettings(ui);
    await vi.waitFor(() => {
      expect(onRuntimeCommand).toHaveBeenCalledWith('/settings');
    });
    await flushEffects();
    expect(replies).toEqual([]);
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Question 1 of 1');
    ui.unmount();
  });

  it('runs a slash command typed into the answer field of a free-text question without answering it', async () => {
    const replies: unknown[] = [];
    askPlannerQuestion(replies, [
      { id: 'name', type: 'input', text: 'What should the flag be called?' },
    ]);
    const onRuntimeCommand = vi.fn();
    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} deps={workflowDeps} />,
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Question 1 of 1');
    });
    await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);

    for (const key of '/help') {
      ui.stdin.write(key);
      await flushEffects();
    }
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('› /help');
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(onRuntimeCommand).toHaveBeenCalledWith('/help', 'answer');
    });
    await flushEffects();
    expect(onRuntimeCommand.mock.calls).toEqual([['/help', 'answer']]);
    expect(replies).toEqual([]);
    expect(feedbackStore.get().severity).toBe('info');
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('Question 1 of 1');
    expect(frame).not.toContain('› /help');
    ui.unmount();
  });

  describe('a free-text question with a default', () => {
    const named: ClarificationQuestion = {
      id: 'case',
      type: 'input',
      text: 'Which small words stay lower case?',
      default: 'a, an, and, or, nor',
    };

    async function openQuestion(questions: readonly ClarificationQuestion[] = [named]): Promise<{
      ui: ReturnType<typeof renderFeature>;
      replies: unknown[];
      onRuntimeCommand: ReturnType<typeof vi.fn>;
    }> {
      const replies: unknown[] = [];
      askPlannerQuestion(replies, questions);
      const onRuntimeCommand = vi.fn();
      const ui = renderFeature(
        <WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} deps={workflowDeps} />,
      );
      await vi.waitFor(() => {
        expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain(
          `Question 1 of ${questions.length}`,
        );
      });
      await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
      return { ui, replies, onRuntimeCommand };
    }

    async function press(
      ui: ReturnType<typeof renderFeature>,
      keys: string | readonly string[],
    ): Promise<void> {
      for (const key of keys) {
        ui.stdin.write(key);
        await flushEffects();
      }
    }

    const down = '\u001b[B';
    const frameOf = (ui: ReturnType<typeof renderFeature>) => stripAnsiStyles(ui.lastFrame() ?? '');

    it('offers the default as the first row and an empty answer of your own as the second', async () => {
      const { ui, replies } = await openQuestion();
      const frame = frameOf(ui);
      expect(frame).toMatch(/\| a, an, and, or, nor {2,}default/);
      expect(frame).toContain('Write your own answer…');
      expect(frame).not.toContain('› a, an');
      expect(questionPromptStore.get().focus).toBe('menu');

      ui.stdin.write('\r');
      await vi.waitFor(() => {
        expect(replies).toHaveLength(1);
      });
      expect(replies[0]).toMatchObject({
        qa: [{ question: named.text, answer: 'a, an, and, or, nor' }],
      });
      ui.unmount();
    });

    it('opens an empty field from the second row and takes the typed text as the answer', async () => {
      const { ui, replies } = await openQuestion();
      await press(ui, [down, '\r']);
      expect(questionPromptStore.get().focus).toBe('answer');
      expect(questionPromptStore.get().drafts[0]?.text).toBe('');

      await press(ui, 'the, of');
      expect(frameOf(ui)).toContain('› the, of');
      ui.stdin.write('\r');
      await vi.waitFor(() => {
        expect(replies).toHaveLength(1);
      });
      expect(replies[0]).toMatchObject({ qa: [{ question: named.text, answer: 'the, of' }] });
      ui.unmount();
    });

    it('returns from the empty field to the rows with tab', async () => {
      const { ui, replies } = await openQuestion();
      await press(ui, [down, '\r']);
      expect(questionPromptStore.get().focus).toBe('answer');
      await press(ui, '\t');
      expect(questionPromptStore.get().focus).toBe('menu');
      await press(ui, ['\u001b[A', '\r']);
      await vi.waitFor(() => {
        expect(replies).toHaveLength(1);
      });
      expect(replies[0]).toMatchObject({
        qa: [{ question: named.text, answer: 'a, an, and, or, nor' }],
      });
      ui.unmount();
    });

    it.each([['/help'], ['/crew plan'], ['/stop']])(
      'runs %s typed in the empty field without answering, and leaves the default row',
      async (command) => {
        const { ui, replies, onRuntimeCommand } = await openQuestion();
        await press(ui, [down, '\r']);
        await press(ui, command);
        ui.stdin.write('\r');
        await vi.waitFor(() => {
          expect(onRuntimeCommand).toHaveBeenCalledWith(command, 'answer');
        });
        await flushEffects();
        expect(onRuntimeCommand.mock.calls).toEqual([[command, 'answer']]);
        expect(replies).toEqual([]);
        const frame = frameOf(ui);
        expect(frame).toContain('Question 1 of 1');
        expect(frame).toMatch(/a, an, and, or, nor {2,}default/);
        expect(frame).not.toContain(`nor${command}`);
        ui.unmount();
      },
    );

    it.each([['/help'], ['/crew plan'], ['/stop']])(
      'runs %s typed over the rows without answering',
      async (command) => {
        const { ui, replies, onRuntimeCommand } = await openQuestion();
        await press(ui, command);
        ui.stdin.write('\r');
        await vi.waitFor(() => {
          expect(onRuntimeCommand).toHaveBeenCalledWith(command);
        });
        await flushEffects();
        expect(replies).toEqual([]);
        expect(frameOf(ui)).toMatch(/a, an, and, or, nor {2,}default/);
        ui.unmount();
      },
    );

    it('shows the default of the question on screen, not of the first one, at question 2 of 3', async () => {
      const { ui } = await openQuestion([
        { id: 'seat', type: 'choice', text: 'Which seat?', options: ['Planner', 'Builder'] },
        { id: 'files', type: 'input', text: 'Which files?', default: 'src/' },
        named,
      ]);
      await press(ui, '\r');
      await vi.waitFor(() => {
        expect(frameOf(ui)).toContain('Question 2 of 3');
      });
      const frame = frameOf(ui);
      expect(frame).toMatch(/\| src\/ {2,}default/);
      expect(frame).toContain('Write your own answer…');
      expect(frame).toContain('Previous question');
      expect(frame).not.toContain('› src/');
      ui.unmount();
    });

    it('takes every default of a mixed round on ⏎ alone', async () => {
      const { ui, replies } = await openQuestion([
        named,
        {
          id: 'seat',
          type: 'choice',
          text: 'Which seat?',
          options: ['Planner', 'Builder'],
          default: 'Builder',
        },
        { id: 'ready', type: 'confirm', text: 'Proceed?', default: false },
      ]);
      await press(ui, '\r\r\r');
      await vi.waitFor(() => {
        expect(replies).toHaveLength(1);
      });
      expect(replies[0]).toMatchObject({
        qa: [
          { question: named.text, answer: 'a, an, and, or, nor' },
          { question: 'Which seat?', answer: 'Builder' },
          { question: 'Proceed?', answer: 'No' },
        ],
      });
      ui.unmount();
    });
  });

  describe('↑ from the write field of a planner question', () => {
    const up = '\u001b[A';
    const down = '\u001b[B';
    const kinds: Array<[string, ClarificationQuestion, number]> = [
      [
        'choice',
        {
          id: 'scope',
          type: 'choice',
          text: 'Which module should change?',
          options: ['src/auth.ts', 'src/session.ts'],
        },
        2,
      ],
      ['confirm', { id: 'ready', type: 'confirm', text: 'Proceed?', default: true }, 2],
      [
        'free-text with a default',
        { id: 'files', type: 'input', text: 'Which files?', default: 'src/' },
        1,
      ],
    ];

    async function openField(question: ClarificationQuestion, writeRow: number) {
      const replies: unknown[] = [];
      askPlannerQuestion(replies, [question]);
      const ui = renderFeature(
        <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
      );
      await vi.waitFor(() => {
        expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Question 1 of 1');
      });
      await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
      const press = async (keys: string | readonly string[]) => {
        for (const key of keys) {
          ui.stdin.write(key);
          await flushEffects();
        }
      };
      await press([...Array.from({ length: writeRow }, () => down), '\r']);
      expect(questionPromptStore.get().focus).toBe('answer');
      return { ui, replies, press, frame: () => stripAnsiStyles(ui.lastFrame() ?? '') };
    }

    it.each(kinds)(
      'moves back to the rows of a %s question on line 1 and keeps the typed text',
      async (_kind, question, writeRow) => {
        const { ui, replies, press, frame } = await openField(question, writeRow);
        await press('my own words');
        await press([up]);
        expect(questionPromptStore.get().focus).toBe('menu');
        expect(questionPromptStore.get().drafts[0]?.selected).toBe(writeRow);
        expect(frame()).toContain(`${listRowLead('active')}Write your own answer…`);
        await press('\r');
        expect(questionPromptStore.get().focus).toBe('answer');
        expect(frame()).toContain('› my own words');
        expect(replies).toEqual([]);
        ui.unmount();
      },
    );

    it.each(kinds)(
      'moves the cursor up on line 2 of a %s answer and the rows on line 1',
      async (_kind, question, writeRow) => {
        const { ui, press } = await openField(question, writeRow);
        await press(['first line', SHIFT_ENTER, 'second line']);
        await press([up]);
        expect(questionPromptStore.get().focus).toBe('answer');
        expect(questionPromptStore.get().drafts[0]?.text).toBe('first line\nsecond line');
        await press([up]);
        expect(questionPromptStore.get().focus).toBe('menu');
        expect(questionPromptStore.get().drafts[0]?.text).toBe('first line\nsecond line');
        ui.unmount();
      },
    );

    it.each(kinds)(
      'moves back to the rows of a %s question from an empty field',
      async (_kind, question, writeRow) => {
        const { ui, press } = await openField(question, writeRow);
        await press([up]);
        expect(questionPromptStore.get().focus).toBe('menu');
        expect(questionPromptStore.get().drafts[0]?.selected).toBe(writeRow);
        ui.unmount();
      },
    );
  });

  it('hands the keys to the composer for a command picked in the palette over the planner question', async () => {
    const replies: unknown[] = [];
    askPlannerQuestion(replies);
    const onRuntimeCommand = vi.fn();
    const ui = renderFeature(
      <WithPalette>
        <WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} deps={workflowDeps} />
      </WithPalette>,
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Question 1 of 1');
    });
    await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);

    await pickInPalette(ui, 'scroll', 'top');
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('/scroll top');
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(onRuntimeCommand).toHaveBeenCalledWith('/scroll top');
    });
    await flushEffects();
    expect(onRuntimeCommand.mock.calls).toEqual([['/scroll top']]);
    expect(replies).toEqual([]);
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Question 1 of 1');
    ui.unmount();
  });

  it('names the planner question in the placeholder while it holds the keys, and the instruction past its last row', async () => {
    askPlannerQuestion([]);
    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={vi.fn()} deps={workflowDeps} />,
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Question 1 of 1');
    });
    await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
    const panelFocused = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(panelFocused).toContain('Answer the question above…');
    expect(panelFocused).not.toContain('New instruction');

    for (const key of ['\x1b[B', '\x1b[B', '\x1b[B', '\x1b[B']) {
      ui.stdin.write(key);
      await flushEffects();
    }
    const composerFocused = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(composerFocused).toContain('New instruction — replaces these questions…');
    expect(composerFocused).not.toContain('Answer the question above…');
    ui.unmount();
  });

  it('runs only the slash command typed over the stop sheet above the planner question', async () => {
    const replies: unknown[] = [];
    askPlannerQuestion(replies);
    const onRuntimeCommand = vi.fn();
    const ui = renderFeature(
      <WorkflowScreen commands={[]} onRuntimeCommand={onRuntimeCommand} deps={workflowDeps} />,
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Question 1 of 1');
    });
    await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
    overlayStore.open('stop-sheet');
    await flushEffects();

    await typeSlashSettings(ui);
    await vi.waitFor(() => {
      expect(onRuntimeCommand).toHaveBeenCalledWith('/settings');
    });
    await flushEffects();
    expect(onRuntimeCommand.mock.calls).toEqual([['/settings']]);
    expect(replies).toEqual([]);
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Question 1 of 1');
    ui.unmount();
  });
});
