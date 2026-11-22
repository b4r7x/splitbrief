import { executableReceipt } from '#testing/helpers/custom-command-based.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCliPrompt } from '#testing/helpers/prompt-cli-script.js';
import {
  makeBusRecorder,
  makeCallbacks,
  makePlanner,
  makeWctx,
  TEST_METADATA,
  TEST_SINKS,
} from '#testing/helpers/orchestrator-factories.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeRunnerCallResult } from '#testing/helpers/factories/runner-call.js';
import { cliDetectionsFor, rememberDetectedTools } from '#testing/helpers/factories/detection.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import type { CliToolId } from '../../../core/runners/cli-tool/types.js';
import { ensureSessionDir } from '../../../core/sessions/spec-files.js';
import { createInitialState, transition } from '../../../core/state/machine.js';
import { loadState } from '../../../core/state/persistence.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { deriveRunStatus } from '../../../core/sessions/run/status.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { abortError, composeAbortSignal } from '../../../utils/abort.js';
import { WORKFLOW_USER_CANCELLED_ABORT_REASON } from '../../events/workflow-cancel.js';
import { error } from '../../../utils/error.js';
import { runnerCallInterruptedStatus } from '../../calls/status.js';
import { createPlannerBase, type PlannerBaseConfig } from '../../planners/base.js';
import { createCommandPlanner } from '../../planners/command-invoke.js';
import type { Planner } from '../../planners/types.js';
import { apiContextError } from '../../providers/api/context-diagnostic.js';
import { streamCompletion } from '../../providers/openai-stream/completion.js';
import { interruptedError } from '../../planners/claude-code/invoke.js';
import type { PlannerCallbacksContext } from '../types.js';

import { handlePlanningFailure } from './failure.js';
import { runPlanningSession } from './session.js';
import { createCliPlanner } from '../../planners/cli.js';
import { callPlanner } from '#testing/helpers/planner-call.js';
import { prependPath, trustedShimGate } from '#testing/helpers/command-shim.js';
import { CURSOR_MODEL_REFUSAL, writeCursorRefusalShim } from '#testing/helpers/cursor-refusal.js';
import { admittedCliSeat } from '#testing/helpers/runner-gate.js';
import { plainUserMessage } from '../../../core/types/user-input.js';
import { createWriteSequencer } from '../../../utils/serial-executor.js';
import * as confined from '../../../lib/fs/confined.js';
import { CATALOG_CACHE_PATH } from '../../detection/cache/schema.js';
import { planningMutationError } from '../../planners/mutation-error.js';
import { settleMidCallDeliveries } from '../queue/mid-call.js';
import { createQueueHandler } from '../queue/submit.js';
import { transitionAndSave } from '../state-ops/transition.js';
import { isolateCliPathPerTest } from '#testing/helpers/cli-path-fixture.js';

isolateCliPathPerTest();

let dirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs) cleanupTempDir(dir);
  dirs = [];
});

function setupProject(): { projectDir: string; sessionId: string } {
  const projectDir = createTempDir('planning-failure-test');
  dirs.push(projectDir);
  const sessionId = 'sess-planning-failure';
  ensureSessionDir(projectDir, sessionId);
  return { projectDir, sessionId };
}

