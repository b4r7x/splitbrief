import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  renameSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { makeConfig, makeNoValidationConfig } from '#testing/helpers/factories/config.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplStateWithMetadata as implementingState } from '#testing/helpers/factories/workflow-state.js';
import {
  makeCallbacks,
  makeBusRecorder,
  makeImplementer,
  makePlanner,
} from '#testing/helpers/orchestrator-factories.js';
import {
  cleanupTaskProjects,
  makeTaskWorkflowContext as makeWorkflowContext,
  setupTaskProject as setupProject,
} from '#testing/helpers/orchestrator-task-context.js';
import {
  cannotConsult,
  consultCallAnswering,
  guidanceConsult,
  scriptedTypedCall,
} from '#testing/helpers/typed-planner.js';
import type { BriefExecution } from '../../../core/schemas/brief-execution.js';
import { loadState } from '../../../core/state/persistence.js';
import { transition } from '../../../core/state/machine.js';
import { readEvidenceLedger } from '../../../core/evidence/ledger-storage.js';
import { appendEngineEvent } from '#testing/helpers/session-log.js';
import type { Validator } from '../validation/types.js';
import type { RecoveryIssue } from '../../../core/schemas/recovery/schemas.js';
import { handleRetryAndEscalation } from '../escalation/handle.js';
import { failedRetry, type RetryResult } from '../escalation/types.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { cliDetectionsFor, rememberDetectedTools } from '#testing/helpers/factories/detection.js';
import { error } from '../../../utils/error.js';
import { switchFromCommand } from '#testing/helpers/factories/seat-switch.js';
import { requestConsult } from '../consult/request.js';
import { captureWorkspaceSnapshot } from '../isolation/entry-snapshot.js';
import { createRunIsolation } from '../isolation/create.js';
import { persistApprovalEvidence } from '../evidence/decisions.js';
import { planConfirmations } from '../approval/confirm.js';
import type { ImplementerOptions } from '../../implementers/types.js';
import { sessionError } from '../../../core/sessions/errors.js';
import { cliToolCheckError } from '../../runners/seat-gates.js';
import { withAttemptRestoreScope } from './restore-scope.js';
import { sessionDir } from '../../../core/paths.js';
import { plainUserMessage } from '../../../core/types/user-input.js';
import * as commandRunner from '../../../lib/process/spawn/run-command.js';
import { processError } from '../../../lib/process/errors.js';
import { WORKFLOW_CANCEL_REASON_USER } from '../../events/workflow-cancel.js';
import { enqueueUserMessage } from '../queue/enqueue.js';
import { transitionAndSave } from '../state-ops/transition.js';
import { parkStoppedRun } from '../state-ops/halts.js';
import {
  CONFIRM_PHRASE,
  type TieredApprovalRequest,
  type TieredApprovalResponse,
} from '../../../core/approval/types.js';
import { closeRunIfOpen } from '../run/close.js';
import { restoreInterruptedBuildWrites } from './gates/interrupted-write.js';
import { pendingCheckoutApproval } from '../isolation/attempt.js';
import { runSingleTask } from './step.js';
import { retryAndRecord } from './retry.js';
import { handleTaskPlannerCallFailure } from './planner-failure.js';
import { isolateCliPathPerTest } from '#testing/helpers/cli-path-fixture.js';
import { briefKeptOutsideARun } from '#testing/helpers/brief-kept.js';

isolateCliPathPerTest();

vi.mock('../escalation/handle.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../escalation/handle.js')>();
  return { ...actual, handleRetryAndEscalation: vi.fn(actual.handleRetryAndEscalation) };
});

// Escalation tiers run a full recursive createStagedProject copy; under parallel
// full-suite load that staged-copy IO can push these cases past the 10s default,
// so widen the timeout for this file (cases pass in seconds in isolation).
vi.setConfig({ testTimeout: 30_000 });

afterEach(() => {
  cleanupTaskProjects();
});

