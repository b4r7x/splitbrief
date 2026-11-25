import { describe, expect, it } from 'vitest';
import { makeTaskStart } from '#testing/helpers/events/task.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import type { EngineEvent } from '../../engine/events/types.js';
import type { ClarificationQuestion } from '../schemas/question.js';
import { taskId } from '../schemas/task.js';
import type { WorkflowState } from '../schemas/workflow/state.js';
import { EMPTY_BRIEFS, selectRunningBrief } from './briefs.js';
import { EMPTY_RUN_VIEW, reduceRunView, type RunView } from './reduce.js';
import { settleRunView } from './settle.js';

const LOGGED: RunView = {
  ...EMPTY_RUN_VIEW,
  phase: 'implementing',
  phaseFirstSeen: { planning: 1_000, implementing: 2_000 },
  messageReader: { seat: 'build', timing: 'ends' },
};

describe('the running brief of a saved run', () => {
  const at = '2026-09-01T00:00:00.000Z';
  const first = taskId('T001');
  const focus = taskId('T002');
  const boundary = { source: 'user', cut: 'boundary', at } as const;
  const saved = makeWorkflowState({
    phase: 'implementing',
    currentTaskIndex: 1,
    tasks: [
      makeTask({ id: first, status: 'done' }),
      makeTask({ id: focus }),
      makeTask({ id: 'T003' }),
    ],
  });
  const started = reduceRunView(LOGGED, makeTaskStart({ taskId: focus, index: 1, total: 3 }));

  it.each([
    [
      'paused between briefs',
      {
        interruptedStep: { ...boundary, step: { kind: 'brief', taskId: focus, attempt: 0 } },
      },
    ],
    [
      'reopened by a rejection',
      {
        interruptedStep: { ...boundary, step: { kind: 'brief', taskId: focus, attempt: 0 } },
      },
      started,
    ],
    [
      'stopped before the task review',
      {
        pendingScheduledReview: { afterTaskId: first },
        interruptedStep: { ...boundary, step: { kind: 'review', cycle: 0 } },
      },
    ],
    [
      'halted before dispatch',
      {
        tasks: saved.tasks.map((task) =>
          task.id === focus ? { ...task, status: 'in_progress' } : task,
        ),
        pendingRecovery: makeRecoveryIssue({ taskId: focus, affectedTaskIds: [focus] }),
      },
    ],
    [
      'closed with work pending',
      {
        closed: { at, as: 'ended' },
      },
    ],
  ] satisfies [string, Partial<WorkflowState>, RunView?][])(
    'keeps the unstarted brief pending when %s',
    (_, state, log = LOGGED) => {
      const view = settleRunView(log, { ...saved, ...state }, false);

      expect(view.briefs.currentTask).toBe(2);
      expect(selectRunningBrief(view.briefs, view.phase)).toEqual({ current: null, next: null });
      expect(
        view.briefs.tasks.filter((task) => task.status === 'pending').map((task) => task.id),
      ).toEqual(['T002', 'T003']);
    },
  );

  it('ignores an earlier revision start when the saved rewrite has yet to dispatch', () => {
    const state = {
      ...saved,
      tasks: saved.tasks.map((task) => (task.id === focus ? { ...task, revision: 2 } : task)),
      lineages: {
        [focus]: {
          attempts: 1,
          dispatchedRevision: { [focus]: 1 },
          consultRecords: [],
          replacedParents: [],
        },
      },
    };
    const view = settleRunView(started, state, false);

    expect(selectRunningBrief(view.briefs, view.phase)).toEqual({ current: null, next: null });
    expect(view.briefs.taskMap.get(focus)?.status).toBe('pending');
  });

  it.each(['logged', 'dispatched'] as const)(
    'keeps the started brief when its current revision was %s',
    (evidence) => {
      const tasks = saved.tasks.map((task) =>
        task.id === focus ? { ...task, revision: 2, status: 'in_progress' as const } : task,
      );
      const rewrite: EngineEvent = {
        type: 'task_replaced',
        ts: 3_000,
        phase: 'implementing',
        taskId: focus,
        revision: 2,
      };
      const replaced = reduceRunView(started, rewrite);
      const log =
        evidence === 'logged'
          ? reduceRunView(replaced, makeTaskStart({ taskId: focus, index: 1, total: 3 }))
          : replaced;
      const lineages =
        evidence === 'dispatched'
          ? {
              [focus]: {
                attempts: 1,
                dispatchedRevision: { [focus]: 2 },
                consultRecords: [],
                replacedParents: [],
              },
            }
          : undefined;
      const view = settleRunView(log, { ...saved, tasks, lineages }, false);

      expect(selectRunningBrief(view.briefs, view.phase)).toMatchObject({
        current: { id: 'T002', status: 'in_progress' },
        next: { id: 'T003' },
      });
    },
  );

  it('keeps the pending focus after the run resumes and before its next start event', () => {
    const parked = settleRunView(LOGGED, saved, false);
    const resume: EngineEvent = {
      type: 'workflow_resumed',
      ts: 3_000,
      phase: 'implementing',
    };
    const live = reduceRunView(parked, resume);

    expect(selectRunningBrief(live.briefs, live.phase)).toMatchObject({
      current: { id: 'T002', status: 'pending' },
      next: { id: 'T003' },
    });
  });
});

