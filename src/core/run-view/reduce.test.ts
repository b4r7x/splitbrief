import { describe, expect, it } from 'vitest';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import type { StepRef } from '../schemas/run-step.js';
import { taskId } from '../schemas/task.js';
import type { SeatWait } from '../schemas/workflow/seat.js';
import { EMPTY_RUN_VIEW, reduceRunView, type RunView } from './reduce.js';

const RESET_AT = '2026-10-27T12:00:00.000Z';
const SAVED: SeatWait = {
  seat: 'build',
  resetAt: RESET_AT,
  tool: 'codex',
  kind: 'cli',
  holds: { tool: 'codex', kind: 'cli' },
};

const started = (fields: Record<string, unknown> = {}) => ({
  type: 'seat_wait_started',
  ts: 1_000,
  seat: 'build',
  resetAt: RESET_AT,
  tool: 'OpenAI Codex CLI',
  ...fields,
});
const ended = (fields: Record<string, unknown> = {}) => ({
  type: 'seat_wait_ended',
  ts: 2_000,
  seat: 'build',
  ...fields,
});

const taskStarted = (ts: number) => ({
  type: 'task_started',
  ts,
  phase: 'implementing',
  taskId: 'T001',
  title: 'first',
  index: 0,
  total: 1,
  file: 'a.ts',
  action: 'create',
});

function at(type: string, ts: number, phase?: string): { type: string; ts: number } {
  const event = { type, ts, phase };
  return event;
}

function fold(events: readonly { type: string; ts: number }[]): RunView {
  return events.reduce(reduceRunView, EMPTY_RUN_VIEW);
}

describe('reduceRunView reported models', () => {
  const roles = { planner: 'plan', implementer: 'build', review: 'review' } as const;
  const report = (role: keyof typeof roles, callId: string, resolvedModel?: string) => ({
    type: 'runner_call_session_id',
    ts: 1000,
    role,
    callId,
    runnerName: 'claude-code',
    backendKind: 'cli',
    resolvedModel,
  });

  it.each(['planner', 'implementer', 'review'] as const)(
    'clears the previous %s model on call start and keeps a report within the new call',
    (role) => {
      const previous = fold([
        report('planner', 'plan-first', 'plan-a'),
        report('implementer', 'build-first', 'build-a'),
        report('review', 'review-first', 'review-a'),
      ]);
      const seat = roles[role];
      const nextCall = { type: 'runner_call_started', ts: 2000, role, callId: 'next' };
      const current = reduceRunView(previous, nextCall);
      const otherReports = { ...previous.resolvedModels };
      delete otherReports[seat];
      expect(current.resolvedModels).toEqual(otherReports);

      expect(reduceRunView(current, report(role, nextCall.callId))).toBe(current);
      const reported = reduceRunView(current, report(role, nextCall.callId, 'model-b'));
      expect(reported.resolvedModels).toEqual({
        ...otherReports,
        [seat]: { runnerName: 'claude-code', backendKind: 'cli', resolvedModel: 'model-b' },
      });
      expect(reduceRunView(reported, report(role, nextCall.callId))).toBe(reported);
    },
  );
});

it('clears the previous model when another call starts on the same seat', () => {
  const call = { role: 'implementer', runnerName: 'claude', backendKind: 'cli', model: 'sonnet' };
  const first = { ...call, type: 'runner_call_started', ts: 1_000, callId: 'first' };
  const report = {
    ...first,
    type: 'runner_call_session_id',
    ts: 2_000,
    resolvedModel: 'claude-sonnet-4-6',
  };
  const second = { ...first, ts: 3_000, callId: 'second' };
  const lateReport = { ...report, ts: 4_000 };
  const nextReport = { ...report, ts: 5_000, callId: 'second', resolvedModel: 'claude-sonnet-5-5' };

  expect(fold([first, report]).resolvedModels.build?.resolvedModel).toBe('claude-sonnet-4-6');
  expect(fold([first, report, second]).resolvedModels.build).toBeUndefined();
  expect(fold([first, report, second, lateReport]).resolvedModels.build).toBeUndefined();
  expect(
    fold([first, report, second, nextReport, lateReport]).resolvedModels.build?.resolvedModel,
  ).toBe('claude-sonnet-5-5');
});

