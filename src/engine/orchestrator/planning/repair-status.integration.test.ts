import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { trustedShimGate } from '#testing/helpers/command-shim.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePlanProposal } from '#testing/helpers/factories/plan.js';
import { makeRunnerCallResult } from '#testing/helpers/factories/runner-call.js';
import {
  makeBusRecorder,
  makeCallbacks,
  makePlanner,
  TEST_METADATA,
} from '#testing/helpers/orchestrator-factories.js';
import { createTestSinks, prepareState, setupProject } from '#testing/helpers/planning-phase.js';
import { admittedCliSeat } from '#testing/helpers/runner-gate.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { planQuestionsFrom, scriptedTypedCall } from '#testing/helpers/typed-planner.js';
import { plainUserMessage } from '../../../core/types/user-input.js';
import { loadState } from '../../../core/state/persistence.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { abortError } from '../../../utils/abort.js';
import { reduceLifecycle } from '../../../stores/workflow/actions/event.js';
import {
  markLifecycleWaitEnded,
  markLifecycleWaitStarted,
} from '../../../stores/workflow/lifecycle/marks.js';
import { runningLifecycleState } from '../../../stores/workflow/lifecycle/phase.js';
import type { LifecycleState } from '../../../stores/workflow/lifecycle/types.js';
import { HeadlessJsonRecordSchema } from '../../events/public-json.js';
import { createStdoutJsonSink } from '../../events/sinks/stdout-json.js';
import { WORKFLOW_USER_CANCELLED_ABORT_REASON } from '../../events/workflow-cancel.js';
import { createCliPlanner } from '../../planners/cli.js';
import { invokeCliAdapter } from '../../runners/invoke-cli-adapter.js';
import { runPlanningPhase } from './run.js';
import { isolateCliPathPerTest } from '#testing/helpers/cli-path-fixture.js';

isolateCliPathPerTest();

vi.mock('../../runners/invoke-cli-adapter.js', { spy: true });

const dirs: string[] = [];
afterEach(() => {
  vi.resetAllMocks();
  for (const dir of dirs.splice(0)) cleanupTempDir(dir);
});

const PLAN = makePlanProposal();
const REJECTED = makePlanProposal({
  criteria: [...PLAN.criteria, { id: 'C2', text: 'Reject an empty name', checkIds: ['K1'] }],
});
const PASSES = 'The revised plan passes its checks.';