describe('settleRunView', () => {
  it('takes the saved phase over a log one step behind and keeps the logged times', () => {
    expect(settleRunView(LOGGED, makeWorkflowState({ phase: 'final-review' }), false)).toEqual({
      ...LOGGED,
      phase: 'final-review',
      messageReader: { seat: 'review' },
    });
  });

  it.each([
    ['a seat after a None pass', true, false],
    ['None after a seat pass', false, true],
  ])('names the REVIEW of the next pass, %s, over the logged one', (_, logged, next) => {
    const view: RunView = { ...LOGGED, phase: 'final-review', reviewNone: logged };
    expect(settleRunView(view, makeWorkflowState({ phase: 'final-review' }), next).reviewNone).toBe(
      next,
    );
  });

  it.each([
    ['worktree', true, { kind: 'apply' }],
    ['staged-copy', true, { kind: 'apply' }],
    ['checkout', true, { kind: 'completion' }],
    ['worktree', false, { kind: 'review', cycle: 0 }],
  ] as const)('reads the step after the last brief on a %s, REVIEW None %s', (kind, none, step) => {
    const state = makeWorkflowState({
      phase: 'final-review',
      workspace: { kind, path: '/tmp/run', base: { snapshotId: 'base', head: null } },
    });
    expect(settleRunView(LOGGED, state, none).afterLastBrief).toEqual(step);
  });

  it('reads a closed run as complete when its log stopped before the end', () => {
    expect(settleRunView(LOGGED, makeWorkflowState({ phase: 'complete' }), false).phase).toBe(
      'complete',
    );
  });

  it('takes who reads a message typed now from the saved state over the logged decision', () => {
    const state = makeWorkflowState({
      phase: 'implementing',
      tasks: [makeTask({ id: 'T002', status: 'in_progress' })],
      dispatchedTaskId: taskId('T002'),
    });
    const logged: RunView = { ...LOGGED, messageReader: { seat: 'review' } };
    expect(settleRunView(logged, state, false).messageReader).toEqual({
      seat: 'build',
      taskId: 'T002',
      timing: 'ends',
    });
    expect(
      settleRunView(
        logged,
        { ...state, pendingScheduledReview: { afterTaskId: taskId('T001') } },
        false,
      ).messageReader,
    ).toEqual({ seat: 'review' });
  });

  it('keeps the view when the log and the state agree', () => {
    expect(settleRunView(LOGGED, makeWorkflowState({ phase: 'implementing' }), false)).toEqual(
      LOGGED,
    );
  });

  it('takes the saved halt and the step it resumes at over a log that never prompted it', () => {
    const issue = makeRecoveryIssue();
    const state = makeWorkflowState({
      phase: 'implementing',
      tasks: [makeTask({ id: 'T002' })],
      attempt: 1,
      pendingRecovery: issue,
    });
    expect(settleRunView(LOGGED, state, false).halt).toEqual({
      issue,
      at: { kind: 'brief', taskId: 'T002', attempt: 1 },
    });
  });

  it('clears a logged halt the saved state no longer holds', () => {
    const halted: RunView = {
      ...LOGGED,
      halt: { issue: makeRecoveryIssue(), at: { kind: 'review', cycle: 0 } },
    };
    expect(
      settleRunView(halted, makeWorkflowState({ phase: 'implementing' }), false).halt,
    ).toBeNull();
  });

  it('lays the saved brief list over the logged one and keeps the logged checks', () => {
    const logged: RunView = {
      ...LOGGED,
      briefs: {
        ...EMPTY_BRIEFS,
        tasks: [{ id: 'T001', title: 'Logged', status: 'in_progress', route: { runner: 'codex' } }],
        checks: new Map([['T001', [{ id: 'C1', status: 'pass' }]]]),
        completedTasks: 1,
      },
    };
    const settled = settleRunView(
      logged,
      makeWorkflowState({
        phase: 'implementing',
        currentTaskIndex: 1,
        tasks: [
          makeTask({ id: 'T001', title: 'Saved', status: 'done' }),
          makeTask({ id: 'T002', suggestedFiles: ['src/b.ts'], action: 'modify' }),
        ],
      }),
      false,
    );
    expect(settled.briefs.tasks).toEqual([
      { id: 'T001', title: 'Saved', status: 'done', file: 'src/hello.ts', action: 'create' },
      {
        id: 'T002',
        title: 'Create hello module',
        status: 'pending',
        file: 'src/b.ts',
        action: 'modify',
      },
    ]);
    expect(settled.briefs.taskMap.get('T002')).toBe(settled.briefs.tasks[1]);
    expect(settled.briefs).toMatchObject({ currentTask: 2, totalTasks: 2, completedTasks: 1 });
    expect(settled.briefs.checks).toBe(logged.briefs.checks);
  });

  it('reads no brief position from a state with no briefs', () => {
    expect(
      settleRunView(LOGGED, makeWorkflowState({ phase: 'planning' }), false).briefs,
    ).toMatchObject({
      tasks: [],
      currentTask: 0,
      totalTasks: 0,
    });
  });
});