describe('an unanswered consult', () => {
  const started = { type: 'consult_started', ts: 1_000, phase: 'escalating', taskId: 'T001' };

  it.each([
    at('consult_answered', 2_000),
    at('turn_interrupted', 2_000),
    at('recovery_prompted', 2_000),
    { type: 'run_failed', ts: 2_000, message: 'Planner stopped' },
    at('workflow_cancelled', 2_000),
    { type: 'replay_complete', ts: 2_000, processWentAway: true },
    at('workflow_started', 2_000),
    taskStarted(2_000),
  ])('ends the wait on $type and accepts the next consult', (end) => {
    const waiting = fold([started]);
    expect(waiting.awaitsConsult).toBe(true);
    const done = reduceRunView(waiting, end);
    expect(done.awaitsConsult).toBe(false);
    expect(reduceRunView(done, { ...started, ts: 3_000 }).awaitsConsult).toBe(true);
  });
});

describe('reduceRunView seat wait', () => {
  it('sets a live wait from a start that carries the saved wait', () => {
    expect(fold([started({ wait: SAVED })]).seatWait).toEqual({
      tool: 'OpenAI Codex CLI',
      wait: SAVED,
      live: true,
    });
  });

  it('sets a live wait from the seat and reset of a start written before the saved wait', () => {
    expect(fold([started()]).seatWait).toEqual({
      tool: 'OpenAI Codex CLI',
      wait: { seat: 'build', resetAt: RESET_AT },
      live: true,
    });
  });

  it('changes nothing for a start without a tool or with a blank tool', () => {
    const view = fold([started({ wait: SAVED })]);
    expect(reduceRunView(EMPTY_RUN_VIEW, started({ tool: undefined }))).toBe(EMPTY_RUN_VIEW);
    expect(reduceRunView(view, started({ tool: '  ', resetAt: '2026-10-27T13:00:00.000Z' }))).toBe(
      view,
    );
  });

  it('replaces the first wait with a second start', () => {
    const view = fold([
      started({ wait: SAVED }),
      started({ seat: 'review', tool: 'Gemini CLI', resetAt: '2026-10-27T13:00:00.000Z' }),
    ]);
    expect(view.seatWait).toEqual({
      tool: 'Gemini CLI',
      wait: { seat: 'review', resetAt: '2026-10-27T13:00:00.000Z' },
      live: true,
    });
  });

  it('keeps the saved wait, no longer live, when the end says a stop kept it', () => {
    expect(fold([started({ wait: SAVED }), ended({ kept: true })]).seatWait).toEqual({
      tool: 'OpenAI Codex CLI',
      wait: SAVED,
      live: false,
    });
  });

  it('clears the wait on a plain end', () => {
    expect(fold([started({ wait: SAVED }), ended()])).toEqual(EMPTY_RUN_VIEW);
  });

  it('returns the same view for an end with no wait and for an unrelated event', () => {
    expect(reduceRunView(EMPTY_RUN_VIEW, ended({ kept: true }))).toBe(EMPTY_RUN_VIEW);
    const view = fold([started({ wait: SAVED })]);
    expect(reduceRunView(view, { type: 'heartbeat', ts: 3_000 })).toBe(view);
  });

  it('is live again when a kept wait starts once more', () => {
    expect(
      fold([started({ wait: SAVED }), ended({ kept: true }), started({ wait: SAVED })]),
    ).toEqual({
      ...EMPTY_RUN_VIEW,
      seatWait: { tool: 'OpenAI Codex CLI', wait: SAVED, live: true },
    });
  });
});