describe('retryAndRecord — retry budget', () => {
  it('a consult-guided retry after the first red succeeds → advances task, records consulted method', async () => {
    const task = makeTask({ id: 'T001' });
    let state = implementingState([task]);
    state = transition(state, { type: 'START_TASK', taskId: task.id });
    state = transition(state, { type: 'TASK_SENT' });

    const { callbacks } = makeCallbacks();
    const { bus, events: busEvents } = makeBusRecorder();
    const retry = vi.fn().mockResolvedValue({
      success: true,
      output: 'fixed',
    });
    const implementer = makeImplementer({ retry });
    const planner = makePlanner({ typedCall: consultCallAnswering(() => guidanceConsult()) });

    const wctx = makeWorkflowContext({ callbacks, implementer, planner, bus });
    const setTrackedState = vi.fn();
    const taskBreakdowns: BriefExecution[] = [];

    const res = await retryAndRecord({
      wctx,
      task,
      initialError: 'tsc failed',
      state,
      taskStartSnapshot: await captureWorkspaceSnapshot(wctx.workspaceDir, wctx),

      taskBreakdowns,
      setTrackedState,
    });

    expect(res.completed).toBe(true);
    expect(res.state.tasks[0]?.status).toBe('done');
    expect(res.state.currentTaskIndex).toBe(1);

    expect(busEvents.filter((e) => e.type === 'consult_answered')).toHaveLength(1);
    expect(retry).toHaveBeenCalledWith(expect.objectContaining({ kind: 'consult', attempt: 1 }));

    expect(taskBreakdowns[0]?.method).toBe('consulted');
  });

  it('keeps the changed files of both attempts', async () => {
    const { projectDir, sessionId } = setupProject();
    const task = makeTask({ id: 'T001', suggestedFiles: ['src/task.ts'] });
    let state = implementingState([task]);
    state = transition(state, { type: 'START_TASK', taskId: task.id });
    state = transition(state, { type: 'TASK_SENT' });

    const implementer = makeImplementer({
      retry: vi
        .fn()
        .mockImplementation(async ({ projectDir: retryDir }: { projectDir: string }) => {
          mkdirSync(join(retryDir, 'src'), { recursive: true });
          writeFileSync(join(retryDir, task.suggestedFiles[0]), 'recovered implementation');
          return {
            success: true,
            output: 'fixed',
          };
        }),
    });
    const validator: Validator = { formatChangedFiles: vi.fn().mockResolvedValue(undefined) };

    const wctx = makeWorkflowContext({
      config: makeConfig({ workflow: { review: 'task' } }),
      projectDir,
      sessionId,
      implementer,
      planner: makePlanner({ typedCall: consultCallAnswering(() => guidanceConsult()) }),
      validator,
    });
    const result = await retryAndRecord({
      wctx,
      task,
      initialError: 'test failed',
      initialChangedFiles: ['src/initial.ts'],
      state,
      taskStartSnapshot: await captureWorkspaceSnapshot(wctx.workspaceDir, wctx),

      taskBreakdowns: [],
      setTrackedState: vi.fn(),
    });

    expect(result.completed).toBe(true);
    expect(readEvidenceLedger({ projectDir, sessionId })?.tasks[0]?.changedFiles).toEqual([
      'src/initial.ts',
      'src/task.ts',
    ]);
  });

  // S11 T004: task_completed said 2051168 ms after its retry, the ledger said 2073884 ms.
  it('books the one measured duration of a retried brief on the event and in the ledger', async () => {
    const { projectDir, sessionId } = setupProject();
    const task = makeTask({ id: 'T001', suggestedFiles: ['src/task.ts'] });
    let state = implementingState([task]);
    state = transition(state, { type: 'START_TASK', taskId: task.id });
    state = transition(state, { type: 'TASK_SENT' });
    const { bus, events } = makeBusRecorder();
    const implementer = makeImplementer({
      retry: vi.fn().mockResolvedValue({ success: true, output: 'fixed' }),
    });
    let now = Date.now();
    appendEngineEvent(
      { projectDir, sessionId },
      { type: 'task_started', ts: now, phase: 'implementing', taskId: task.id },
    );
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => ++now);
    try {
      const wctx = makeWorkflowContext({
        projectDir,
        sessionId,
        implementer,
        planner: makePlanner({ typedCall: consultCallAnswering(() => guidanceConsult()) }),
        bus,
      });
      const result = await retryAndRecord({
        wctx,
        task,
        initialError: 'test failed',
        state,
        taskStartSnapshot: await captureWorkspaceSnapshot(wctx.workspaceDir, wctx),

        taskBreakdowns: [],
        setTrackedState: vi.fn(),
      });
      expect(result.completed).toBe(true);
    } finally {
      clock.mockRestore();
    }

    const complete = events.find((e) => e.type === 'task_completed');
    if (complete?.type !== 'task_completed') throw new Error('expected task_completed');
    expect(complete.duration).toBeGreaterThan(0);
    expect(readEvidenceLedger({ projectDir, sessionId })?.tasks[0]?.durationMs).toBe(
      complete.duration,
    );
  });

  it('spends the consults, then halts when a consult fails', async () => {
    const task = makeTask({ id: 'T001' });
    let state = implementingState([task]);
    state = transition(state, { type: 'START_TASK', taskId: task.id });
    state = transition(state, { type: 'TASK_SENT' });

    const { callbacks } = makeCallbacks();
    const { bus, events: busEvents } = makeBusRecorder();
    const retry = vi.fn().mockResolvedValue({
      success: false,
      output: 'still broken',
      error: 'tsc failed again',
    });
    let consults = 0;
    const planner = makePlanner({
      typedCall: consultCallAnswering(() => {
        consults += 1;
        if (consults > 2) throw new Error('The planner process stopped unexpectedly.');
        return guidanceConsult();
      }),
    });
    const implementer = makeImplementer({ retry });

    const wctx = makeWorkflowContext({
      callbacks,
      implementer,
      planner,
      bus,
      config: makeConfig({
        workflow: { review: 'task' },

        validation: { endChecks: false, testCommand: 'noop' },
      }),
    });

    const res = await retryAndRecord({
      wctx,
      task,
      initialError: 'initial tsc failure',
      state,
      taskStartSnapshot: await captureWorkspaceSnapshot(wctx.workspaceDir, wctx),

      taskBreakdowns: [],
      setTrackedState: vi.fn(),
    });

    expect(res.completed).toBe(false);
    expect(res.state.tasks[0]?.status).toBe('in_progress');
    expect(res.state.currentTaskIndex).toBe(0);
    expect(res.state.pendingRecovery).toMatchObject({
      reason: 'planner-call-failed',
      taskId: 'T001',
    });
    // The attempt after each of the two consults; the third consult fails.
    expect(retry).toHaveBeenCalledTimes(2);
    expect(loadState(wctx)?.pendingRecovery).toMatchObject({
      reason: 'planner-call-failed',
      taskId: 'T001',
    });

    const complete = busEvents.find((e) => e.type === 'task_completed');
    expect(complete).toBeUndefined();
  });

  it('error event on exhaustion', async () => {
    const task = makeTask({ id: 'T001' });
    let state = implementingState([task]);
    state = transition(state, { type: 'START_TASK', taskId: task.id });
    state = transition(state, { type: 'TASK_SENT' });

    const { bus, events: busEvents } = makeBusRecorder();
    const implementer = makeImplementer({
      retry: vi.fn().mockResolvedValue({ success: false, output: '', error: 'still broken' }),
    });
    const planner = makePlanner({
      typedCall: consultCallAnswering(() => {
        throw new Error('The planner process stopped unexpectedly.');
      }),
    });

    const wctx = makeWorkflowContext({
      implementer,
      planner,
      bus,
      config: makeConfig({
        workflow: { review: 'task' },

        validation: { endChecks: false, testCommand: 'noop' },
      }),
    });

    const res = await retryAndRecord({
      wctx,
      task,
      initialError: 'initial tsc failure',
      state,
      taskStartSnapshot: await captureWorkspaceSnapshot(wctx.workspaceDir, wctx),

      taskBreakdowns: [],
      setTrackedState: vi.fn(),
    });

    expect(res.completed).toBe(false);
    const errorIndex = busEvents.findIndex((e) => e.type === 'error');
    const promptedIndex = busEvents.findIndex((e) => e.type === 'recovery_prompted');
    expect(errorIndex).toBeGreaterThanOrEqual(0);
    expect(promptedIndex).toBeGreaterThan(errorIndex);

    const ledger = readEvidenceLedger(wctx);
    expect(ledger?.tasks.find((t) => t.id === 'T001')?.status).toBe('failed');
  });
});

describe('retryAndRecord — the exhaustion issue', () => {
  function stubLadder(result: RetryResult, pendingRecovery?: RecoveryIssue) {
    vi.mocked(handleRetryAndEscalation).mockImplementationOnce(async ({ task, currentState }) => {
      // The ladder books each retry it runs on the brief's lineage.
      let state = currentState;
      for (let call = 0; call < result.attempts; call++) {
        state = transition(state, { type: 'COUNT_ATTEMPT', taskId: task.id });
      }
      return {
        state: pendingRecovery === undefined ? state : { ...state, pendingRecovery },
        result,
      };
    });
  }

  async function exhaust(result: RetryResult, pendingRecovery?: RecoveryIssue) {
    const task = makeTask({ id: 'T001' });
    let state = implementingState([task]);
    state = transition(state, { type: 'START_TASK', taskId: task.id });
    state = transition(state, { type: 'TASK_SENT' });
    const { bus, events } = makeBusRecorder();
    const wctx = makeWorkflowContext({ bus });
    stubLadder(result, pendingRecovery);

    const res = await retryAndRecord({
      wctx,
      task,
      initialError: 'lint: unexpected any',
      state,
      taskStartSnapshot: await captureWorkspaceSnapshot(wctx.workspaceDir, wctx),

      taskBreakdowns: [],
      setTrackedState: vi.fn(),
    });
    return { res, events, wctx };
  }

  it('shows the error the brief actually died on', async () => {
    const { res } = await exhaust(
      failedRetry(3, { lastError: 'tsc: Type X is not assignable to Y' }),
    );

    expect(res.state.pendingRecovery?.details[0]).toBe(
      'Last error: tsc: Type X is not assignable to Y',
    );
    expect(res.state.pendingRecovery?.facts?.validationSummary).toBe(
      'tsc: Type X is not assignable to Y',
    );
    expect(JSON.stringify(res.state.pendingRecovery)).not.toContain('lint: unexpected any');
  });

  it('falls back to the initial error when the ladder names no last error', async () => {
    const { res } = await exhaust(failedRetry(2));

    expect(res.state.pendingRecovery?.details[0]).toBe('Last error: lint: unexpected any');
    expect(res.state.pendingRecovery?.facts).not.toHaveProperty('validationStage');
  });

  it('hands the builder the implementer voice', async () => {
    const { res } = await exhaust(failedRetry(4, { lastError: 'E', handBack: 'H' }));

    expect(res.state.pendingRecovery?.details).toEqual([
      'Last error: E',
      'Attempts: 5',
      'Implementer said: H',
    ]);
  });

  it('leaves a recovery the ladder already raised untouched', async () => {
    const existing = makeRecoveryIssue({ id: 'rec_from_the_ladder' });
    const { res, events } = await exhaust(failedRetry(1, { lastError: 'E' }), existing);

    expect(res.state.pendingRecovery).toBe(existing);
    expect(events.find((e) => e.type === 'recovery_prompted')).toBeUndefined();
  });
});