it.each([
  { seat: 'session-capable CLI', continues: true, succeeds: true },
  { seat: 'fresh-prompt planner', continues: false, succeeds: false },
] as const)(
  'reports repair while the repair call is still pending on a $seat',
  async ({ continues, succeeds }) => {
    const ref = setupProject(dirs);
    const state = prepareState();
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();
    const stdout = new PassThrough();
    let json = '';
    stdout.setEncoding('utf8').on('data', (chunk: string) => {
      json += chunk;
    });
    bus.subscribe(createStdoutJsonSink({ output: stdout }));
    const sinks = createTestSinks();
    const entered = Promise.withResolvers<string>();
    const reentered = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
    const release = Promise.withResolvers<void>();
    const parked = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const resume = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let calls = 0;
    let stops = 0;
    const nativeSessionId = continues ? 'planner-fixture-session' : null;
    const answer = async (prompt: string, signal?: AbortSignal) => {
      calls += 1;
      if (calls > 1) {
        (calls === 2 ? entered : reentered[calls - 3])?.resolve(prompt);
        if (signal === undefined) await release.promise;
        else {
          const aborted = Promise.withResolvers<never>();
          const abort = () => aborted.reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
          try {
            await Promise.race([release.promise, aborted.promise]);
          } finally {
            signal.removeEventListener('abort', abort);
          }
        }
      }
      return makeRunnerCallResult({
        status: 'completed',
        text: JSON.stringify({ result: calls > 1 && succeeds ? PLAN : REJECTED }),
        nativeSessionId,
      });
    };
    const config = makeConfig({
      ...(continues && { planner: { kind: 'cli', tool: 'claude-code' } }),
      workflow: { approve: 'none' },
    });
    const planner = continues
      ? (() => {
          const dir = mkdtempSync(join(tmpdir(), 'planning-repair-cli-'));
          dirs.push(dir);
          vi.mocked(invokeCliAdapter).mockImplementation(async (input) => {
            if (nativeSessionId !== null) input.onSessionId?.(nativeSessionId);
            return answer(input.prompt, input.invocation.signal);
          });
          return createCliPlanner({
            config,
            cliSeat: admittedCliSeat(trustedShimGate({ dir, tool: 'claude-code' })),
          });
        })()
      : makePlanner({
          typedCall: ({ seat }) => ({
            seat,
            typedOutput: 'fallback',
            canResume: false,
            invoke: ({ prompt }) => answer(prompt),
          }),
        });
    const callbacks = makeCallbacks({
      onContinuationNeeded: async () => {
        const index = stops++;
        parked[index]?.resolve();
        await resume[index]?.promise;
        return plainUserMessage('Keep the scope small.');
      },
    }).callbacks;
    const running = runPlanningPhase({
      wctx: { ...ref, config, bus, callbacks, metadata: TEST_METADATA, sinks },
      state,
      feature: state.feature,
      planner,
    });
    const statuses = () =>
      json
        .trim()
        .split('\n')
        .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)))
        .flatMap((record) =>
          record.type === 'event' && record.data.type === 'planner_status' ? [record.data] : [],
        );
    const step = { kind: 'planner', call: 'plan' };
    try {
      const prompt = await Promise.race([entered.promise, running]);
      expect(prompt).toEqual(expect.stringContaining('Criterion C2 is served by no task.'));
      if (continues) {
        expect(vi.mocked(invokeCliAdapter).mock.calls[1]?.[0].invocation.args).toEqual(
          expect.arrayContaining(['--resume', nativeSessionId]),
        );
        expect(prompt).not.toContain('## Request');
      } else {
        expect(prompt).toEqual(expect.stringContaining('## Request'));
      }
      expect(statuses()).toEqual([
        expect.objectContaining({
          type: 'planner_status',
          status: 'running',
          call: 'plan',
          turn: 'open',
        }),
        expect.objectContaining({
          type: 'planner_status',
          status: 'running',
          call: 'plan',
          turn: 'repair',
        }),
      ]);
      expect(events.some((event) => event.type === 'plan_compiled' || event.type === 'info')).toBe(
        false,
      );

      if (continues) {
        for (const [index, interrupted] of parked.entries()) {
          expect(sinks.abortTurn()).toBe(true);
          await Promise.race([interrupted.promise, running]);
          expect(loadState(ref)?.interruptedStep?.step).toEqual(step);
          expect(events.filter((event) => event.type === 'turn_interrupted')).toHaveLength(
            index + 1,
          );
          expect(events).toContainEqual(
            expect.objectContaining({ type: 'turn_interrupted', step }),
          );
          expect(statuses().at(-1)).toMatchObject({ status: 'done', call: 'plan', turn: 'repair' });
          resume[index]?.resolve();
          expect(await Promise.race([reentered[index]?.promise, running])).toEqual(
            expect.stringContaining('Keep the scope small.'),
          );
        }
        expect(
          statuses()
            .filter((event) => event.status === 'running' && event.turn !== undefined)
            .map((event) => event.turn),
        ).toEqual(['open', 'repair', 'repair', 'repair']);
        expect(statuses().at(-1)).toMatchObject({ status: 'running', turn: 'repair' });
      }
    } finally {
      release.resolve();
      for (const continuation of resume) continuation.resolve();
      await running;
    }

    const result = await running;
    const passes = events.filter((event) => event.type === 'info' && event.message === PASSES);
    expect(statuses().at(-1)).toMatchObject({ status: 'done' });
    expect(statuses().at(-1)?.turn).toBeUndefined();
    if (succeeds) {
      expect(result.disposition).toBe('ready-for-tasks');
      expect(passes).toHaveLength(1);
      expect(
        events.findIndex((event) => event.type === 'info' && event.message === PASSES),
      ).toBeLessThan(events.findIndex((event) => event.type === 'plan_compiled'));
    } else {
      expect(result).toMatchObject({ disposition: 'terminal', outcome: 'halted' });
      expect(result.state.pendingRecovery?.reason).toBe('plan-checks-failed');
      expect(result.state.pendingRecovery?.message).toBe(
        'The plan failed its checks again after one repair.',
      );
      expect(passes).toEqual([]);
    }
  },
);