describe('reduceRunView phase', () => {
  it('sets the reader before the first phase without starting its clock', () => {
    const decision = { ...at('queue_reader', 1_000, 'planning'), seat: 'plan' };
    const beforeStart = reduceRunView(EMPTY_RUN_VIEW, decision);

    expect(beforeStart).toEqual({ ...EMPTY_RUN_VIEW, messageReader: { seat: 'plan' } });
    expect(reduceRunView(beforeStart, at('workflow_started', 2_000, 'planning'))).toEqual({
      ...beforeStart,
      phase: 'planning',
      phaseFirstSeen: { planning: 2_000 },
    });
  });

  it('updates the queue reader without moving the phase or its clock', () => {
    const view = fold([at('workflow_started', 1_000, 'final-review')]);
    const decision = at('queue_reader', 2_000, 'complete');
    const updated = reduceRunView({ ...view, messageReader: { seat: 'review' } }, decision);

    expect(updated.messageReader).toEqual({ seat: null });
    expect(updated.phase).toBe('final-review');
    expect(updated.phaseFirstSeen).toBe(view.phaseFirstSeen);
    expect(
      reduceRunView(updated, at('workflow_complete', 3_000, 'complete')).phaseFirstSeen,
    ).toEqual({
      'final-review': 1_000,
      complete: 3_000,
    });
  });

  it('moves to the phase an event names and dates each phase once, at its first event', () => {
    const view = fold([
      at('workflow_started', 1_000, 'planning'),
      taskStarted(2_000),
      at('task_validating', 3_000, 'validating-task'),
      taskStarted(4_000),
    ]);

    expect(view.phase).toBe('implementing');
    expect(view.phaseFirstSeen).toEqual({
      planning: 1_000,
      implementing: 2_000,
      'validating-task': 3_000,
    });
  });

  it('dates the phases again from a new run start', () => {
    const view = fold([
      at('workflow_started', 1_000, 'planning'),
      taskStarted(2_000),
      at('workflow_started', 5_000, 'planning'),
    ]);

    expect(view.phase).toBe('planning');
    expect(view.phaseFirstSeen).toEqual({ planning: 5_000 });
  });

  it('does not move for the replay markers, idle, or an event without a phase', () => {
    const view = fold([taskStarted(1_000)]);

    expect(reduceRunView(view, at('replay_started', 2_000, 'planning'))).toBe(view);
    expect(reduceRunView(view, at('replay_complete', 3_000, 'planning'))).toBe(view);
    expect(reduceRunView(view, at('planner_status', 4_000, 'idle'))).toBe(view);
    expect(reduceRunView(view, at('heartbeat', 5_000))).toBe(view);
  });

  it('returns the same view for a phase it already stands in', () => {
    const view = fold([at('task_validating', 1_000, 'validating-task')]);

    expect(reduceRunView(view, at('task_validating', 2_000, 'validating-task'))).toBe(view);
  });
});

describe('reduceRunView halt', () => {
  const issue = makeRecoveryIssue({ id: 'halt-1' });
  const step: StepRef = { kind: 'brief', taskId: taskId('T001'), attempt: 0 };
  const prompted = (fields: Record<string, unknown> = { issue, at: step }) => ({
    type: 'recovery_prompted',
    ts: 1_000,
    ...fields,
  });
  const halted = (): RunView => fold([prompted()]);
  const resolved = (issueId: string) => ({ type: 'recovery_resolved', ts: 2_000, issueId });

  it('holds the halt and the step a prompt names', () => {
    expect(halted().halt).toEqual({ issue, at: step });
  });

  it('changes nothing for a prompt written before the log carried its issue', () => {
    expect(reduceRunView(EMPTY_RUN_VIEW, prompted({}))).toBe(EMPTY_RUN_VIEW);
    expect(reduceRunView(EMPTY_RUN_VIEW, prompted({ issue }))).toBe(EMPTY_RUN_VIEW);
  });

  it('clears the halt when the run resolves it', () => {
    expect(reduceRunView(halted(), resolved('halt-1')).halt).toBeNull();
  });

  it('keeps the halt when the run resolves another one', () => {
    const view = halted();
    expect(reduceRunView(view, resolved('halt-0'))).toBe(view);
  });

  it.each(['workflow_cancelled', 'workflow_complete', 'workflow_started'])(
    'clears the halt on %s',
    (type) => {
      expect(reduceRunView(halted(), { type, ts: 2_000 }).halt).toBeNull();
    },
  );
});

const event = (type: string, ts: number, fields: Record<string, unknown> = {}) => ({
  type,
  ts,
  ...fields,
});

describe('reduceRunView ask', () => {
  const round = [{ id: 'module', type: 'input', text: 'Which module?' }];
  const asked = event('planner_questions_asked', 1_000, { phase: 'planning', questions: round });

  it('holds an asked round until the user sends the next message', () => {
    expect(fold([asked]).questions).toEqual(round);
    expect(fold([asked, event('user_message', 2_000, { text: '' })]).questions).toBeNull();
  });

  it('takes the next round over the first', () => {
    const next = [{ id: 'api', type: 'confirm', text: 'Keep the API?' }];
    const second = event('planner_questions_asked', 2_000, { questions: next });
    expect(fold([asked, second]).questions).toEqual(next);
  });

  it('forgets the round of an earlier run start', () => {
    expect(fold([asked, event('workflow_started', 2_000)]).questions).toBeNull();
  });

  it.each(['plan_approved', 'plan_rejected', 'plan_regenerated', 'workflow_started'])(
    'closes an opened plan card on %s',
    (type) => {
      const opened = fold([event('plan_card_opened', 1_000)]);
      expect(opened.planCard).toBe(true);
      expect(reduceRunView(opened, event(type, 2_000)).planCard).toBe(false);
    },
  );
});