describe('handlePlanningFailure', () => {
  const foregroundFailures = [
    ['ordinary', new Error('foreground planner failed')],
    [
      'insufficient-context',
      apiContextError({
        code: 'insufficient-context',
        seat: 'plan',
        cause: 'input-budget',
        missingSections: ['src/hello.ts'],
      }),
    ],
  ] as const;
  const discoveryStates = [
    'saved halt',
    'pending write',
    'clean delivery',
    'no delivery',
    'closed',
  ] as const;

  describe.each(foregroundFailures)('%s failure during recovery discovery', (_branch, err) => {
    it.each(discoveryStates)('uses the current run state after %s', async (row) => {
      const ref = setupProject();
      await rememberDetectedTools(ref.projectDir, []);
      const state = transitionAndSave(ref, createInitialState('feature'), { type: 'START' });
      const { bus, events } = makeBusRecorder();
      const config = makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } });
      const discovery = Promise.withResolvers<void>();
      const releaseDiscovery = Promise.withResolvers<void>();
      const delivery = Promise.withResolvers<void>();
      const releaseDelivery = Promise.withResolvers<void>();
      const mutation = planningMutationError.unexpectedMutations(['queued-edit.txt']);
      const read = confined.confinedReadFileAsync;
      const pauseRead = vi
        .spyOn(confined, 'confinedReadFileAsync')
        .mockImplementation((dir, path) => {
          if (dir !== ref.projectDir || path !== CATALOG_CACHE_PATH) return read(dir, path);
          pauseRead.mockRestore();
          discovery.resolve();
          return releaseDiscovery.promise.then(() => read(dir, path));
        });
      let tracked = state;
      const submit = createQueueHandler({
        ...ref,
        config,
        bus,
        serialize: createWriteSequencer(),
        getState: () => tracked,
        setState: (next) => {
          tracked = next;
        },
        planner: makePlanner({
          injectUserTurn: async () => {
            delivery.resolve();
            await releaseDelivery.promise;
            if (row !== 'clean delivery') throw mutation;
            return { status: 'delivered', usage: null };
          },
        }),
      });
      const foreground = handlePlanningFailure({
        ...ref,
        err,
        state,
        wctx: makeWctx({ ...ref, bus, config }),
      });

      try {
        expect(await Promise.race([discovery.promise, foreground])).toBeUndefined();
        if (row === 'closed') {
          tracked = transitionAndSave(ref, tracked, { type: 'CLOSE_RUN' });
        } else if (row === 'no delivery') {
          tracked = transitionAndSave(ref, tracked, {
            type: 'SET_PLANNER_SESSION_ID',
            sessionId: 'latest-thread',
          });
        } else {
          expect(
            await submit(plainUserMessage('queued during discovery'), 'planning'),
          ).toMatchObject({
            status: 'accepted',
          });
          await delivery.promise;
        }

        if (row === 'saved halt') {
          releaseDelivery.resolve();
          await settleMidCallDeliveries(ref);
          expect(loadState(ref)?.pendingRecovery?.message).toContain(mutation.message);
        }
        releaseDiscovery.resolve();
        if (row === 'pending write' || row === 'clean delivery') {
          const checkpoint = Promise.withResolvers<'waiting'>();
          setImmediate(() => checkpoint.resolve('waiting'));
          expect(await Promise.race([foreground, checkpoint.promise])).toBe('waiting');
          releaseDelivery.resolve();
        }

        const result = await foreground;
        const saved = loadState(ref);
        const notices = events.filter((event) => event.type === 'error');
        const prompts = events.filter((event) => event.type === 'recovery_prompted');
        if (row === 'closed') {
          expect(result.outcome).toBe('closed');
          expect(saved?.closed).toEqual(tracked.closed);
          expect(saved?.pendingRecovery).toBeUndefined();
          expect(notices).toEqual([]);
          expect(prompts).toEqual([]);
          return;
        }

        expect(result.outcome).toBe('halted');
        const cause = row === 'saved halt' || row === 'pending write' ? mutation : err;
        expect(saved?.pendingRecovery?.message).toContain(cause.message);
        expect(result.state.pendingRecovery).toEqual(saved?.pendingRecovery);
        expect(notices.map((event) => event.message)).toEqual([saved?.pendingRecovery?.message]);
        expect(prompts).toHaveLength(1);
        if (row === 'clean delivery') expect(saved?.messageQueue[0]?.deliveredViaNative).toBe(true);
        if (row === 'no delivery') expect(saved?.plannerSessionId).toBe('latest-thread');
      } finally {
        releaseDelivery.resolve();
        releaseDiscovery.resolve();
        await Promise.allSettled([foreground, settleMidCallDeliveries(ref)]);
        pauseRead.mockRestore();
      }
    });
  });

  it('gives aborted PLAN writes the same saved recovery actions as ordinary PLAN writes', async () => {
    vi.stubEnv('PATH', '/usr/bin:/bin');
    for (const replacement of [false, true]) {
      const actions = replacement
        ? ['retry-same-worker', 'switch-seat', 'end-run']
        : ['retry-same-worker', 'end-run'];
      for (const aborted of [false, true]) {
        const ref = setupProject();
        await rememberDetectedTools(
          ref.projectDir,
          cliDetectionsFor('ready', replacement ? ['claude-code', 'codex'] : ['claude-code']),
        );
        const state = transitionAndSave(ref, createInitialState('feature'), { type: 'START' });
        const config = makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } });
        const err = planningMutationError.unexpectedMutations(['foreground-edit.txt']);
        const result = await handlePlanningFailure({
          ...ref,
          state,
          err,
          wctx: makeWctx({ ...ref, config, signal: aborted ? AbortSignal.abort() : undefined }),
        });
        expect(result.outcome).toBe('halted');
        expect(
          loadState(ref)?.pendingRecovery,
          `aborted=${aborted}, replacement=${replacement}`,
        ).toMatchObject({
          message: expect.stringContaining(err.message),
          availableActions: actions,
        });
      }
    }
  });

  it.each([true, false])(
    'publishes PLAN advice only without an automatic intent: %s',
    async (auto) => {
      const ref = setupProject();
      await rememberDetectedTools(
        ref.projectDir,
        cliDetectionsFor('ready', ['opencode', 'claude-code']),
      );
      const config = makeConfig({
        planner: {
          kind: 'cli',
          tool: 'opencode',
          model: 'deepseek/deepseek-flash',
          ...(auto && { fallback: { tool: 'claude-code', model: 'sonnet' } }),
        },
      });
      writeConfig(ref.projectDir, config);
      const { bus, events } = makeBusRecorder();
      const result = await handlePlanningFailure({
        ...ref,
        state: { ...createInitialState('feature'), phase: 'planning' },
        err: new Error('provider.quota: Insufficient Balance'),
        wctx: makeWctx({ ...ref, bus, config }),
      });
      expect(result.state.pendingRecovery?.switchSeat?.auto !== undefined).toBe(auto);
      expect(result.state.pendingRecovery?.message).toContain('Add credit');
      const rows = events.filter((event) => event.type === 'error');
      expect(rows).toHaveLength(1);
      if (auto) expect(rows[0]?.message).toBe('Balance spent on deepseek (OpenCode CLI)');
      else expect(rows[0]?.message).toContain('change the PLAN tool');
    },
  );

  it.each([true, false])(
    'halts a Cursor PLAN seat that refuses the account as Seat down, automatic switch: %s',
    async (auto) => {
      const ref = setupProject();
      const shimDir = createTempDir('planning-failure-cursor-shim');
      dirs.push(shimDir);
      writeCursorRefusalShim(shimDir);
      const restorePath = prependPath(shimDir);
      try {
        await rememberDetectedTools(
          ref.projectDir,
          cliDetectionsFor('ready', ['cursor', 'claude-code']),
        );
        const config = makeConfig({
          planner: {
            kind: 'cli',
            tool: 'cursor',
            model: 'claude-haiku-5-5-thinking-high',
            ...(auto && { fallback: { tool: 'claude-code', model: 'sonnet' } }),
          },
        });
        writeConfig(ref.projectDir, config);
        const planner = createCliPlanner({
          config,
          cliSeat: admittedCliSeat(trustedShimGate({ dir: shimDir, tool: 'cursor' })),
        });
        const err = await callPlanner(planner, {
          prompt: 'plan a change',
          projectDir: ref.projectDir,
          callbacks: { onOutput: () => {} },
        }).catch((caught: unknown) => caught);
        const { bus, events } = makeBusRecorder();

        const result = await handlePlanningFailure({
          ...ref,
          state: { ...createInitialState('feature'), phase: 'planning' },
          err,
          wctx: makeWctx({ ...ref, bus, config }),
        });

        expect(result.state.pendingRecovery?.reason).toBe('runner-usage-limit');
        expect(result.state.pendingRecovery?.switchSeat?.auto !== undefined).toBe(auto);
        expect(result.state.pendingRecovery?.details.join('\n')).toContain(CURSOR_MODEL_REFUSAL);
        const rows = events.filter((event) => event.type === 'error');
        if (auto) {
          expect(rows[0]?.message).toBe('Access refused by Cursor Agent CLI');
        } else {
          expect(rows[0]?.message).toContain(
            'Check what the Cursor Agent CLI account allows, or change the PLAN tool',
          );
        }
      } finally {
        restorePath();
      }
    },
  );

  it('offers the prepared planner fallback when no config of record exists', async () => {
    vi.stubEnv('PATH', '/usr/bin:/bin');
    const ref = setupProject();
    await rememberDetectedTools(
      ref.projectDir,
      cliDetectionsFor('ready', ['codex', 'claude-code']),
    );
    const fallback = { tool: 'claude-code', model: 'sonnet' };
    const config = makeConfig({ planner: { kind: 'cli', tool: 'codex', fallback } });
    const state = { ...createInitialState('feature'), phase: 'planning' as const };
    const { bus } = makeBusRecorder();
    const result = await handlePlanningFailure({
      ...ref,
      state,
      err: new Error('Please sign in again'),
      wctx: makeWctx({ ...ref, bus, config }),
    });
    expect(result.state.pendingRecovery?.switchSeat).toMatchObject({
      seat: 'plan',
      candidates: [fallback],
    });
    expect(result.state.pendingRecovery?.facts?.fallback).toBeDefined();
  });

  it('aborted planning publishes no `error` event; non-abort failures still do', async () => {
    const { projectDir, sessionId } = setupProject();
    await rememberDetectedTools(projectDir, []);
    const state = { ...createInitialState('feature'), phase: 'planning' as const };
    const { bus: abortBus, events: abortEvents } = makeBusRecorder();

    await handlePlanningFailure({
      err: error('operation-aborted', 'workflow-rewind'),
      projectDir,
      sessionId,
      state,
      wctx: makeWctx({ projectDir, sessionId, bus: abortBus }),
    });

    expect(abortEvents.some((event) => event.type === 'error')).toBe(false);

    const { bus: failBus, events: failEvents } = makeBusRecorder();
    await handlePlanningFailure({
      err: error('runner-call-failed', 'Planner planner call failed', {
        status: 'failed',
        error: { code: 'planner-failed', message: 'planner exploded' },
      }),
      projectDir,
      sessionId,
      state,
      wctx: makeWctx({ projectDir, sessionId, bus: failBus }),
    });

    const published = failEvents.find((event) => event.type === 'error');
    expect(published?.type === 'error' && published.message).toContain('planner exploded');
  });

  it('an abort parks the step instead of ending the run', async () => {
    const { projectDir, sessionId } = setupProject();
    const state = { ...createInitialState('feature'), phase: 'planning' as const };
    saveState({ projectDir, sessionId }, state);

    const result = await handlePlanningFailure({
      err: error('operation-aborted', 'user stopped it'),
      projectDir,
      sessionId,
      state,
      wctx: makeWctx({ projectDir, sessionId }),
    });

    expect(result).toMatchObject({ disposition: 'terminal', outcome: 'interrupted' });
    expect(result.state.phase).toBe('planning');
    expect(result.state.closed).toBeUndefined();
    expect(result.state.interruptedStep?.source).toBe('user');
    expect(result.state.interruptedStep?.step).toEqual({ kind: 'planner', call: 'plan' });
    expect(loadState({ projectDir, sessionId })?.interruptedStep?.source).toBe('user');
  });

  it('an abort records the stop in the log, naming the step it cut', async () => {
    const { projectDir, sessionId } = setupProject();
    const state = { ...createInitialState('feature'), phase: 'planning' as const };
    saveState({ projectDir, sessionId }, state);
    const { bus, events } = makeBusRecorder();

    await handlePlanningFailure({
      err: error('operation-aborted', 'user stopped it'),
      projectDir,
      sessionId,
      state,
      wctx: makeWctx({ projectDir, sessionId, bus }),
    });

    expect(events.filter((event) => event.type === 'turn_interrupted')).toEqual([
      {
        type: 'turn_interrupted',
        ts: expect.any(Number),
        phase: 'planning',
        source: 'user',
        at: 'mid-step',
        step: { kind: 'planner', call: 'plan' },
      },
    ]);
  });

  it('a stop that lands on a park already recorded keeps that park and adds no row', async () => {
    const { projectDir, sessionId } = setupProject();
    const parked = transition(
      { ...createInitialState('feature'), phase: 'planning' as const },
      {
        type: 'INTERRUPT_STEP',
        step: { kind: 'planner', call: 'plan' },
        source: 'watchdog',
        cut: 'mid-step',
      },
    );
    saveState({ projectDir, sessionId }, parked);
    const { bus, events } = makeBusRecorder();

    const result = await handlePlanningFailure({
      err: error('operation-aborted', 'the operator left the parked run'),
      projectDir,
      sessionId,
      state: parked,
      wctx: makeWctx({ projectDir, sessionId, bus }),
    });

    expect(result).toMatchObject({ disposition: 'terminal', outcome: 'interrupted' });
    expect(result.state.interruptedStep).toEqual(parked.interruptedStep);
    expect(loadState({ projectDir, sessionId })?.interruptedStep).toEqual(parked.interruptedStep);
    expect(events.some((event) => event.type === 'turn_interrupted')).toBe(false);
  });

  it('End run during a planner call parks nothing and records no stop', async () => {
    const { projectDir, sessionId } = setupProject();
    const state = { ...createInitialState('feature'), phase: 'planning' as const };
    saveState({ projectDir, sessionId }, state);
    const { bus, events } = makeBusRecorder();
    const controller = new AbortController();
    controller.abort(WORKFLOW_USER_CANCELLED_ABORT_REASON);

    const result = await handlePlanningFailure({
      err: abortError(controller.signal),
      projectDir,
      sessionId,
      state,
      wctx: makeWctx({ projectDir, sessionId, bus, signal: controller.signal }),
    });

    expect(result).toMatchObject({ disposition: 'terminal', outcome: 'cancelled' });
    expect(result.state.interruptedStep).toBeUndefined();
    expect(loadState({ projectDir, sessionId })?.interruptedStep).toBeUndefined();
    expect(events.some((event) => event.type === 'turn_interrupted')).toBe(false);
  });

  it('raises a plan-seat recovery the operator can answer', async () => {
    vi.stubEnv('PATH', '/usr/bin:/bin');
    const { projectDir, sessionId } = setupProject();
    await rememberDetectedTools(projectDir, []);
    const state = { ...createInitialState('feature'), phase: 'planning' as const };
    saveState({ projectDir, sessionId }, state);

    const result = await handlePlanningFailure({
      err: error('planning-parse-failed', 'planner output could not be parsed'),
      projectDir,
      sessionId,
      state,
      wctx: makeWctx({ projectDir, sessionId }),
    });

    const issue = result.state.pendingRecovery;
    expect(issue?.reason).toBe('planner-call-failed');
    expect(issue?.seat).toBe('plan');
    expect(issue?.phase).toBe('planning');
    expect(issue?.availableActions).toEqual(['retry-same-worker', 'end-run']);
    expect(issue?.recommendedAction).toBe('retry-same-worker');
    expect(loadState({ projectDir, sessionId })?.pendingRecovery?.reason).toBe(
      'planner-call-failed',
    );
  });

  it('surfaces the planner tool diagnosis and the login command for an auth failure', async () => {
    const { projectDir, sessionId } = setupProject();
    await rememberDetectedTools(projectDir, []);
    const state = { ...createInitialState('feature'), phase: 'planning' as const };
    const { bus, events } = makeBusRecorder();
    // Captured verbatim from `codex exec --json` (codex-cli 0.146.0, 2026-08-06);
    // the planner wraps it exactly like requireCompletedCall does.
    const codexMessage =
      'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.';
    const err = error('runner-call-failed', 'Planner planner call failed', {
      status: 'failed',
      error: { code: 'codex-turn-failed', message: codexMessage },
    });

    const result = await handlePlanningFailure({
      err,
      projectDir,
      sessionId,
      state,
      wctx: makeWctx({
        projectDir,
        sessionId,
        bus,
        config: makeConfig({
          planner: { kind: 'cli', tool: 'codex' },
        }),
      }),
    });

    expect(result).toMatchObject({ disposition: 'terminal', outcome: 'halted' });
    expect(result.state.pendingRecovery?.reason).toBe('runner-unauthenticated');
    const published = events.find((event) => event.type === 'error');
    expect(published?.type === 'error' && published.message).toContain(codexMessage);
    expect(published?.type === 'error' && published.message).toContain('codex logout');
    expect(published?.type === 'error' && published.message).toContain('codex login');
  });

  it('surfaces the reset time for a planner usage limit instead of login advice', async () => {
    const { projectDir, sessionId } = setupProject();
    await rememberDetectedTools(projectDir, []);
    const state = { ...createInitialState('feature'), phase: 'planning' as const };
    const { bus, events } = makeBusRecorder();
    // Captured live from `codex exec --json` on 2026-08-06 against an account
    // at its usage limit; the planner wraps it exactly like requireCompletedCall does.
    const codexLimit =
      "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Aug 8th, 2026 3:27 PM.";
    const err = error('runner-call-failed', 'Planner planner call failed', {
      status: 'failed',
      error: { code: 'codex-turn-failed', message: codexLimit },
    });

    const result = await handlePlanningFailure({
      err,
      projectDir,
      sessionId,
      state,
      wctx: makeWctx({
        projectDir,
        sessionId,
        bus,
        config: makeConfig({
          planner: { kind: 'cli', tool: 'codex' },
        }),
      }),
    });

    expect(result).toMatchObject({ disposition: 'terminal', outcome: 'halted' });
    expect(result.state.pendingRecovery?.reason).toBe('runner-usage-limit');
    expect(result.state.pendingRecovery?.resetAt).toBeDefined();
    expect(result.state.pendingRecovery?.details).toEqual([
      `OpenAI Codex CLI reported: ${codexLimit}`,
      'no fallback set',
    ]);
    // The error row carries the halt's reset for the row to spell; its words name no clock, and
    // codex's own words drop theirs.
    const published = events.find((event) => event.type === 'error');
    expect(published?.type === 'error' && published.resetAt).toBe(
      result.state.pendingRecovery?.resetAt,
    );
    const row = published?.type === 'error' ? published.message : '';
    expect(row).not.toMatch(/15:27|3:27 PM|try again/);
    expect(row).not.toContain('codex login');
    expect(row).not.toContain('codex logout');
  });

  it('a halted planner call keeps its phase so the step can be re-issued', async () => {
    const { projectDir, sessionId } = setupProject();
    await rememberDetectedTools(projectDir, []);
    const state = { ...createInitialState('feature'), phase: 'planning' as const };
    const { bus, events } = makeBusRecorder();
    const err = error('runner-call-failed', 'Planner planner call failed', {
      status: 'failed',
      error: {
        code: 'codex-turn-failed',
        message: "You've hit your usage limit. Try again at Aug 8th, 2026 3:27 PM.",
      },
    });

    const result = await handlePlanningFailure({
      err,
      projectDir,
      sessionId,
      state,
      wctx: makeWctx({ projectDir, sessionId, bus }),
    });

    expect(result.state.phase).toBe('planning');
    expect(result.state.closed).toBeUndefined();
    // The halt keeps this run open: `start` would open a second run, so the words say continue.
    const published = events.find((event) => event.type === 'error');
    expect(published?.type === 'error' && published.message).toContain('then continue');
    expect(published?.type === 'error' && published.message).not.toContain('start again');
    expect(published?.type === 'error' && published.message).not.toContain('..');
  });
});

