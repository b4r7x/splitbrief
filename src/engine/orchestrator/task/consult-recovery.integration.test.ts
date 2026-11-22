import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { makeRunnerCallResult } from '#testing/helpers/factories/runner-call.js';
import { makeImplStateWithMetadata } from '#testing/helpers/factories/workflow-state.js';
import { cliDetectionsFor, rememberDetectedTools } from '#testing/helpers/factories/detection.js';
import {
  makeBusRecorder,
  makeImplementer,
  makePlanner,
} from '#testing/helpers/orchestrator-factories.js';
import {
  cleanupTaskProjects,
  makeTaskWorkflowContext,
  setupTaskProject,
} from '#testing/helpers/orchestrator-task-context.js';
import {
  consultCallAnswering,
  guidanceConsult,
  scriptedTypedCall,
} from '#testing/helpers/typed-planner.js';
import { loadState } from '../../../core/state/persistence.js';
import { saveState } from '#testing/helpers/state-ops.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { Task } from '../../../core/schemas/task.js';
import type { WorkflowContext } from '../types.js';
import { switchFromCommand } from '#testing/helpers/factories/seat-switch.js';
import { applyRecoveryAction } from '../recovery/actions/apply.js';
import { retryAndRecord } from './retry.js';
import { runSingleTask } from './step.js';
import { planningMutationError } from '../../planners/mutation-error.js';
import { isolateCliPathPerTest } from '#testing/helpers/cli-path-fixture.js';

isolateCliPathPerTest();

afterEach(cleanupTaskProjects);

const fix: NonNullable<Task['fix']> = {
  cycle: 1,
  findings: [{ id: 'F1', text: 'Repair the cache key.', acceptance: null }],
};
const config = makeConfig({
  planner: { kind: 'cli', tool: 'claude-code' },
  reviewer: { kind: 'cli', tool: 'codex' },
  validation: { endChecks: false, testCommand: 'noop' },
});
const blocked = { status: 'blocked' as const, question: 'Which cache key?', filesNeeded: [] };
const failed = { success: false, output: '', error: 'The repair failed.' };

function runTask(wctx: WorkflowContext, state: WorkflowState): Promise<WorkflowState> {
  const task = state.tasks[state.currentTaskIndex];
  if (task === undefined) throw new Error('The recovery lost its task.');
  return runSingleTask({
    wctx,
    task,
    state,
    index: state.currentTaskIndex,
    totalTasks: state.tasks.length,
    taskBreakdowns: [],
    setTrackedState: () => {},
    setCurrentTask: () => {},
  });
}

function retryTask(opts: {
  wctx: WorkflowContext;
  state: WorkflowState;
  task: Task;
  reason?: 'failed' | 'blocked';
}) {
  const { wctx, state, task, reason = 'blocked' } = opts;
  return retryAndRecord({
    wctx,
    state,
    task,
    initialError: failed.error,
    ...(reason === 'blocked' && { initialBlocked: blocked }),
    taskStartSnapshot: { head: 'HEAD', files: [], dirtyFileContents: {} },

    taskBreakdowns: [],
    setTrackedState: () => {},
  });
}