describe('reduceRunView stop', () => {
  const cut = event('turn_interrupted', 1_000, { kept: ['a.ts', 'b.ts'] });

  it('holds the files a stop kept, and none for a stop that kept nothing', () => {
    expect(fold([cut]).stopKept).toEqual(['a.ts', 'b.ts']);
    expect(fold([cut, event('turn_interrupted', 2_000)]).stopKept).toEqual([]);
  });

  it('holds the step a stop landed on until the run goes on', () => {
    const landed = event('turn_interrupted', 1_000, { step: { kind: 'apply' } });
    expect(fold([landed]).stopStep).toEqual({ kind: 'apply' });
    expect(fold([landed, event('workflow_resumed', 2_000)]).stopStep).toBeNull();
    expect(fold([landed, event('workflow_started', 2_000)]).stopStep).toBeNull();
    expect(fold([event('turn_interrupted', 1_000)]).stopStep).toBeNull();
  });

  it('drops a kept file a reject put back', () => {
    const rejected = event('run_rejected', 2_000, { restored: ['a.ts', 'c.ts'] });
    expect(fold([cut, rejected]).stopKept).toEqual(['b.ts']);
    const view = fold([cut]);
    expect(reduceRunView(view, event('run_rejected', 2_000, { restored: ['c.ts'] }))).toBe(view);
  });

  it('holds the error a failed step stopped on', () => {
    expect(fold([event('run_failed', 1_000, { message: 'Disk full' })]).failure).toBe('Disk full');
  });

  const briefCut = event('turn_interrupted', 1_000, {
    at: 'mid-step',
    step: { kind: 'brief', taskId: 'T001', attempt: 1 },
  });

  it.each<[string, Record<string, unknown>, boolean]>([
    [
      'a stop inside a brief',
      { at: 'mid-step', step: { kind: 'brief', taskId: 'T001', attempt: 1 } },
      true,
    ],
    [
      'a stop before a brief',
      { at: 'boundary', step: { kind: 'brief', taskId: 'T001', attempt: 0 } },
      false,
    ],
    [
      'a stop inside a planner call',
      { at: 'mid-step', step: { kind: 'planner', call: 'plan' } },
      false,
    ],
    ['a stop that names no step', { at: 'mid-step' }, false],
  ])('marks the brief cut only for %s', (_name, fields, cut) => {
    expect(fold([event('turn_interrupted', 1_000, fields)]).briefCut).toBe(cut);
  });

  it.each<[string, { type: string; ts: number }]>([
    ['a call starts', event('runner_call_started', 3_000, { callId: 'c1', role: 'implementer' })],
    ['a brief starts', taskStarted(3_000)],
    ['a new run starts', event('workflow_started', 3_000, { phase: 'planning' })],
  ])('keeps the brief cut through a resume, until %s', (_name, next) => {
    const view = fold([briefCut, event('workflow_resumed', 2_000, { phase: 'escalating' })]);
    expect(view.briefCut).toBe(true);
    expect(reduceRunView(view, next).briefCut).toBe(false);
  });

  it.each(['workflow_resumed', 'workflow_started'])('clears the stop on %s', (type) => {
    const view = fold([cut, event('run_failed', 1_500, { message: 'Disk full' })]);
    expect(reduceRunView(view, event(type, 2_000))).toMatchObject({ stopKept: [], failure: null });
  });
});

describe('reduceRunView apply', () => {
  it('starts the clock with the Apply and stops it when the Apply ends', () => {
    const started = fold([event('apply_started', 1_000)]);
    expect(started.apply).toEqual({ since: 1_000, until: null });
    expect(reduceRunView(started, event('apply_finished', 4_000)).apply).toEqual({
      since: 1_000,
      until: 4_000,
    });
  });

  it('changes nothing for an end with no start', () => {
    expect(reduceRunView(EMPTY_RUN_VIEW, event('apply_finished', 4_000))).toBe(EMPTY_RUN_VIEW);
  });

  it('forgets the Apply of an earlier run start', () => {
    const view = fold([event('apply_started', 1_000), event('workflow_started', 2_000)]);
    expect(view.apply).toBeNull();
  });
});