describe('a planning halt while the run holds a plan correction', () => {
  const correctionGoesAgain = 'Your plan correction goes again with this step.';
  const outputLimit = 'Incomplete response returned, reason: max_output_tokens';
  const outputLimitDetails = [
    `OpenAI Codex CLI reported: ${outputLimit}`,
    'A retry can run as long and stop at the same limit. Type a correction that asks for a shorter answer, or change the tool.',
  ];
  const correction = {
    target: 'plan',
    comment: 'Name the 7 commands of the release gate in the project gate',
  } as const;

  function codexCallFailure(code: string, message: string): unknown {
    return error('runner-call-failed', 'Planner planner call failed', {
      status: 'failed',
      error: { code, message },
    });
  }

  async function haltIssue(
    err: unknown,
    rewindPending: WorkflowState['rewindPending'],
    readyTools: readonly CliToolId[] = [],
  ) {
    const { projectDir, sessionId } = setupProject();
    await rememberDetectedTools(projectDir, cliDetectionsFor('ready', readyTools));
    const state: WorkflowState = {
      ...createInitialState('feature'),
      phase: 'planning',
      rewindPending,
    };
    saveState({ projectDir, sessionId }, state);

    const result = await handlePlanningFailure({
      err,
      projectDir,
      sessionId,
      state,
      wctx: makeWctx({
        projectDir,
        sessionId,
        config: makeConfig({
          planner: { kind: 'cli', tool: 'codex' },
        }),
      }),
    });

    expect(result).toMatchObject({ disposition: 'terminal', outcome: 'halted' });
    return result.state.pendingRecovery;
  }

  it('says on a failed planner call that the correction goes again', async () => {
    const issue = await haltIssue(codexCallFailure('output-token-limit', outputLimit), correction);

    expect(issue?.reason).toBe('planner-call-failed');
    expect(issue?.message).toBe('Planning failed: output token limit reached');
    expect(issue?.details).toEqual([...outputLimitDetails, correctionGoesAgain]);
  });

  it('says on a seat-down halt that the correction goes again', async () => {
    const usageLimit =
      "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Aug 8th, 2026 3:27 PM.";

    const issue = await haltIssue(codexCallFailure('codex-turn-failed', usageLimit), correction);

    expect(issue?.reason).toBe('runner-usage-limit');
    expect(issue?.details).toEqual([
      `OpenAI Codex CLI reported: ${usageLimit}`,
      'no fallback set',
      correctionGoesAgain,
    ]);
  });

  it('says on a halt before the planner call that the correction goes again', async () => {
    const issue = await haltIssue(
      apiContextError({
        code: 'insufficient-context',
        seat: 'plan',
        cause: 'input-budget',
        missingSections: ['src/hello.ts'],
      }),
      correction,
    );

    expect(issue?.reason).toBe('planner-call-failed');
    expect(issue?.details).toEqual([
      'Missing: src/hello.ts',
      'Pick a plan seat with a larger context in /crew plan, then choose Try again.',
      correctionGoesAgain,
    ]);
  });

  it('adds no line to a halt that offers End run only', async () => {
    vi.stubEnv('PATH', '/usr/bin:/bin');
    const issue = await haltIssue(
      error('input-too-large', 'Prompt is too long', {
        error: { code: 'input-too-large', message: 'Prompt is too long' },
      }),
      correction,
    );

    expect(issue?.reason).toBe('planner-call-failed');
    expect(issue?.availableActions).toEqual(['end-run']);
    expect(issue?.details).toEqual([
      'OpenAI Codex CLI reported: Prompt is too long',
      'A retry sends the same prompt.',
    ]);
  });

  it('says on a halt that offers another tool and End run that the correction goes again', async () => {
    const issue = await haltIssue(
      error('input-too-large', 'Prompt is too long', {
        error: { code: 'input-too-large', message: 'Prompt is too long' },
      }),
      correction,
      ['codex', 'claude-code'],
    );

    expect(issue?.reason).toBe('planner-call-failed');
    expect(issue?.availableActions).toEqual(['switch-seat', 'end-run']);
    expect(issue?.details).toEqual([
      'OpenAI Codex CLI reported: Prompt is too long',
      'A retry sends the same prompt.',
      correctionGoesAgain,
    ]);
  });

  it.each([
    ['no stored correction', undefined],
    ['a stored correction that has no words', { target: 'plan' }],
    ['a stored correction of blank words', { target: 'plan', comment: '   ' }],
  ] as const)('adds no line to the halt with %s', async (_case, rewindPending) => {
    const issue = await haltIssue(
      codexCallFailure('output-token-limit', outputLimit),
      rewindPending,
    );

    expect(issue?.details).toEqual(outputLimitDetails);
  });
});