it('keeps worked time across open, repair and the answer to a repair question', async () => {
  const ref = setupProject(dirs);
  const state = prepareState();
  saveState(ref, state);
  const { bus, events } = makeBusRecorder();
  const question = planQuestionsFrom(
    [{ type: 'input', id: 'greeting', text: 'Keep the current greeting?', default: 'Yes' }],
    '',
  );
  const typed = scriptedTypedCall([REJECTED, question, PLAN]);
  let lifecycle: LifecycleState = runningLifecycleState({
    queuedMessageIds: new Set(),
    startedAt: 1_000,
  });
  const elapsed = (ts: number) =>
    ts - (lifecycle.plannerCallStartedTs ?? 0) - (lifecycle.waitedMs?.planning ?? 0);
  const snapshots: Array<{ turn: string; elapsed: number }> = [];
  let ts = 1_000;
  bus.subscribe((event) => {
    lifecycle = reduceLifecycle(lifecycle, { ...event, ts }, false);
    if (event.type === 'planner_status' && event.status === 'running' && event.turn !== undefined) {
      snapshots.push({ turn: event.turn, elapsed: elapsed(ts) });
      if (event.turn === 'open') ts = 11_000;
      if (event.turn === 'repair') ts = 21_000;
    }
  });
  const result = await runPlanningPhase({
    wctx: {
      ...ref,
      config: makeConfig({ workflow: { approve: 'none' } }),
      bus,
      callbacks: makeCallbacks({
        onPlannerReply: async () => {
          lifecycle = markLifecycleWaitStarted(lifecycle, ts);
          ts = 51_000;
          lifecycle = markLifecycleWaitEnded(lifecycle, ts, 'planning');
          return plainUserMessage('Yes.');
        },
      }).callbacks,
      metadata: TEST_METADATA,
      sinks: createTestSinks(),
    },
    state,
    feature: state.feature,
    planner: makePlanner({ typedCall: typed.typedCall }),
  });

  expect(result.disposition).toBe('ready-for-tasks');
  expect(snapshots).toEqual([
    { turn: 'open', elapsed: 0 },
    { turn: 'repair', elapsed: 10_000 },
    { turn: 'answers', elapsed: 20_000 },
  ]);
  const answer = events.findIndex(
    (event) => event.type === 'planner_status' && event.turn === 'answers',
  );
  const done = events.findIndex(
    (event) =>
      event.type === 'planner_status' && event.status === 'done' && event.turn === undefined,
  );
  expect(done).toBeGreaterThan(answer);
});

it.each(['protocol failure', 'cancellation'] as const)(
  'settles the repair and the plan on %s',
  async (exit) => {
    const ref = setupProject(dirs);
    const state = prepareState();
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();
    const controller = new AbortController();
    const typed = scriptedTypedCall([REJECTED, 'no JSON', 'still no JSON']);
    const planner = makePlanner({
      typedCall: (context) => {
        const call = typed.typedCall(context);
        return {
          ...call,
          invoke: async (input) => {
            if (controller.signal.aborted) throw abortError(controller.signal);
            return call.invoke(input);
          },
        };
      },
    });
    bus.subscribe((event) => {
      if (exit === 'cancellation' && event.type === 'planner_status' && event.turn === 'repair') {
        controller.abort(WORKFLOW_USER_CANCELLED_ABORT_REASON);
      }
    });
    const result = await runPlanningPhase({
      wctx: {
        ...ref,
        config: makeConfig({ workflow: { approve: 'none' } }),
        bus,
        callbacks: makeCallbacks().callbacks,
        metadata: TEST_METADATA,
        signal: controller.signal,
        sinks: createTestSinks(),
      },
      state,
      feature: state.feature,
      planner,
    });

    expect(result).toMatchObject({
      disposition: 'terminal',
      outcome: exit === 'cancellation' ? 'cancelled' : 'halted',
    });
    if (exit === 'protocol failure') {
      expect(result.state.pendingRecovery?.reason).toBe('seat-protocol-error');
    }
    const settled = events.flatMap((event) =>
      event.type === 'planner_status' && event.status === 'done'
        ? [{ call: event.call, turn: event.turn }]
        : [],
    );
    expect(settled).toEqual([
      { call: 'plan', turn: 'repair' },
      { call: 'plan', turn: undefined },
    ]);
    expect(events.some((event) => event.type === 'info' && event.message === PASSES)).toBe(false);
  },
);

it('keeps a typed-output retry in the ordinary plan turn', async () => {
  const ref = setupProject(dirs);
  const state = prepareState();
  saveState(ref, state);
  const { bus, events } = makeBusRecorder();
  const typed = scriptedTypedCall(['no JSON', PLAN]);
  const result = await runPlanningPhase({
    wctx: {
      ...ref,
      config: makeConfig({ workflow: { approve: 'none' } }),
      bus,
      callbacks: makeCallbacks().callbacks,
      metadata: TEST_METADATA,
      sinks: createTestSinks(),
    },
    state,
    feature: state.feature,
    planner: makePlanner({ typedCall: typed.typedCall }),
  });
  expect(result.disposition).toBe('ready-for-tasks');
  expect(typed.prompts).toHaveLength(2);
  expect(events.some((event) => event.type === 'seat_answer_refused')).toBe(true);
  expect(
    events.filter((event) => event.type === 'planner_status' && event.status === 'running'),
  ).toEqual([expect.objectContaining({ call: 'plan', turn: 'open' })]);
});