describe('retryAndRecord — recovery stop points', () => {
  it('persists pending recovery when retry or escalation throws before returning a result', async () => {
    const { projectDir, sessionId } = setupProject();

    const task = makeTask({ id: 'T001' });
    let state = implementingState([task]);
    state = transition(state, { type: 'START_TASK', taskId: task.id });
    state = transition(state, { type: 'TASK_SENT' });

    const { bus, events } = makeBusRecorder();
    const planner = makePlanner({
      typedCall: scriptedTypedCall([new Error('planner crashed')]).typedCall,
    });
    const implementer = makeImplementer({
      retry: vi.fn().mockResolvedValue({ success: false, output: '', error: 'still broken' }),
    });
    const wctx = makeWorkflowContext({
      projectDir,
      sessionId,
      bus,
      planner,
      implementer,
      config: makeConfig({
        workflow: { review: 'task' },

        validation: { endChecks: false, testCommand: 'noop' },
      }),
    });

    const result = await retryAndRecord({
      wctx,
      task,
      initialError: 'initial validation failed',
      state,
      taskStartSnapshot: { head: 'HEAD', files: [], dirtyFileContents: {} },

      taskBreakdowns: [],
      setTrackedState: vi.fn(),
    });

    expect(result.completed).toBe(false);
    expect(result.state.pendingRecovery).toMatchObject({
      reason: 'planner-call-failed',
      seat: 'plan',
      taskId: 'T001',
      availableActions: ['retry-same-worker', 'skip-current-task', 'end-run'],
    });
    expect(loadState({ projectDir, sessionId })?.pendingRecovery).toMatchObject({
      reason: 'planner-call-failed',
      seat: 'plan',
      taskId: 'T001',
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'recovery_prompted',
        reason: 'planner-call-failed',
        taskId: 'T001',
        availableActions: ['retry-same-worker', 'skip-current-task', 'end-run'],
      }),
    );
  });

  it('a thrown escalation still records failed evidence', async () => {
    const { projectDir, sessionId } = setupProject();

    const task = makeTask({ id: 'T001' });
    let state = implementingState([task]);
    state = transition(state, { type: 'START_TASK', taskId: task.id });
    state = transition(state, { type: 'TASK_SENT' });

    const planner = makePlanner({
      typedCall: scriptedTypedCall([new Error('planner crashed')]).typedCall,
    });
    const implementer = makeImplementer({
      retry: vi.fn().mockResolvedValue({ success: false, output: '', error: 'still broken' }),
    });
    const wctx = makeWorkflowContext({
      projectDir,
      sessionId,
      bus: makeBusRecorder().bus,
      planner,
      implementer,
      config: makeConfig({
        workflow: { review: 'task' },

        validation: { endChecks: false, testCommand: 'noop' },
      }),
    });

    const result = await retryAndRecord({
      wctx,
      task,
      initialError: 'initial validation failed',
      state,
      taskStartSnapshot: { head: 'HEAD', files: [], dirtyFileContents: {} },

      taskBreakdowns: [],
      setTrackedState: vi.fn(),
    });

    expect(result.completed).toBe(false);
    expect(
      readEvidenceLedger({ projectDir, sessionId })?.tasks.find((t) => t.id === 'T001'),
    ).toMatchObject({ status: 'failed', method: 'failed' });
  });

  it('returns without raising recovery when retry or escalation throws an AbortError', async () => {
    const { projectDir, sessionId } = setupProject();

    const task = makeTask({ id: 'T001' });
    let state = implementingState([task]);
    state = transition(state, { type: 'START_TASK', taskId: task.id });
    state = transition(state, { type: 'TASK_SENT' });

    const { bus, events } = makeBusRecorder();
    const abortError = new Error('aborted');
    abortError.name = 'AbortError';
    const planner = makePlanner({
      typedCall: scriptedTypedCall([abortError]).typedCall,
    });
    const implementer = makeImplementer({
      retry: vi.fn().mockResolvedValue({ success: false, output: '', error: 'still broken' }),
    });
    const wctx = makeWorkflowContext({
      projectDir,
      sessionId,
      bus,
      planner,
      implementer,
      config: makeConfig({
        workflow: { review: 'task' },

        validation: { endChecks: false, testCommand: 'noop' },
      }),
    });

    const result = await retryAndRecord({
      wctx,
      task,
      initialError: 'initial validation failed',
      state,
      taskStartSnapshot: { head: 'HEAD', files: [], dirtyFileContents: {} },

      taskBreakdowns: [],
      setTrackedState: vi.fn(),
    });

    expect(result.completed).toBe(false);
    expect(result.state.pendingRecovery).toBeUndefined();
    expect(loadState({ projectDir, sessionId })?.pendingRecovery).toBeUndefined();
    expect(events.find((e) => e.type === 'recovery_prompted')).toBeUndefined();
  });

  it('adds recovery to the latest persisted state when the consult throws', async () => {
    const { projectDir, sessionId } = setupProject();

    const task = makeTask({ id: 'T001' });
    let state = implementingState([task]);
    state = transition(state, { type: 'START_TASK', taskId: task.id });
    state = transition(state, { type: 'TASK_SENT' });

    const { bus, events } = makeBusRecorder();
    const implementer = makeImplementer({
      retry: vi.fn().mockResolvedValue({
        success: false,
        error: 'retry still failed',
      }),
    });
    const planner = makePlanner({
      typedCall: scriptedTypedCall([new Error('hint planner crashed')]).typedCall,
    });
    const wctx = makeWorkflowContext({
      bus,
      implementer,
      planner,
      projectDir,
      sessionId,
      config: makeConfig({
        workflow: { review: 'task' },

        validation: { endChecks: false, testCommand: 'noop' },
      }),
    });

    const result = await retryAndRecord({
      wctx,
      task,
      initialError: 'initial validation failed',
      state,
      taskStartSnapshot: { head: 'HEAD', files: [], dirtyFileContents: {} },

      taskBreakdowns: [],
      setTrackedState: vi.fn(),
    });

    expect(result.completed).toBe(false);
    expect(implementer.retry).not.toHaveBeenCalled();
    expect(result.state.attempt).toBe(0);
    expect(result.state.pendingRecovery).toMatchObject({
      reason: 'planner-call-failed',
      seat: 'plan',
      taskId: 'T001',
      availableActions: ['retry-same-worker', 'skip-current-task', 'end-run'],
    });
    // A consult call is not an attempt on the brief, so its halt states no attempt count.
    expect(result.state.pendingRecovery?.details.some((row) => row.startsWith('Attempts'))).toBe(
      false,
    );
    expect(loadState({ projectDir, sessionId })).toMatchObject({
      attempt: 0,
      pendingRecovery: expect.objectContaining({ reason: 'planner-call-failed', seat: 'plan' }),
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'recovery_prompted',
        reason: 'planner-call-failed',
        taskId: 'T001',
      }),
    );
    // The consult rethrew the crash, so the row names the seat whose consult failed.
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'error',
        message: 'Planner consult for T001 failed: hint planner crashed',
      }),
    );
  });
});