type InvokePlan = PlannerBaseConfig['invokePlan'];
type InvokeInput = Parameters<InvokePlan>[0];

function untilAborted(signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) throw new Error('The planner call carries no signal');
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) =>
    signal.addEventListener('abort', () => resolve(), { once: true }),
  );
}

// The result process-invoke returns when its signal ends the call: every CLI
// adapter tool (codex, opencode, cursor, kilo-code, antigravity, command-code,
// copilot) plans through it, and `requireCompletedCall` wraps it.
function cliAdapterCall(timeoutMs?: number) {
  return async (input: InvokeInput, inFlight: () => void) => {
    const own = composeAbortSignal(input.signal, timeoutMs);
    inFlight();
    await untilAborted(own);
    const status = runnerCallInterruptedStatus(own);
    return makeRunnerCallResult({
      callId: input.callContext.callId,
      role: 'planner',
      backendKind: 'cli',
      status,
      text: '',
      error:
        status === 'timeout'
          ? { code: 'timeout', message: 'CLI invocation timed out' }
          : { code: 'runner_interrupted', message: 'stopped by you' },
    });
  };
}

// The claude-code planner throws what `interruptedError` makes of its signal.
function claudeCodeCall(timeoutMs?: number) {
  return async (input: InvokeInput, inFlight: () => void): Promise<never> => {
    const own = composeAbortSignal(input.signal, timeoutMs);
    inFlight();
    await untilAborted(own);
    throw interruptedError(own, new Error('claude exited'));
  };
}