describe('reduceRunView review none', () => {
  const pass = (ts: number, fields: Record<string, unknown> = {}) =>
    event('workflow_config', ts, {
      phase: 'final-review',
      plannerTool: 'claude-code',
      implementerTool: 'ollama',
      ...fields,
    });

  it('reads REVIEW None from the seats the latest run pass holds', () => {
    const none = fold([pass(1_000, { reviewerSeat: 'none' })]);
    expect(none.reviewNone).toBe(true);
    expect(reduceRunView(none, event('full_suite', 2_000, { phase: 'final-review' }))).toBe(none);
    expect(reduceRunView(none, pass(3_000, { reviewerTool: 'codex' })).reviewNone).toBe(false);
  });

  it('reads no REVIEW None before a run pass or for a pass that a seat reviews', () => {
    expect(EMPTY_RUN_VIEW.reviewNone).toBe(false);
    expect(fold([pass(1_000, { reviewerTool: 'codex' })]).reviewNone).toBe(false);
  });
});

describe('reduceRunView brief kept', () => {
  const brief = (type: string, ts: number) =>
    event(type, ts, {
      phase: 'implementing',
      taskId: 'T002',
      title: 'second',
      index: 1,
      total: 2,
      attempt: 0,
    });
  const reverted = (briefKept: number) =>
    event('info', 2_000, {
      phase: 'implementing',
      message: 'T002 attempt reverted: 2 files',
      briefKept,
    });

  it('holds the count of brief files the revert row says are still changed', () => {
    expect(fold([brief('task_started', 1_000)]).briefKept).toBeNull();
    expect(fold([brief('task_started', 1_000), reverted(0)]).briefKept).toBe(0);
    expect(fold([brief('task_started', 1_000), reverted(1)]).briefKept).toBe(1);
  });

  it('holds the count a restore warning carries', () => {
    const restored = event('warning', 3_000, {
      phase: 'implementing',
      message: 'Restored 1 change of the failing brief to its start: src/main.ts',
      briefKept: 0,
    });
    expect(fold([brief('task_started', 1_000), reverted(1), restored]).briefKept).toBe(0);
  });

  it('knows nothing from a row that carries no count', () => {
    const plain = event('info', 2_000, {
      phase: 'implementing',
      message: 'T002 attempt reverted: 2 files',
      category: 'workspace',
      code: 'attempt_reverted',
    });
    expect(fold([brief('task_started', 1_000), plain]).briefKept).toBeNull();
  });

  const denied = (fields: Record<string, unknown>) =>
    event('error', 3_000, {
      phase: 'implementing',
      message: 'Task changed files blocked by approval gate: no.',
      ...fields,
    });

  it('holds the count a denial error row carries', () => {
    expect(fold([brief('task_started', 1_000), denied({ briefKept: 0 })]).briefKept).toBe(0);
  });

  it('knows nothing from an error row that carries no count', () => {
    expect(fold([brief('task_started', 1_000), denied({})]).briefKept).toBeNull();
  });

  it.each(['implementer_generate_running', 'task_started', 'task_retry', 'workflow_resumed'])(
    'forgets the count when the next attempt starts on %s',
    (type) => {
      const view = fold([brief('task_started', 1_000), reverted(0)]);
      expect(reduceRunView(view, brief(type, 3_000)).briefKept).toBeNull();
    },
  );

  it('holds the count a brief start carries until its first BUILD call starts', () => {
    const started = (briefKept: number) =>
      event('task_started', 1_000, {
        phase: 'implementing',
        taskId: 'T002',
        title: 'second',
        index: 1,
        total: 2,
        briefKept,
      });
    expect(fold([started(0)]).briefKept).toBe(0);
    expect(fold([reverted(0), started(2)]).briefKept).toBe(2);
    expect(fold([started(2), brief('implementer_generate_running', 2_000)]).briefKept).toBeNull();
  });

  it('holds the count a consult start carries after the BUILD call ended, until the next call starts', () => {
    const consulting = (fields: Record<string, unknown>) =>
      event('consult_started', 3_000, { phase: 'escalating', taskId: 'T002', ...fields });
    const called = [
      brief('task_started', 1_000),
      reverted(1),
      brief('implementer_generate_running', 2_000),
    ];

    expect(fold([...called, consulting({ briefKept: 0 })]).briefKept).toBe(0);
    expect(fold([...called, consulting({ briefKept: 2 })]).briefKept).toBe(2);
    expect(fold([...called, consulting({})]).briefKept).toBeNull();
    expect(fold([brief('task_started', 1_000), reverted(1), consulting({})]).briefKept).toBe(1);
    expect(
      fold([...called, consulting({ briefKept: 0 }), brief('implementer_generate_running', 4_000)])
        .briefKept,
    ).toBeNull();
  });

  it.each(['implementer_generate_done', 'implementer_generate_failed'])(
    'holds the count of a step that recorded the writes after %s, until the next call starts',
    (end) => {
      const ended = (fields: Record<string, unknown>) =>
        event('task_writes_recorded', 3_000, { phase: 'implementing', taskId: 'T002', ...fields });
      const called = [
        brief('task_started', 1_000),
        reverted(1),
        brief('implementer_generate_running', 2_000),
        brief(end, 2_500),
      ];

      expect(fold([...called, ended({ briefKept: 0 })]).briefKept).toBe(0);
      expect(fold([...called, ended({ briefKept: 2 })]).briefKept).toBe(2);
      expect(fold([...called, ended({})]).briefKept).toBeNull();
      expect(
        fold([...called, ended({ briefKept: 0 }), brief('implementer_generate_running', 4_000)])
          .briefKept,
      ).toBeNull();
    },
  );
});