// Captured from `codex exec --json` against an account at its usage limit; the hint call wraps it
// the way `requireCompletedCall` does.
const CODEX_LIMIT =
  "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Oct 3rd, 2026 1:02 PM.";
// Captured from `codex exec --json` (codex-cli 0.146.0, 2026-08-06) against a dead login.
const CODEX_SIGNED_OUT =
  'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.';

describe('retryAndRecord — a planner out of quota on the consult', () => {
  const config = makeConfig({
    workflow: { review: 'task' },

    planner: { kind: 'cli', tool: 'codex' },
    validation: { endChecks: false, testCommand: 'noop' },
  });

  it('states no attempt count when the consult before a dispatch fails on a brief with attempts', async () => {
    const ref = setupProject();
    await rememberDetectedTools(
      ref.projectDir,
      cliDetectionsFor('ready', ['codex', 'claude-code']),
    );
    const task = makeTask({ id: 'T002', status: 'in_progress' });
    let state = transition(implementingState([task]), { type: 'START_TASK', taskId: task.id });
    for (let i = 0; i < 3; i++)
      state = transition(state, { type: 'COUNT_ATTEMPT', taskId: task.id });
    const { bus } = makeBusRecorder();
    const failure = new Error('the planner process stopped unexpectedly');
    const planner = makePlanner({
      typedCall: (ctx) => ({
        seat: ctx.seat,
        typedOutput: 'fallback',
        canResume: false,
        invoke: async () => {
          throw failure;
        },
      }),
    });
    await expect(
      requestConsult(
        { ...ref, workspaceDir: ref.projectDir, bus, config, planner, state },
        { task, reason: 'failed', failingOutput: 'still broken' },
      ),
    ).rejects.toBe(failure);

    const result = await handleTaskPlannerCallFailure({
      wctx: makeWorkflowContext({ ...ref, config, bus }),
      task,
      state: { ...state, attempt: 0 },
      err: failure,
      label: 'Planner consult for T002 failed',
      setTrackedState: vi.fn(),
    });
    expect(result.pendingRecovery).toMatchObject({ reason: 'planner-call-failed', seat: 'plan' });
    expect(result.pendingRecovery?.details.some((row) => row.startsWith('Attempts'))).toBe(false);
  });

  async function consultHalted(
    words = CODEX_LIMIT,
    code = 'codex-turn-failed',
    runConfig: typeof config = config,
    task = makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'] }),
  ) {
    const { projectDir, sessionId } = setupProject();
    await rememberDetectedTools(projectDir, cliDetectionsFor('ready', ['codex', 'claude-code']));
    let state = implementingState([task]);
    state = transition(state, { type: 'START_TASK', taskId: task.id });
    state = transition(state, { type: 'TASK_SENT' });
    const { bus, events } = makeBusRecorder();
    const planner = makePlanner({
      typedCall: scriptedTypedCall([
        error('runner-call-failed', 'Planner escalation call failed', {
          status: 'failed',
          error: { code, message: words },
        }),
      ]).typedCall,
    });
    const result = await retryAndRecord({
      wctx: makeWorkflowContext({
        projectDir,
        sessionId,
        bus,
        planner,
        implementer: makeImplementer({
          retry: vi.fn().mockResolvedValue({ success: false, output: '', error: 'still broken' }),
        }),
        config: runConfig,
      }),
      task,
      initialError: 'initial validation failed',
      state,
      taskStartSnapshot: { head: 'HEAD', files: [], dirtyFileContents: {} },

      taskBreakdowns: [],
      setTrackedState: vi.fn(),
    });
    return { projectDir, sessionId, result, events };
  }

  it('halts on the plan seat with the reset, naming the brief, instead of exhausting it', async () => {
    const { projectDir, sessionId, result, events } = await consultHalted();

    const issue = result.state.pendingRecovery;
    expect(result.completed).toBe(false);
    expect(issue).toMatchObject({
      reason: 'runner-usage-limit',
      seat: 'plan',
      taskId: 'T001',
      files: ['src/alpha.ts'],
      affectedTaskIds: ['T001'],
      switchSeat: { seat: 'plan', candidates: [{ tool: 'claude-code' }] },
      availableActions: [
        'retry-same-worker',
        'switch-seat',
        'retry-later',
        'skip-current-task',
        'end-run',
      ],
      recommendedAction: 'switch-seat',
      facts: { tool: 'OpenAI Codex CLI' },
    });
    expect(new Date(issue?.resetAt ?? '')).toEqual(new Date(2026, 9, 3, 13, 2));
    expect(issue?.details).toEqual([
      `OpenAI Codex CLI reported: ${CODEX_LIMIT}`,
      'no fallback set',
      'The planner could not answer the consult for T001.',
    ]);
    expect(issue?.message).toContain('hit its usage limit');
    expect(loadState({ projectDir, sessionId })?.pendingRecovery?.reason).toBe(
      'runner-usage-limit',
    );
    // The error row is the halt's own, as on the PLAN and REVIEW seats: the halt's message, then
    // the tool's words. It carries the reset for the row to spell, so codex's words drop theirs.
    const published = events.find((event) => event.type === 'error');
    expect(published?.type === 'error' && published.resetAt).toBe(issue?.resetAt);
    const row = published?.type === 'error' ? published.message : '';
    expect(row).toBe(
      `${issue?.message} (OpenAI Codex CLI reported: You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits.)`,
    );
    expect(row).not.toMatch(/13:02|1:02 PM|try again/);
    expect(
      readEvidenceLedger({ projectDir, sessionId })?.tasks.find((t) => t.id === 'T001'),
    ).toMatchObject({ status: 'failed', method: 'failed' });
  });

  it("halts a fix task's consult on the plan seat with a reviewer configured, naming the brief", async () => {
    const { result } = await consultHalted(
      CODEX_LIMIT,
      'codex-turn-failed',
      {
        ...config,
        reviewer: {
          kind: 'cli',
          tool: 'claude-code',
        },
      },
      makeTask({
        id: 'T001',
        suggestedFiles: ['src/alpha.ts'],
        fix: { cycle: 1, findings: [{ id: 'F1', text: 'Fix the greeting', acceptance: null }] },
      }),
    );

    expect(result.state.pendingRecovery).toMatchObject({
      reason: 'runner-usage-limit',
      seat: 'plan',
      taskId: 'T001',
      switchSeat: { seat: 'plan' },
    });
    expect(result.state.pendingRecovery?.details).toContain(
      'The planner could not answer the consult for T001.',
    );
  });

  // The consult is a PLAN-seat call, so a model the planner's tool refuses halts that seat, not
  // the brief: retrying the brief would reach the same refusal on every attempt.
  it('halts a consult on a model the planner tool refuses on the plan seat, naming the brief', async () => {
    const words = 'model not found: gpt-nope';
    const { result, events } = await consultHalted(words, 'missing-model', {
      ...config,
      planner: { ...config.planner, model: 'gpt-nope' },
    });

    const issue = result.state.pendingRecovery;
    expect(issue).toMatchObject({
      reason: 'planner-call-failed',
      seat: 'plan',
      taskId: 'T001',
      message: 'Model gpt-nope is not listed by OpenAI Codex CLI; pick a listed model',
      recommendedAction: 'switch-seat',
      switchSeat: { seat: 'plan', candidates: [{ tool: 'claude-code' }, { tool: 'codex' }] },
    });
    expect(issue?.details).toContain('The planner could not answer the consult for T001.');
    const published = events.find((event) => event.type === 'error');
    expect(published?.type === 'error' && published.message).toBe(issue?.message);
  });

  it("moves the planner block and keeps the brief's attempt on the new tool", async () => {
    const { projectDir, sessionId, result } = await consultHalted();
    const { bus, events } = makeBusRecorder();

    const moved = await switchFromCommand({
      projectDir,
      sessionId,
      state: result.state,
      candidate: { tool: 'claude-code', model: 'opus' },
      bus,
      config,
    });

    if (moved.kind !== 'switched') throw new Error('expected the swap to apply');
    expect(moved.config.planner).toMatchObject({ tool: 'claude-code', model: 'opus' });
    expect(moved.config.implementer).toEqual(config.implementer);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'seat_switched',
        seat: 'plan',
        from: { tool: 'codex' },
        to: { tool: 'claude-code', model: 'opus' },
        cause: 'runner-usage-limit',
        auto: false,
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'recovery_resolved',
        action: 'switch-seat',
        outcome: 'retry-current-task',
      }),
    );
    expect(events.map((event) => event.type)).not.toContain('task_reset');
    expect(moved.state.seatSwitches).toHaveLength(1);
    expect(moved.state.seatSwitches).toMatchObject([
      { seat: 'plan', cause: 'runner-usage-limit', auto: false },
    ]);
    expect(moved.state.tasks).toEqual(result.state.tasks);
    expect(moved.state.attempt).toBe(result.state.attempt);
    expect(moved.state.pendingRecovery).toBeUndefined();
  });

  it('halts a signed-out planner on the plan seat with the login, naming the brief', async () => {
    const { result, events } = await consultHalted(CODEX_SIGNED_OUT);

    const issue = result.state.pendingRecovery;
    expect(issue).toMatchObject({
      reason: 'runner-unauthenticated',
      seat: 'plan',
      taskId: 'T001',
      recommendedAction: 'switch-seat',
    });
    expect(issue?.availableActions).toContain('skip-current-task');
    expect(issue?.message).toContain('`codex logout` then `codex login`');
    expect(issue?.message).not.toContain('usage limit');
    expect(issue?.details).toContain(`OpenAI Codex CLI reported: ${CODEX_SIGNED_OUT}`);
    const published = events.find((event) => event.type === 'error');
    expect(published?.type === 'error' && published.message).toContain('codex login');
  });
});