// An `api` planner streams through `streamCompletion`; this endpoint sends one
// delta and then holds the response open until the request is aborted.
async function apiCall(input: InvokeInput, inFlight: () => void) {
  let delivered = false;
  const client: Parameters<typeof streamCompletion>[0] = {
    chat: {
      completions: {
        create: async (_body, options) => ({
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              if (!delivered) {
                delivered = true;
                return { done: false, value: { choices: [{ delta: { content: '# Research' } }] } };
              }
              inFlight();
              await untilAborted(options?.signal ?? undefined);
              throw options?.signal?.reason;
            },
          }),
        }),
      },
    },
  };
  return streamCompletion(client, 'planner-model', [{ role: 'user', content: input.prompt }], {
    onProgress: input.callbacks.onOutput,
    ...(input.signal !== undefined && { signal: input.signal }),
  });
}

function scriptedPlanner(
  call: (input: InvokeInput, inFlight: () => void) => ReturnType<InvokePlan>,
  inFlight: () => void,
): Planner {
  const base = createPlannerBase({
    invokePlan: (input) => call(input, inFlight),
    invokeOneShot: () => Promise.reject(new Error('the planning session escalates nothing')),
    isAvailable: async () => true,
    capabilities: makePlanner().capabilities,
  });
  return makePlanner({ typedCall: base.typedCall });
}