describe('reduceRunView held attempt', () => {
  const running = (ts: number, fields: Record<string, unknown> = {}) =>
    event('implementer_generate_running', ts, {
      phase: 'implementing',
      taskId: 'T001',
      ...fields,
    });

  it('holds what the brief kept at the attempt start while its BUILD call runs', () => {
    expect(EMPTY_RUN_VIEW.attempt).toBeNull();
    expect(fold([running(1_000, { keptAtStart: 0 })]).attempt).toEqual({ kept: 0 });
    expect(fold([running(1_000, { keptAtStart: 2 })]).attempt).toEqual({ kept: 2 });
  });

  it('knows no count from a call start that carries none', () => {
    expect(fold([running(1_000)]).attempt).toEqual({ kept: null });
  });

  it('keeps the count of a call row and of a revert row apart', () => {
    const view = fold([running(1_000, { keptAtStart: 1 })]);
    expect(view.briefKept).toBeNull();
    expect(
      reduceRunView(
        view,
        event('info', 2_000, { phase: 'implementing', message: 'reverted', briefKept: 0 }),
      ),
    ).toMatchObject({ attempt: { kept: 1 }, briefKept: 0 });
  });

  it.each([
    'implementer_generate_done',
    'implementer_generate_failed',
    'task_started',
    'task_retry',
    'workflow_started',
    'workflow_resumed',
    'turn_interrupted',
    'recovery_prompted',
  ])('ends the attempt on %s', (type) => {
    const view = fold([running(1_000, { keptAtStart: 1 })]);
    expect(
      reduceRunView(view, event(type, 2_000, { phase: 'implementing', taskId: 'T001' })).attempt,
    ).toBeNull();
  });

  it('holds from the attempt start what a put-back of the attempt leaves, and keeps the brief start count', () => {
    const started = event('task_started', 1_000, {
      phase: 'implementing',
      taskId: 'T001',
      title: 'first',
      index: 0,
      total: 1,
      briefKept: 1,
    });
    const acquired = (fields: Record<string, unknown>) =>
      event('task_attempt_started', 2_000, { phase: 'implementing', taskId: 'T001', ...fields });

    expect(fold([started, acquired({ keptAtStart: 0 })])).toMatchObject({
      attempt: { kept: 0 },
      briefKept: 1,
    });
    expect(fold([started, acquired({})]).attempt).toEqual({ kept: null });
    expect(
      fold([started, acquired({ keptAtStart: 0 }), running(3_000, { keptAtStart: 0 })]).attempt,
    ).toEqual({ kept: 0 });
  });

  it('changes nothing on an event that neither starts nor ends an attempt', () => {
    const view = fold([running(1_000, { keptAtStart: 1 })]);
    expect(reduceRunView(view, event('task_validating', 2_000, { taskId: 'T001' }))).toBe(view);
  });
});