describe('settleRunView ask and stop', () => {
  const round: ClarificationQuestion[] = [{ id: 'module', type: 'input', text: 'Which module?' }];
  const conversation = {
    call: 'plan' as const,
    text: 'Before the plan',
    answers: [],
    questions: round,
  };

  it('takes the round the saved state waits on, and none once it is answered', () => {
    const waiting = makeWorkflowState({
      phase: 'planning',
      pendingPlannerConversation: { ...conversation, answered: false },
    });
    expect(settleRunView(LOGGED, waiting, false).questions).toEqual(round);
    const answered = makeWorkflowState({
      phase: 'planning',
      pendingPlannerConversation: { ...conversation, answered: true },
    });
    expect(settleRunView(LOGGED, answered, false).questions).toBeNull();
  });

  it('reopens the card of a typed plan the state is parked at', () => {
    const plan = {
      summary: 'One task.',
      decisions: [],
      criteria: [{ id: 'C1', text: 'Works.', checkIds: ['K1'] }],
      checks: [],
      validation: null,
    };
    expect(
      settleRunView(LOGGED, makeWorkflowState({ phase: 'reviewing-plan', plan }), false).planCard,
    ).toBe(true);
    expect(
      settleRunView(LOGGED, makeWorkflowState({ phase: 'reviewing-spec' }), false).planCard,
    ).toBe(false);
  });

  it('takes the files the saved stop kept and the error the saved failure names', () => {
    const settled = settleRunView(
      LOGGED,
      makeWorkflowState({
        phase: 'implementing',
        interruptedStep: {
          step: { kind: 'brief', taskId: taskId('T001'), attempt: 0 },
          source: 'user',
          cut: 'mid-step',
          kept: ['src/a.ts'],
          at: '2026-09-01T00:00:00.000Z',
        },
        lastFailure: {
          step: { kind: 'planner', call: 'plan' },
          message: 'Disk full',
          at: '2026-09-01T00:00:00.000Z',
        },
      }),
      false,
    );
    expect(settled).toMatchObject({ stopKept: ['src/a.ts'], failure: 'Disk full' });
  });
});