// A real shell planner: `sleep` holds the call open until the stop kills it.
function shellPlanner(inFlight: () => void): Planner {
  const shell = createCommandPlanner(
    makeConfig({
      planner: { kind: 'shell', command: 'bash', args: ['-c', `${readCliPrompt()}\nsleep 30`] },
    }),
    'shell',
    executableReceipt('/bin/bash'),
  );
  return {
    ...shell,
    typedCall: (ctx) =>
      shell.typedCall({
        ...ctx,
        callbacks: {
          ...ctx.callbacks,
          onCallEvent: (event) => {
            if (event.type === 'call_started') inFlight();
            ctx.callbacks.onCallEvent?.(event);
          },
        },
      }),
  };
}

async function runFirstPlannerCall(
  planner: (inFlight: () => void) => Planner,
  opts: { stop: boolean },
) {
  const { projectDir, sessionId } = setupProject();
  await rememberDetectedTools(projectDir, []);
  const state: WorkflowState = {
    ...transition(createInitialState('feature'), { type: 'START' }),
    mode: 'standard',
    approve: 'none',
  };
  saveState({ projectDir, sessionId }, state);
  const { bus, events } = makeBusRecorder();
  const controller = new AbortController();
  const wctx: PlannerCallbacksContext = {
    projectDir,
    sessionId,
    config: makeConfig(),
    callbacks: makeCallbacks().callbacks,
    bus,
    metadata: TEST_METADATA,
    sinks: TEST_SINKS,
    signal: controller.signal,
  };
  let markInFlight: () => void = () => {};
  const inFlight = new Promise<void>((resolve) => {
    markInFlight = resolve;
  });
  const running = runPlanningSession({
    wctx,
    state,
    planner: planner(markInFlight),
    feature: state.feature,
  });
  await inFlight;
  if (opts.stop) controller.abort();
  const result = await running;
  const saved = loadState({ projectDir, sessionId });
  if (saved === null) throw new Error('Missing state');
  const status = deriveRunStatus({ reviewNone: false, state: saved, liveness: 'not-alive' });
  return { result, saved, status, events };
}