describe('retry attempt outcomes', () => {
  it.each(['worktree', 'staged-copy', 'none'] as const)(
    '%s: denying all retry writes keeps the earlier attempt and raises approval-denied',
    async (strategy) => {
      const ref = setupProject({
        'package.json': '{"name":"original"}',
        'notes.txt': 'original notes',
      });
      const task = makeTask({ suggestedFiles: ['earlier.ts', 'package.json'] });
      const config = makeConfig({
        approval: { feedRejectionsToPlanner: true },
        workflow: { isolation: strategy, review: 'task' },
      });
      const isolation = createRunIsolation({ ...ref, strategy, onFallback: () => {} });
      try {
        const workspace = await isolation.open({ config });
        const { bus, events } = makeBusRecorder();
        const { callbacks } = makeCallbacks({
          onTieredApproval: async () => {
            writeFileSync(join(ref.projectDir, 'notes.txt'), 'unrelated user edit');
            return { decision: 'deny', reason: 'keep the original settings' };
          },
        });
        const retry = vi.fn(async ({ projectDir }: ImplementerOptions) => {
          writeFileSync(join(projectDir, 'package.json'), '{"name":"denied"}');
          return { success: true, output: 'wrote settings' };
        });
        let consults = 0;
        const wctx = makeWorkflowContext({
          ...ref,
          workspaceDir: workspace.projectDir,
          config,
          isolation,
          callbacks,
          bus,
          implementer: makeImplementer({ retry }),
          planner: makePlanner({
            typedCall: consultCallAnswering(() =>
              ++consults === 1 ? guidanceConsult() : cannotConsult(),
            ),
          }),
        });
        const taskStartSnapshot = await captureWorkspaceSnapshot(workspace.projectDir, ref);
        await withAttemptRestoreScope({
          ref,
          dir: workspace.projectDir,
          taskStartSnapshot,
          kept: briefKeptOutsideARun(taskStartSnapshot),
          run: async () =>
            writeFileSync(join(workspace.projectDir, 'earlier.ts'), 'earlier attempt bytes'),
        });
        const state = transition(
          transition(implementingState([task]), { type: 'START_TASK', taskId: task.id }),
          { type: 'TASK_SENT' },
        );
        const result = await retryAndRecord({
          wctx,
          task,
          state,
          taskStartSnapshot,
          initialError: 'first check failed',
          taskBreakdowns: [],
          setTrackedState: vi.fn(),
        });

        expect({
          reason: loadState(ref)?.pendingRecovery?.reason,
          earlier: existsSync(join(workspace.projectDir, 'earlier.ts'))
            ? readFileSync(join(workspace.projectDir, 'earlier.ts'), 'utf8')
            : 'missing',
          protectedFile: readFileSync(join(workspace.projectDir, 'package.json'), 'utf8'),
          notes: readFileSync(join(ref.projectDir, 'notes.txt'), 'utf8'),
        }).toEqual({
          reason: 'approval-denied',
          earlier: 'earlier attempt bytes',
          protectedFile: '{"name":"original"}',
          notes: 'unrelated user edit',
        });
        expect(result.state.pendingRecovery?.recommendedAction).toBe('retry-same-worker');
        expect(readEvidenceLedger(ref)?.rejections).toEqual([
          expect.objectContaining({ actionDescription: 'write package.json' }),
        ]);
        expect(consults).toBe(1);
        if (strategy === 'none') {
          const backup = join(sessionDir(ref.projectDir, ref.sessionId), 'reverted');
          const stamp = readdirSync(backup)[0];
          if (stamp === undefined) throw new Error('Missing checkout backup.');
          expect(readFileSync(join(backup, stamp, 'package.json'), 'utf8')).toBe(
            '{"name":"denied"}',
          );
        }
        expect(events).not.toContainEqual(
          expect.objectContaining({
            type: 'error',
            safety: { category: 'recovery', code: 'retry_exhausted' },
          }),
        );
      } finally {
        await isolation.dispose();
      }
    },
  );

  it('uses the completed isolated write list when a declared protected file changes after the stop', async () => {
    const ref = setupProject({ 'package.json': '{"name":"original"}' });
    const task = makeTask({
      suggestedFiles: ['package.json', 'yarn.lock'],
      protectedOperations: [{ path: 'yarn.lock', operation: 'write' }],
    });
    const initialState = implementingState([task]);
    const { bus } = makeBusRecorder();
    persistApprovalEvidence({
      wctx: { ...ref, bus },
      state: initialState,
      decision: { allow: true, confirmApprovals: planConfirmations([task], ref.projectDir) },
    });
    const stop = new AbortController();
    const isolation = createRunIsolation({ ...ref, strategy: 'worktree', onFallback: () => {} });
    onTestFinished(() => isolation.dispose());
    const config = makeNoValidationConfig({ workflow: { isolation: 'worktree', review: 'task' } });
    const { projectDir: dir } = await isolation.open({ config });
    const workspace = {
      kind: 'worktree' as const,
      path: dir,
      base: { snapshotId: 'base', head: null },
    };
    const wctx = makeWorkflowContext({
      ...ref,
      config,
      isolation,
      workspaceDir: dir,
      signal: stop.signal,
      callbacks: makeCallbacks({
        onTieredApproval: async () => {
          stop.abort();
          return { decision: 'deny', reason: WORKFLOW_CANCEL_REASON_USER };
        },
      }).callbacks,
      implementer: makeImplementer({
        capabilities: { writesFiles: 'direct' },
        implement: async ({ projectDir }) => {
          writeFileSync(join(projectDir, 'package.json'), '{"name":"build"}');
          return { success: true, output: 'changed the manifest' };
        },
      }),
    });
    const state = await runSingleTask({
      wctx,
      task,
      index: 0,
      totalTasks: 1,
      taskBreakdowns: [],
      setTrackedState: vi.fn(),
      setCurrentTask: vi.fn(),
      state: { ...implementingState([task]), workspace },
    });
    const path = join(dir, 'yarn.lock');
    writeFileSync(path, 'operator bytes');
    await expect(restoreInterruptedBuildWrites(ref, state, workspace, 'continue')).rejects.toThrow(
      'yarn.lock',
    );
    const postpone = vi.fn(
      async () => ({ decision: 'deny', reason: WORKFLOW_CANCEL_REASON_USER }) as const,
    );
    await expect(
      restoreInterruptedBuildWrites(ref, state, workspace, 'continue', postpone),
    ).rejects.toThrow('yarn.lock');
    expect(postpone).toHaveBeenCalledOnce();
    const excluded = await restoreInterruptedBuildWrites(ref, state, workspace, 'end-run');
    expect(excluded).toEqual(['yarn.lock']);
    expect(readFileSync(path, 'utf8')).toBe('operator bytes');
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe('{"name":"original"}');
  });

  it.each(['pending', 'unrelated', 'moved'] as const)(
    'closes a parked confirmation with a later edit to a %s lockfile',
    async (lockfile) => {
      const original = setupProject({ 'package.json': '{"name":"original"}' });
      let ref = original;
      const task = makeTask({ suggestedFiles: ['work.ts', 'package.json'] });
      const { bus, events } = makeBusRecorder();
      const stop = new AbortController();
      const wctx = makeWorkflowContext({
        ...ref,
        bus,
        config: makeNoValidationConfig({ workflow: { isolation: 'none', review: 'task' } }),
        callbacks: makeCallbacks({
          onTieredApproval: async () => {
            stop.abort();
            return { decision: 'deny', reason: WORKFLOW_CANCEL_REASON_USER };
          },
        }).callbacks,
        implementer: makeImplementer({
          capabilities: { writesFiles: 'direct' },
          implement: async ({ projectDir }) => {
            writeFileSync(join(projectDir, 'package.json'), '{"name":"build"}');
            if (lockfile === 'pending') writeFileSync(join(projectDir, 'yarn.lock'), 'BUILD');
            writeFileSync(join(projectDir, 'work.ts'), 'ordinary work');
            return { success: true, output: 'edits' };
          },
        }),
        signal: stop.signal,
      });
      onTestFinished(() => wctx.isolation.dispose());
      const state = await runSingleTask({
        wctx,
        task,
        index: 0,
        totalTasks: 1,
        taskBreakdowns: [],
        setTrackedState: vi.fn(),
        setCurrentTask: vi.fn(),
        state: {
          ...implementingState([task]),
          workspace: {
            kind: 'checkout',
            path: ref.projectDir,
            base: { snapshotId: 'base', head: null },
          },
        },
      });
      const parked = await parkStoppedRun({ ...ref, bus }, state, false);
      expect((await pendingCheckoutApproval(ref, task))?.restoreFiles).toContain('package.json');
      if (lockfile === 'moved') {
        const moved = original.projectDir + '-moved';
        renameSync(original.projectDir, moved);
        ref = { ...original, projectDir: moved };
        onTestFinished(() => renameSync(moved, original.projectDir));
      }
      writeFileSync(join(ref.projectDir, 'yarn.lock'), 'operator bytes');
      const close = closeRunIfOpen({ ...ref, bus }, parked);
      if (lockfile === 'pending') {
        await expect(close).rejects.toThrow(/yarn.lock/);
        const pending = await pendingCheckoutApproval(ref, task);
        expect(pending?.restoreFiles).toContain('yarn.lock');
        expect(pending?.restoreFiles).not.toContain('package.json');
      } else {
        expect((await close).closedNow).toBe(true);
      }
      const warning = events.find((e) => e.type === 'warning' && e.message.includes('reverted/'));
      expect(warning).toMatchObject({ message: expect.stringContaining('package.json') });
      expect(readFileSync(join(ref.projectDir, 'package.json'), 'utf8')).toBe(
        '{"name":"original"}',
      );
      expect(readFileSync(join(ref.projectDir, 'yarn.lock'), 'utf8')).toBe('operator bytes');
      expect(readFileSync(join(ref.projectDir, 'work.ts'), 'utf8')).toBe('ordinary work');
    },
  );

  it.each(['first', 'guided', 'correction', 'stop at prompt', 'stop mid-call'] as const)(
    'a checkout stopped on %s settles its protected write before the next BUILD',
    async (attempt) => {
      const ref = setupProject({ 'package.json': '{"name":"original"}' });
      const task = makeTask({
        suggestedFiles: ['work.ts', 'package.json'],
        checks: [{ id: 'K1', kind: 'cmd', value: 'tsc --noEmit' }],
      });
      const { bus } = makeBusRecorder();
      const stop = new AbortController();
      const duringCall = attempt === 'stop mid-call';
      const duringPrompt = attempt === 'stop at prompt';
      const firstAttempt = attempt === 'first' || duringCall || duringPrompt;
      const approveOnContinue = !duringCall && !duringPrompt;
      let continuing = false;
      const ask = vi.fn(async () => {
        if (continuing && approveOnContinue) {
          return {
            decision: 'confirm',
            phrase: CONFIRM_PHRASE,
            reason: 'reviewed on Continue',
          } as const;
        }
        if (duringPrompt && !continuing) stop.abort();
        return {
          decision: 'deny',
          reason: continuing ? 'keep the original' : WORKFLOW_CANCEL_REASON_USER,
        } as const;
      });
      const implement = vi.fn(async ({ projectDir }: ImplementerOptions) => {
        if (!continuing && firstAttempt) {
          writeFileSync(join(projectDir, 'package.json'), '{"name":"protected"}');
          if (duringPrompt) writeFileSync(join(projectDir, 'work.ts'), 'kept before Stop');
          if (duringCall) {
            stop.abort();
            throw new DOMException('Stopped', 'AbortError');
          }
        } else {
          writeFileSync(join(projectDir, 'work.ts'), continuing ? 'resumed' : 'earlier');
        }
        return { success: true, output: 'BUILD edit' };
      });
      const retry = vi.fn(async ({ projectDir }: ImplementerOptions) => {
        writeFileSync(join(projectDir, 'package.json'), '{"name":"protected"}');
        return { success: true, output: 'BUILD retry edit' };
      });
      const config = makeNoValidationConfig({ workflow: { isolation: 'none', review: 'task' } });
      const checks = vi.spyOn(commandRunner, 'runCommand').mockImplementation(async () => {
        if (continuing && duringPrompt) {
          expect(readFileSync(join(ref.projectDir, 'package.json'), 'utf8')).toBe(
            '{"name":"original"}',
          );
        }
        if (!continuing && attempt === 'guided') {
          throw processError.exitCode({
            command: 'tsc',
            code: 2,
            stderr: 'first check failed',
            output: '',
          });
        }
        if (!continuing && attempt === 'correction') {
          const state = loadState(ref);
          if (state === null) throw new Error('Missing state during checks.');
          enqueueUserMessage({
            ...ref,
            state,
            bus,
            phase: state.phase,
            message: plainUserMessage('Preserve the original settings.'),
            reviewNone: false,
          });
        }
        return { stdout: '', stderr: '', code: 0 };
      });
      try {
        const wctx = makeWorkflowContext({
          ...ref,
          bus,
          config,
          callbacks: makeCallbacks({ onTieredApproval: ask }).callbacks,
          implementer: makeImplementer({
            implement,
            retry,
            capabilities: { writesFiles: 'direct' },
          }),
          planner: makePlanner({ typedCall: consultCallAnswering(() => guidanceConsult()) }),
          signal: stop.signal,
        });
        onTestFinished(() => wctx.isolation.dispose());
        const input = {
          wctx,
          task,
          index: 0,
          totalTasks: 1,
          taskBreakdowns: [],
          setTrackedState: vi.fn(),
          setCurrentTask: vi.fn(),
        };
        const cut = await runSingleTask({ ...input, state: implementingState([task]) });
        const parked = stop.signal.aborted
          ? await parkStoppedRun({ ...ref, bus }, cut, false)
          : cut;
        expect(parked.pendingRecovery).toBeUndefined();
        expect(parked.interruptedStep).toMatchObject({
          source: 'user',
          step: { kind: 'brief', taskId: task.id },
        });
        expect(loadState(ref)?.interruptedStep).toEqual(parked.interruptedStep);
        expect(parked.lineages?.T001?.attemptFailures?.map(({ attempt }) => attempt) ?? []).toEqual(
          attempt === 'guided' ? [1] : [],
        );
        const beforeContinue = readEvidenceLedger(ref)?.rejections ?? [];
        if (duringCall) {
          expect(beforeContinue).toContainEqual(
            expect.objectContaining({
              actionDescription: 'write package.json',
              reason: 'APPROVAL_REQUIRED',
            }),
          );
        } else expect(beforeContinue).toEqual([]);
        const initialPrompts = duringCall ? 0 : 1;
        expect(ask).toHaveBeenCalledTimes(initialPrompts);
        expect(checks).toHaveBeenCalledTimes(firstAttempt ? 0 : 1);
        expect(retry).toHaveBeenCalledTimes(firstAttempt ? 0 : 1);
        expect(readFileSync(join(ref.projectDir, 'package.json'), 'utf8')).toBe(
          duringCall ? '{"name":"original"}' : '{"name":"protected"}',
        );

        continuing = true;
        await wctx.isolation.dispose();
        const reopened = createRunIsolation({ ...ref, strategy: 'none', onFallback: () => {} });
        onTestFinished(() => reopened.dispose());
        const resumed = transitionAndSave(ref, parked, { type: 'RESUME_STEP' });
        const finished = await runSingleTask({
          ...input,
          state: resumed,
          wctx: { ...wctx, isolation: reopened, signal: undefined },
        });
        if (duringCall) expect(ask).not.toHaveBeenCalled();
        else {
          expect(ask).toHaveBeenCalledTimes(initialPrompts + 1);
          expect(ask).toHaveBeenLastCalledWith(
            expect.objectContaining({ actionDescription: 'write package.json' }),
          );
        }
        const evidence = readEvidenceLedger(ref);
        expect(readFileSync(join(ref.projectDir, 'package.json'), 'utf8')).toBe(
          approveOnContinue ? '{"name":"protected"}' : '{"name":"original"}',
        );
        if (approveOnContinue) {
          expect(evidence?.approvals).toContainEqual(
            expect.objectContaining({ actionDescription: 'write package.json' }),
          );
          expect(finished.tasks[0]?.status).toBe('done');
          expect(readFileSync(join(ref.projectDir, 'work.ts'), 'utf8')).toBe('resumed');
        } else {
          expect(evidence?.rejections).toContainEqual(
            expect.objectContaining({ actionDescription: 'write package.json' }),
          );
          expect(finished.tasks[0]?.status).toBe('done');
          expect(checks).toHaveBeenCalledTimes(1);
        }
      } finally {
        checks.mockRestore();
      }
    },
  );

  it.each([
    ['first', 'cancel', false],
    ['first', 'stop', true],
    ['guided', 'cancel', true],
    ['guided', 'stop', false],
    ['correction', 'cancel', false],
    ['correction', 'stop', true],
  ] as const)(
    'checkout preserves each %s attempt decision across %s and another Stop (concurrent edit: %s)',
    async (attempt, stopKind, concurrentEdit) => {
      const files: [string, ...string[]] = [
        '.env',
        'go.mod',
        'package.json',
        'pnpm-lock.yaml',
        'work.ts',
        'yarn.lock',
      ];
      const ref = setupProject(Object.fromEntries(files.map((file) => [file, 'original'])));
      const task = makeTask({
        suggestedFiles: files,
        protectedOperations: [{ path: 'go.mod', operation: 'write' }],
        checks: [{ id: 'K1', kind: 'cmd', value: 'tsc --noEmit' }],
      });
      const initialState = implementingState([task]);
      const { bus } = makeBusRecorder();
      const config = makeNoValidationConfig({ workflow: { isolation: 'none', review: 'task' } });
      persistApprovalEvidence({
        wctx: { ...ref, bus },
        state: initialState,
        decision: { allow: true, confirmApprovals: planConfirmations([task], ref.projectDir) },
      });
      const read = (file: string) => readFileSync(join(ref.projectDir, file), 'utf8');
      const approvals = () =>
        readEvidenceLedger(ref)?.approvals?.map((row) => row.actionDescription) ?? [];
      const rejections = () =>
        readEvidenceLedger(ref)?.rejections?.map((row) => row.actionDescription) ?? [];
      const confirm = { decision: 'confirm', phrase: CONFIRM_PHRASE, reason: 'reviewed' } as const;
      const cancel = { decision: 'deny', reason: WORKFLOW_CANCEL_REASON_USER } as const;
      const writeAll = (projectDir: string) => {
        for (const file of files) writeFileSync(join(projectDir, file), 'BUILD bytes');
        return { success: true, output: 'BUILD edit' };
      };
      let entry = 0;
      const stop = new AbortController();
      const ask = vi.fn(
        async ({ actionDescription }: TieredApprovalRequest): Promise<TieredApprovalResponse> => {
          if (entry === 0) {
            if (actionDescription === 'write .env') {
              if (concurrentEdit) writeFileSync(join(ref.projectDir, '.env'), 'operator bytes');
              return { decision: 'deny', reason: 'keep settings' };
            }
            if (actionDescription === 'write package.json') {
              expect.soft(rejections()).toEqual(['write .env']);
              return confirm;
            }
            expect.soft(approvals()).toEqual(['write go.mod', 'write package.json']);
            if (stopKind === 'stop') stop.abort();
            return cancel;
          }
          if (entry === 1 && actionDescription === 'write yarn.lock') return cancel;
          return confirm;
        },
      );
      const implement = vi.fn(async ({ projectDir }: ImplementerOptions) => {
        if (entry === 0 && attempt === 'first') return writeAll(projectDir);
        return { success: true, output: 'BUILD kept the files' };
      });
      const retry = vi.fn(async ({ projectDir }: ImplementerOptions) => writeAll(projectDir));
      const checks = vi.spyOn(commandRunner, 'runCommand').mockImplementation(async () => {
        if (entry === 0 && attempt === 'guided') {
          throw processError.exitCode({ command: 'tsc', code: 2, stderr: 'red', output: '' });
        }
        if (entry === 0 && attempt === 'correction') {
          const state = loadState(ref);
          if (state === null) throw new Error('Missing state during checks.');
          enqueueUserMessage({
            ...ref,
            state,
            bus,
            phase: state.phase,
            message: plainUserMessage('Fix the settings.'),
            reviewNone: false,
          });
        }
        return { stdout: '', stderr: '', code: 0 };
      });
      const wctx = makeWorkflowContext({
        ...ref,
        config,
        bus,
        callbacks: makeCallbacks({ onTieredApproval: ask }).callbacks,
        implementer: makeImplementer({ implement, retry, capabilities: { writesFiles: 'direct' } }),
        planner: makePlanner({ typedCall: consultCallAnswering(() => guidanceConsult()) }),
      });
      const run = async (state: typeof initialState, signal?: AbortSignal) => {
        ask.mockClear();
        const isolation = createRunIsolation({ ...ref, strategy: 'none', onFallback: () => {} });
        try {
          const result = await runSingleTask({
            wctx: { ...wctx, isolation, signal },
            task,
            state,
            index: 0,
            totalTasks: 1,
            taskBreakdowns: [],
            setTrackedState: vi.fn(),
            setCurrentTask: vi.fn(),
          });
          return signal?.aborted ? await parkStoppedRun({ ...ref, bus }, result, false) : result;
        } finally {
          await isolation.dispose();
        }
      };
      const prompts = () => ask.mock.calls.map(([request]) => request.actionDescription);
      try {
        let state = await run(initialState, stop.signal);
        expect(prompts()).toEqual(['write .env', 'write package.json', 'write pnpm-lock.yaml']);
        expect.soft(read('.env')).toBe(concurrentEdit ? 'operator bytes' : 'original');
        expect.soft(rejections()).toEqual(['write .env']);
        expect.soft(approvals()).toEqual(['write go.mod', 'write package.json']);
        expect(read('pnpm-lock.yaml')).toBe('BUILD bytes');
        expect(read('yarn.lock')).toBe('BUILD bytes');
        expect(retry).toHaveBeenCalledTimes(attempt === 'first' ? 0 : 1);

        entry = 1;
        state = await run(transitionAndSave(ref, state, { type: 'RESUME_STEP' }));
        expect.soft(prompts()).toEqual(['write pnpm-lock.yaml', 'write yarn.lock']);
        expect
          .soft(approvals())
          .toEqual(['write go.mod', 'write package.json', 'write pnpm-lock.yaml']);
        expect(state.pendingRecovery).toBeUndefined();
        expect(state.interruptedStep?.step).toMatchObject({ kind: 'brief', taskId: task.id });

        entry = 2;
        state = await run(transitionAndSave(ref, state, { type: 'RESUME_STEP' }));
        expect.soft(prompts()).toEqual(['write yarn.lock']);
        expect
          .soft(approvals())
          .toEqual([
            'write go.mod',
            'write package.json',
            'write pnpm-lock.yaml',
            'write yarn.lock',
          ]);
        expect.soft(rejections()).toEqual(['write .env']);
        expect.soft(read('.env')).toBe(concurrentEdit ? 'operator bytes' : 'original');
        if (!concurrentEdit) {
          const reverted = join(sessionDir(ref.projectDir, ref.sessionId), 'reverted');
          const backups = existsSync(reverted)
            ? readdirSync(reverted).map((stamp) => join(reverted, stamp, '.env'))
            : [];
          expect
            .soft(backups.filter(existsSync).map((path) => readFileSync(path, 'utf8')))
            .toEqual(['BUILD bytes']);
        }
        expect(state.tasks[0]?.status).toBe('done');
        for (const file of files.slice(1)) expect(read(file)).toBe('BUILD bytes');
      } finally {
        checks.mockRestore();
      }
    },
  );

  it.each([
    ['sign-out', new Error('Unauthenticated: please log in'), 'runner-unauthenticated'],
    ['usage limit', new Error("You've hit your usage limit"), 'runner-usage-limit'],
    [
      'admission failure',
      cliToolCheckError.failed('claude-code', {
        message: 'Claude Code no longer passes the runner check.',
        fix: 'Repair the installation.',
      }),
      'runner-check-failed',
    ],
    ['generic failure', new Error('BUILD stopped unexpectedly'), 'retry-exhausted'],
  ] as const)(
    'a classified BUILD recheck throw names the effective BUILD tool and switch target: %s',
    async (_name, failure, reason) => {
      const ref = setupProject();
      await rememberDetectedTools(
        ref.projectDir,
        cliDetectionsFor('ready', ['claude-code', 'codex']),
      );
      const task = makeTask();
      const state = transition(
        transition(implementingState([task]), { type: 'START_TASK', taskId: task.id }),
        { type: 'TASK_SENT' },
      );
      const wctx = makeWorkflowContext({
        ...ref,
        config: makeConfig({
          planner: { kind: 'cli', tool: 'codex' },
          implementer: { kind: 'cli', tool: 'claude-code' },
        }),
        planner: makePlanner({ typedCall: consultCallAnswering(() => guidanceConsult()) }),
        implementer: makeImplementer({ retry: vi.fn().mockRejectedValue(failure) }),
      });
      await retryAndRecord({
        wctx,
        task,
        state,
        initialError: 'first check failed',
        taskStartSnapshot: await captureWorkspaceSnapshot(wctx.workspaceDir, wctx),
        taskBreakdowns: [],
        setTrackedState: vi.fn(),
      });
      expect(loadState(ref)?.pendingRecovery).toMatchObject(
        reason === 'retry-exhausted'
          ? { reason }
          : {
              reason,
              seat: 'build',
              facts: { tool: 'Claude Code CLI' },
              switchSeat: {
                seat: 'build',
                candidates: expect.arrayContaining([expect.objectContaining({ tool: 'codex' })]),
              },
            },
      );
    },
  );
});

it('a state-save failure propagates', async () => {
  const task = makeTask();
  const state = transition(
    transition(implementingState([task]), { type: 'START_TASK', taskId: task.id }),
    { type: 'TASK_SENT' },
  );
  const failure = sessionError.fileNotSaved('state.json', new Error('disk full'));
  const wctx = makeWorkflowContext({
    planner: makePlanner({ typedCall: consultCallAnswering(() => guidanceConsult()) }),
    implementer: makeImplementer({ retry: vi.fn().mockRejectedValue(failure) }),
  });
  await expect(
    retryAndRecord({
      wctx,
      task,
      state,
      initialError: 'first check failed',
      taskStartSnapshot: await captureWorkspaceSnapshot(wctx.workspaceDir, wctx),
      taskBreakdowns: [],
      setTrackedState: vi.fn(),
    }),
  ).rejects.toBe(failure);
  expect(loadState(wctx)?.pendingRecovery).toBeUndefined();
});