describe('consult seat recovery', () => {
  it('keeps a file named session_not_found.json from reissuing a resumed consult', async () => {
    const ref = setupTaskProject();
    const task = makeTask({ id: 'T001', suggestedFiles: ['src/task.ts'], criteria: [] });
    const state = { ...makeImplStateWithMetadata([task]), plannerSessionId: 'S' };
    saveState(ref, state);
    const mutation = planningMutationError.unexpectedMutations(['session_not_found.json']);
    const scripted = scriptedTypedCall([mutation, new Error('The new attempt failed.')]);
    const planner = makePlanner({ typedCall: scripted.typedCall });
    planner.capabilities.supportsSessionResume = true;
    const { bus } = makeBusRecorder();
    const wctx = makeTaskWorkflowContext({
      ...ref,
      bus,
      config,
      planner,
      implementer: makeImplementer({ retry: vi.fn().mockResolvedValue(failed) }),
    });

    const halted = (await retryTask({ wctx, state, task, reason: 'failed' })).state;

    expect(halted.pendingRecovery).toMatchObject({
      reason: 'planner-call-failed',
      seat: 'plan',
      message: expect.stringContaining(mutation.message),
    });
    expect(loadState(ref)?.plannerSessionId).toBe('S');
  });

  it.each([
    { reason: 'failed', failure: 'thrown' },
    { reason: 'blocked', failure: 'thrown' },
    { reason: 'blocked', failure: 'quota' },
    { reason: 'failed', failure: 'malformed' },
  ] as const)(
    'retries and switches the planner after a fix task $reason consult with $failure output',
    async ({ reason, failure }) => {
      const ref = setupTaskProject();
      await rememberDetectedTools(
        ref.projectDir,
        cliDetectionsFor('ready', ['codex', 'claude-code']),
      );
      const task = makeTask({ id: 'T013', suggestedFiles: ['src/task.ts'], criteria: [], fix });
      const state = makeImplStateWithMetadata([task]);
      const broken = scriptedTypedCall(
        failure === 'malformed'
          ? ['{}', '{}']
          : [
              new Error(
                failure === 'quota'
                  ? 'Insufficient Balance'
                  : 'The planner process stopped unexpectedly.',
              ),
            ],
      );
      const reviewer = makePlanner();
      const { bus, events } = makeBusRecorder();
      const wctx = makeTaskWorkflowContext({
        ...ref,
        config,
        bus,
        planner: makePlanner({ typedCall: broken.typedCall }),
        reviewer,
        implementer: makeImplementer({ retry: vi.fn().mockResolvedValue(failed) }),
      });
      const halted = (await retryTask({ wctx, state, task, reason })).state;

      expect(halted.pendingRecovery).toMatchObject({
        reason:
          failure === 'malformed'
            ? 'seat-protocol-error'
            : failure === 'quota'
              ? 'runner-usage-limit'
              : 'planner-call-failed',
        seat: 'plan',
        taskId: task.id,
        switchSeat: { seat: 'plan', candidates: [{ tool: 'codex' }] },
        availableActions:
          failure === 'malformed'
            ? ['retry-same-worker', 'switch-seat', 'end-run']
            : ['retry-same-worker', 'switch-seat', 'skip-current-task', 'end-run'],
      });
      expect(loadState(ref)?.pendingRecovery).toEqual(halted.pendingRecovery);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'recovery_prompted',
          issueId: halted.pendingRecovery?.id,
          taskId: task.id,
        }),
      );

      const retried = await applyRecoveryAction({
        ...ref,
        bus,
        config,
        state: halted,
        action: 'retry-same-worker',
      });
      expect(retried.ok).toBe(true);
      if (!retried.ok) throw new Error(retried.message);
      expect(retried.status).toBe('retry-current-task');
      expect(retried.state.tasks[0]?.status).toBe('pending');
      const answered = consultCallAnswering(() => ({
        answer: {
          action: 'rewrite-task',
          diagnosis: 'The repair brief needs the cache key.',
          task: makeTaskSpec({ id: task.id, suggestedFiles: task.suggestedFiles, criteria: [] }),
        },
      }));
      const recovered = await runTask(
        {
          ...wctx,
          planner: makePlanner({ typedCall: answered }),
          implementer: makeImplementer({
            implement: vi
              .fn()
              .mockResolvedValueOnce({ ...failed, blocked })
              .mockResolvedValue({ success: true, output: 'verified' }),
          }),
        },
        retried.state,
      );
      expect(answered.mock.calls.map(([ctx]) => ctx.seat)).toEqual(['planner']);
      expect(recovered.lineages?.T013?.consultRecords).toContainEqual(
        expect.objectContaining({ action: 'rewrite-task' }),
      );
      expect(recovered.pendingRecovery).toBeUndefined();
      expect(recovered.tasks[0]).toMatchObject({ id: task.id, revision: 2, fix });
      expect(reviewer.typedCall).not.toHaveBeenCalled();

      saveState(ref, halted);
      const switched = await switchFromCommand({
        ...ref,
        bus,
        config,
        state: halted,
        candidate: { tool: 'codex' },
      });
      if (switched.kind !== 'switched') throw new Error('expected the swap to apply');
      expect(switched.seat).toBe('plan');
      expect(switched.candidate).toEqual({ tool: 'codex' });
      expect(switched.config.planner).toMatchObject({ kind: 'cli', tool: 'codex' });
      expect(switched.config.reviewer).toEqual(config.reviewer);
      expect(switched.state.pendingRecovery).toBeUndefined();
      expect(switched.state.tasks[0]?.status).toBe('pending');
    },
  );
});

describe('a plan consult the planner tool refuses as too long', () => {
  it('halts with no retry and starts the next consult on a fresh session', async () => {
    const ref = setupTaskProject();
    const first = makeTask({ id: 'T001', suggestedFiles: ['src/task.ts'], criteria: [] });
    const second = makeTask({ id: 'T002', suggestedFiles: ['src/other.ts'], criteria: [] });
    const state: WorkflowState = {
      ...makeImplStateWithMetadata([first, second]),
      plannerSessionId: 'S',
    };
    saveState(ref, state);
    const prompts: string[] = [];
    let refuse = true;
    const planner = makePlanner();
    planner.capabilities.supportsSessionResume = true;
    planner.typedCall = (ctx) => ({
      seat: ctx.seat,
      typedOutput: 'strict-native',
      canResume: true,
      invoke: async ({ prompt }) => {
        prompts.push(prompt);
        if (refuse)
          return makeRunnerCallResult({
            status: 'failed',
            text: '',
            error: { code: 'input-too-large', message: 'Prompt is too long' },
          });
        // One answer, then the call fails: no count stops the consults of a brief that keeps failing.
        return prompts.length > 1
          ? makeRunnerCallResult({
              status: 'failed',
              text: '',
              error: { code: 'turn-failed', message: 'The planner process crashed.' },
            })
          : makeRunnerCallResult({ status: 'completed', text: JSON.stringify(guidanceConsult()) });
      },
    });
    const { bus } = makeBusRecorder();
    const wctx = makeTaskWorkflowContext({
      ...ref,
      config,
      bus,
      planner,
      implementer: makeImplementer({ retry: vi.fn().mockResolvedValue(failed) }),
    });

    const halted = (await retryTask({ wctx, state, task: first, reason: 'failed' })).state;

    expect(halted.pendingRecovery).toMatchObject({
      reason: 'planner-call-failed',
      seat: 'plan',
      taskId: 'T001',
      recommendedAction: 'skip-current-task',
    });
    expect(halted.pendingRecovery?.availableActions).not.toContain('retry-same-worker');
    expect(halted.pendingRecovery?.details.join('\n')).toContain('A retry sends the same prompt');

    const skipped = await applyRecoveryAction({
      ...ref,
      bus,
      config,
      state: halted,
      action: 'skip-current-task',
    });
    expect(skipped.ok).toBe(true);
    if (!skipped.ok) throw new Error(skipped.message);
    refuse = false;
    prompts.length = 0;
    await retryTask({
      wctx,
      state: { ...skipped.state, currentTaskIndex: 1 },
      task: second,
      reason: 'failed',
    });

    expect(prompts.length).toBeGreaterThan(0);
    for (const prompt of prompts) {
      expect(prompt).toMatch(/^# Consult on a failing task$/m);
      expect(prompt).toContain('T002');
    }
  });
});