describe('a stop during a planner call', () => {
  const stops: Array<[string, (inFlight: () => void) => Planner]> = [
    ['a CLI adapter tool', (inFlight) => scriptedPlanner(cliAdapterCall(), inFlight)],
    ['an api endpoint', (inFlight) => scriptedPlanner(apiCall, inFlight)],
    ['claude-code', (inFlight) => scriptedPlanner(claudeCodeCall(), inFlight)],
    ['a shell command', shellPlanner],
  ];

  it.each(stops)('on %s parks the step the way a user stop does', async (_form, planner) => {
    const { result, saved, status, events } = await runFirstPlannerCall(planner, { stop: true });

    expect(result).toMatchObject({ disposition: 'terminal', outcome: 'interrupted' });
    expect(saved.pendingRecovery).toBeUndefined();
    expect(saved.interruptedStep).toMatchObject({
      step: { kind: 'planner', call: 'plan' },
      source: 'user',
      cut: 'mid-step',
    });
    expect(status).toEqual({
      kind: 'open',
      stop: { kind: 'stopped', on: { kind: 'paused', at: 'mid-step' } },
      resumeAt: { kind: 'planner', call: 'plan' },
    });
    expect(events.some((event) => event.type === 'error')).toBe(false);
  });

  const timeouts: Array<[string, (inFlight: () => void) => Planner]> = [
    ['a CLI adapter tool', (inFlight) => scriptedPlanner(cliAdapterCall(20), inFlight)],
    ['claude-code', (inFlight) => scriptedPlanner(claudeCodeCall(20), inFlight)],
  ];

  it.each(timeouts)('a timeout on %s still halts as a failed call', async (_form, planner) => {
    const { result, saved, status } = await runFirstPlannerCall(planner, { stop: false });

    expect(result).toMatchObject({ disposition: 'terminal', outcome: 'halted' });
    expect(saved.interruptedStep).toBeUndefined();
    expect(saved.pendingRecovery?.reason).toBe('planner-call-failed');
    expect(status).toMatchObject({
      kind: 'open',
      stop: { kind: 'waiting-for-you', on: { kind: 'halt' } },
    });
  });
});
