import { describe, it, expect, beforeEach } from 'vitest';
import {
  MAX_EVENTS,
  MAX_MERGED_TEXT_LENGTH,
  appendTranscriptEvent,
  foldEventLog,
  mergeEvent,
} from './merge.js';
import { eventsStore, type EventsState } from './state.js';
import { addEvent } from '../actions/event.js';
import { resetWorkflow } from '../actions/reset.js';
import { markCancellationRequested } from '../actions/interrupt.js';
import { operationsStore } from '../operations/state.js';
import { taskId } from '../../../core/schemas/task.js';
import type { EngineEvent, EngineEventOf } from '../../../engine/events/types.js';
import { parseEngineEvent } from '../../../engine/events/schema.js';
import { buildActivityBatchViewModel } from '../../../features/workflow/conversation-rows/activity/batch-model.js';
import { groupEventsIntoSections } from '../../../core/sections/group.js';
import { buildConversationRowActions } from '../../../features/workflow/conversation-rows/row-actions/build.js';
import { projectRunnerCallEvents } from '../../../engine/calls/event-projection.js';
import type { RunnerCallEvent, RunnerCallWarningInput } from '../../../engine/calls/types.js';
import { normalizeRunnerCallWarning } from '../../../engine/calls/warnings.js';
import { makePlannerText, makePlannerStatus } from '#testing/helpers/events/planner.js';
import {
  makeRunnerCallActivity,
  makeRunnerCallCompleted,
} from '#testing/helpers/events/runner-call.js';
import { makeTaskStart, makeValidate, makeRetry } from '#testing/helpers/events/task.js';
import { makeRunnerActivity } from '#testing/helpers/events/workflow-activity.js';
import { buildConversationRows, rowText } from '#testing/helpers/event-rows.js';

function makeRunnerTextDelta(
  overrides?: Partial<EngineEventOf<'runner_call_text_delta'>>,
): EngineEventOf<'runner_call_text_delta'> {
  return {
    type: 'runner_call_text_delta',
    ts: Date.now(),
    phase: 'implementing',
    callId: 'call-1',
    role: 'planner',
    backendKind: 'cli',
    sequence: 1,
    channel: 'assistant',
    text: 'hidden telemetry',
    ...overrides,
  };
}

function makeRunnerStarted(
  overrides?: Partial<EngineEventOf<'runner_call_started'>>,
): EngineEventOf<'runner_call_started'> {
  return {
    type: 'runner_call_started',
    ts: 1_000,
    phase: 'implementing',
    callId: 'call-1',
    role: 'implementer',
    backendKind: 'cli',
    sequence: 1,
    runnerName: 'codex',
    model: 'gpt-5-mini',
    ...overrides,
  };
}

function makeRunnerWarning(
  overrides?: Partial<Omit<EngineEventOf<'runner_call_warning'>, 'warning'>> & {
    warning?: RunnerCallWarningInput;
  },
): EngineEventOf<'runner_call_warning'> {
  const { warning, ...eventOverrides } = overrides ?? {};
  return {
    type: 'runner_call_warning',
    ts: 1_100,
    phase: 'implementing',
    callId: 'call-1',
    role: 'implementer',
    backendKind: 'cli',
    sequence: 2,
    warning: normalizeRunnerCallWarning(
      warning ?? {
        code: 'provider_warning',
        message: 'provider warning',
        surface: 'activity',
      },
    ),
    ...eventOverrides,
  };
}

function makeRunnerError(
  overrides?: Partial<EngineEventOf<'runner_call_error'>>,
): EngineEventOf<'runner_call_error'> {
  return {
    type: 'runner_call_error',
    ts: 1_900,
    phase: 'implementing',
    callId: 'call-1',
    role: 'implementer',
    backendKind: 'cli',
    sequence: 7,
    status: 'failed',
    error: { code: 'failed', message: 'failed' },
    partial: true,
    startedAt: 1_000,
    endedAt: 1_900,
    durationMs: 900,

    nativeSessionId: null,
    ...overrides,
  };
}

function makeFullSuite(
  overrides?: Partial<EngineEventOf<'full_suite'>>,
): EngineEventOf<'full_suite'> {
  return {
    type: 'full_suite',
    ts: Date.now(),
    phase: 'implementing',
    status: 'running',
    stage: 'test',
    command: 'npm test',
    moment: 'pre-review',
    ...overrides,
  };
}

describe('eventsStore — append via addEvent', () => {
  beforeEach(() => resetWorkflow());

  it('settles a crash-cut reviewer check at resume before a later attempt runs the same check', () => {
    const started = makeFullSuite({ ts: 4_000, phase: 'final-review', id: 'V1' });
    const resumed: EngineEvent = { type: 'workflow_resumed', ts: 65_000, phase: 'final-review' };
    const restarted = { ...started, ts: 66_000 };
    const completed = {
      ...restarted,
      ts: 70_000,
      status: 'done',
      passed: true,
      duration: 4_000,
    } satisfies EngineEventOf<'full_suite'>;
    const events = [started, resumed, restarted, completed];
    const expected = [{ ...started, status: 'stopped' }, resumed, completed];
    for (const event of events) addEvent(event);
    expect(eventsStore.get().events).toEqual(expected);
    expect(foldEventLog(events).events).toEqual(expected);
    expect(started.status).toBe('running');
  });

  it.each(['failed', 'cancelled'] as const)(
    'keeps the %s call outcome in operations, outside the activity batch input',
    (status) => {
      addEvent(makeRunnerStarted());
      addEvent(makeRunnerActivity({ kind: 'read', stage: 'completed', label: 'reading file.ts' }));
      if (status === 'failed') addEvent(makeRunnerError());
      else addEvent({ type: 'workflow_cancelled', ts: 2_000, phase: 'implementing' });

      expect(operationsStore.get().byCallId.get('call-1')?.status).toBe(status);
      expect(eventsStore.get().events.map((event) => event.type)).toEqual(
        status === 'failed'
          ? ['runner_call_activity']
          : ['runner_call_activity', 'workflow_cancelled'],
      );
      expect(eventsStore.get().events[0]).toMatchObject({ kind: 'read', stage: 'completed' });
    },
  );

  // A run reopened at rest shows its cut call closed as interrupted, read off its log; continuing
  // it records that same close on the bus. The transcript states the close once.
  it('keeps one close of a cut call when the resume records the close the screen already read', () => {
    const cut = makeRunnerCallActivity({
      callId: 'implementer-2',
      ts: 45,
      activityId: 'implementer-2:terminal',
      stage: 'aborted',
      kind: 'error',
      label: 'aborted runner_interrupted',
      diagnosticPartial: 'SPLITBRIEF exited',
    });
    addEvent(cut);
    addEvent({ ...cut });
    expect(
      eventsStore.get().events.filter((event) => event.type === 'runner_call_activity'),
    ).toHaveLength(1);

    // Call ids restart with each process: the next process's close of a reused id is its own.
    addEvent({ type: 'workflow_resumed', ts: 60, phase: 'implementing' });
    addEvent({ ...cut });
    expect(
      eventsStore.get().events.filter((event) => event.type === 'runner_call_activity'),
    ).toHaveLength(2);
  });

  it('appends event to events array', () => {
    const event = makePlannerText();
    addEvent(event);
    const s = eventsStore.get();
    expect(s.events).toHaveLength(1);
    expect(s.events[0]).toEqual(event);
    const stored = s.events[0];
    addEvent(makePlannerStatus({ phase: 'specifying' }));
    expect(eventsStore.get().events).toHaveLength(2);
    expect(eventsStore.get().events[0]).toBe(stored);
    expect(eventsStore.get().events[0]).toEqual(event);
  });

  it('trims events to MAX_EVENTS when exceeded', () => {
    const events = Array.from({ length: MAX_EVENTS }, (_, i) =>
      makeRetry({ taskId: taskId(`T${String((i % 999) + 1).padStart(3, '0')}`) }),
    );
    for (const e of events) addEvent(e);
    addEvent(makeRetry({ taskId: taskId('T999') }));
    const s = eventsStore.get();
    expect(s.events).toHaveLength(MAX_EVENTS);
    expect((s.events[s.events.length - 1] as { taskId: string }).taskId).toBe('T999');
    expect((s.events[0] as { taskId: string }).taskId).toBe('T002');
  });

  it('preserves structural task events before evicting ordinary activity', () => {
    const structural = makeTaskStart({ taskId: taskId('T001'), index: 0 });
    const events = [
      structural,
      ...Array.from({ length: MAX_EVENTS - 1 }, (_, i) =>
        makeRetry({ taskId: taskId(`T${String((i % 998) + 2).padStart(3, '0')}`) }),
      ),
    ];

    const result = mergeEvent(events, makeRetry({ taskId: taskId('T999') }));

    expect(result).toHaveLength(MAX_EVENTS);
    expect(result).toContain(structural);
    expect(result[0]).toBe(structural);
    expect((result[result.length - 1] as { taskId: string }).taskId).toBe('T999');
  });

  it('keeps the opening request and a detached-HEAD warning past MAX_EVENTS activity events', () => {
    const request: EngineEvent = {
      type: 'user_message',
      ts: 1,
      phase: 'planning',
      text: 'Show the checkout warning with the activity.',
    };
    const warning: EngineEvent = {
      type: 'warning',
      ts: 2,
      phase: 'planning',
      message: [
        'Repository is in a detached HEAD state.',
        'The run leaves its changes uncommitted in your working tree; a commit you make on a detached HEAD belongs to no branch and is easy to lose.',
        'Fix: Check out a branch (e.g. `git switch -c splitbrief/work`) before you commit the changes.',
      ].join('\n'),
    };
    const activities = Array.from({ length: MAX_EVENTS + 1 }, (_, index) =>
      makeRunnerActivity({
        ts: 3 + index,
        sequence: index + 1,
        activityId: `call-1:tool:${index + 1}`,
      }),
    );
    const log: EngineEvent[] = [request, warning, ...activities];
    const keptActivities = activities.slice(activities.length - (MAX_EVENTS - 2));
    const expected = [request, warning, ...keptActivities];

    const folded = log.reduce<EngineEvent[]>(mergeEvent, []);
    for (const event of log) addEvent(event);
    const live = eventsStore.get().events;
    const replay = foldEventLog(log).events;

    expect(folded).toEqual(expected);
    expect(live).toEqual(folded);
    expect(replay).toEqual(folded);
    expect(folded).toHaveLength(MAX_EVENTS);
    expect(live).toHaveLength(MAX_EVENTS);
    expect(replay).toHaveLength(MAX_EVENTS);
    expect([folded[0], folded[1]]).toEqual([request, warning]);
    expect([live[0], live[1]]).toEqual([request, warning]);
    expect([replay[0], replay[1]]).toEqual([request, warning]);
  });

  it('hard-caps all-structural task_started streams at MAX_EVENTS', () => {
    const first = makeTaskStart({
      taskId: taskId('T001'),
      index: 0,
      title: 'first',
      total: MAX_EVENTS + 1,
    });
    const log: EngineEvent[] = [first];
    let events = mergeEvent([], first);
    for (let i = 2; i <= MAX_EVENTS; i += 1) {
      const next = makeTaskStart({
        taskId: taskId(`T${String((i % 998) + 2).padStart(3, '0')}`),
        index: i - 1,
        title: `task-${i}`,
        total: MAX_EVENTS + 1,
      });
      log.push(next);
      events = mergeEvent(events, next);
    }
    expect(events).toHaveLength(MAX_EVENTS);

    const overflow = makeTaskStart({
      taskId: taskId('T999'),
      index: MAX_EVENTS,
      title: 'overflow',
      total: MAX_EVENTS + 1,
    });
    log.push(overflow);
    const capped = mergeEvent(events, overflow);
    expect(capped).toHaveLength(MAX_EVENTS);
    expect(capped[0]).not.toBe(first);
    expect(capped[capped.length - 1]).toBe(overflow);

    const replay = foldEventLog(log).events;
    expect(replay).toHaveLength(MAX_EVENTS);
    expect(replay).toEqual(capped);
    expect(replay[0]).not.toBe(first);
    expect(replay[replay.length - 1]).toBe(overflow);
  });

  it('coalesces consecutive planner-text events', () => {
    addEvent(makePlannerText({ text: 'hello ' }));
    addEvent(makePlannerText({ text: 'world' }));
    const s = eventsStore.get();
    expect(s.events).toHaveLength(1);
    expect((s.events[0] as { text: string }).text).toBe('hello world');
  });

  it('keeps marked implementer messages separate while joining their token chunks', () => {
    const chunks = [
      makePlannerText({ role: 'implementer', text: 'First ' }),
      makePlannerText({ role: 'implementer', text: 'message.' }),
      makePlannerText({ role: 'implementer', text: 'Second ', messageStart: true }),
      makePlannerText({ role: 'implementer', text: 'message.' }),
    ];
    for (const chunk of chunks) addEvent(chunk);

    const live = eventsStore.get().events;
    expect(live.map((event) => (event.type === 'planner_text' ? event.text : ''))).toEqual([
      'First message.',
      'Second message.',
    ]);
    expect(foldEventLog(chunks).events).toEqual(live);
  });

  it('joins the held end of a word to the text row it ends, past the tool rows of its hold', () => {
    const chunks = [
      makePlannerText({ role: 'implementer', text: 'Checking test' }),
      makeRunnerActivity({ stage: 'started' }),
      makeRunnerActivity({ stage: 'completed' }),
      makePlannerText({ role: 'implementer', text: 's', continues: true }),
      makePlannerText({ role: 'implementer', text: 'Found 3.', subagentId: 'toolu_a' }),
      makePlannerText({ role: 'implementer', text: 'Done.' }),
    ];
    for (const chunk of chunks) addEvent(chunk);

    const live = eventsStore.get().events;
    expect(live.map((event) => (event.type === 'planner_text' ? event.text : event.type))).toEqual([
      'Checking tests',
      'runner_call_activity',
      'runner_call_activity',
      'Found 3.',
      'Done.',
    ]);
    expect(foldEventLog(chunks).events).toEqual(live);
  });

  it('starts a new row for the held end of a word when a call end comes before it', () => {
    const chunks = [
      makePlannerText({ role: 'implementer', text: 'Earlier call.' }),
      makeRunnerCallCompleted(),
      makeRunnerActivity({ stage: 'completed' }),
      makePlannerText({ role: 'implementer', text: 's', continues: true }),
    ];
    for (const chunk of chunks) addEvent(chunk);

    const live = eventsStore.get().events;
    expect(live).toHaveLength(4);
    expect(live[3]).toMatchObject({ type: 'planner_text', text: 's' });
    expect(foldEventLog(chunks).events).toEqual(live);
  });

  it('joins the held end of a sub-agent word to its sub-agent row and never to a main row', () => {
    const chunks = [
      makePlannerText({ role: 'implementer', text: 'Checking.' }),
      makeRunnerActivity({ stage: 'started' }),
      makePlannerText({ role: 'implementer', text: 'Reading the test', subagentId: 'toolu_a' }),
      makeRunnerActivity({ activityId: 'call-1:tool:2', stage: 'completed' }),
      makePlannerText({ role: 'implementer', text: 's', continues: true, subagentId: 'toolu_a' }),
      makePlannerText({ role: 'implementer', text: 'Found 3.', subagentId: 'toolu_a' }),
      makePlannerText({ role: 'implementer', text: 'Done.' }),
      makeRunnerActivity({ activityId: 'call-1:tool:3', stage: 'completed' }),
      makePlannerText({ role: 'implementer', text: 'x', continues: true, subagentId: 'toolu_a' }),
    ];
    for (const chunk of chunks) addEvent(chunk);

    const live = eventsStore.get().events;
    expect(live.map((event) => (event.type === 'planner_text' ? event.text : event.type))).toEqual([
      'Checking.',
      'runner_call_activity',
      'Reading the tests',
      'runner_call_activity',
      'Found 3.',
      'Done.',
      'runner_call_activity',
      'x',
    ]);
    expect(foldEventLog(chunks).events).toEqual(live);
  });

  it('gives each parallel sub-agent its own row and joins its held word end to its own row', () => {
    const chunks = [
      makePlannerText({ role: 'implementer', text: 'Checking.' }),
      makeRunnerActivity({ stage: 'started' }),
      makePlannerText({ role: 'implementer', text: 'Reading the test', subagentId: 'toolu_a' }),
      makePlannerText({ role: 'implementer', text: 'Looking at it.', subagentId: 'toolu_b' }),
      makeRunnerActivity({ activityId: 'call-1:tool:2', stage: 'completed' }),
      makePlannerText({ role: 'implementer', text: 's', continues: true, subagentId: 'toolu_a' }),
      makePlannerText({ role: 'implementer', text: 'Found 3.', subagentId: 'toolu_a' }),
      makePlannerText({ role: 'implementer', text: 'Done.' }),
    ];
    for (const chunk of chunks) addEvent(chunk);

    const live = eventsStore.get().events;
    expect(live.map((event) => (event.type === 'planner_text' ? event.text : event.type))).toEqual([
      'Checking.',
      'runner_call_activity',
      'Reading the tests',
      'Looking at it.',
      'runner_call_activity',
      'Found 3.',
      'Done.',
    ]);
    expect(foldEventLog(chunks).events).toEqual(live);
  });

  it('keeps a held main word start out of the main row before a sub-agent row', () => {
    const chunks = [
      makePlannerText({ role: 'implementer', text: 'Checking.' }),
      makeRunnerActivity({ stage: 'started' }),
      makePlannerText({ role: 'implementer', text: 'Found 3.', subagentId: 'toolu_a' }),
      makeRunnerActivity({ activityId: 'call-1:tool:2', stage: 'completed' }),
      makePlannerText({ role: 'implementer', text: 's', continues: true }),
      makePlannerText({ role: 'implementer', text: 'ure.' }),
    ];
    for (const chunk of chunks) addEvent(chunk);

    const live = eventsStore.get().events;
    expect(live.map((event) => (event.type === 'planner_text' ? event.text : event.type))).toEqual([
      'Checking.',
      'runner_call_activity',
      'Found 3.',
      'runner_call_activity',
      'sure.',
    ]);
    expect(foldEventLog(chunks).events).toEqual(live);
  });

  it('keeps legacy and extracted-code chunks joined without a boundary marker', () => {
    const old = makePlannerText({ role: 'implementer', text: 'export const ' });
    const next = makePlannerText({ role: 'implementer', text: 'value = 1;' });
    expect(parseEngineEvent(old)).toMatchObject(old);
    expect(parseEngineEvent({ ...next, messageStart: true })).toMatchObject({
      ...next,
      messageStart: true,
    });
    expect(foldEventLog([old, next]).events).toMatchObject([{ text: 'export const value = 1;' }]);
  });

  it('omits runner call text deltas and keeps visible planner text coalesced', () => {
    addEvent(makePlannerText({ text: 'visible ' }));
    addEvent(makeRunnerTextDelta({ text: 'hidden' }));
    addEvent(makePlannerText({ text: 'continued' }));

    const events = eventsStore.get().events;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'planner_text',
      text: 'visible continued',
    });
  });

  it('keeps only safe runner activity in the retained event log while raw stores update', () => {
    const rawSentinel = 'raw-runner-sentinel-92741';
    addEvent(makeRunnerStarted());
    addEvent(makeRunnerTextDelta({ text: `assistant ${rawSentinel}` }));
    addEvent({
      type: 'runner_call_tool_use',
      ts: 1_050,
      phase: 'implementing',
      callId: 'call-1',
      role: 'implementer',
      backendKind: 'cli',
      sequence: 2,
      stage: 'delta',
      toolUseId: 'tool-1',
      name: 'Bash',
      inputDelta: `{"command":"echo ${rawSentinel}"}`,
    });
    addEvent({
      type: 'runner_call_tool_use',
      ts: 1_060,
      phase: 'implementing',
      callId: 'call-1',
      role: 'implementer',
      backendKind: 'cli',
      sequence: 3,
      stage: 'done',
      toolUse: {
        id: 'tool-1',
        name: 'Bash',
        input: { command: `echo ${rawSentinel}` },
        output: `stdout ${rawSentinel}`,
      },
    });
    addEvent(
      makeRunnerWarning({
        warning: {
          code: 'provider_warning',
          message: `warning ${rawSentinel}`,
          surface: 'activity',
        },
      }),
    );
    addEvent({
      type: 'runner_call_session_id',
      ts: 1_080,
      phase: 'implementing',
      callId: 'call-1',
      role: 'implementer',
      backendKind: 'cli',
      sequence: 5,
      nativeSessionId: `native-${rawSentinel}`,
    });
    addEvent(
      makeRunnerActivity({
        kind: 'session',
        activityId: 'call-1:session',
        label: `session ${rawSentinel}`,
        target: `native-${rawSentinel}`,
        diagnosticPartial: 'safe diagnostic',
        rawAvailable: true,
        expandId: `raw-${rawSentinel}`,
      }),
    );
    addEvent(makeRunnerError({ error: { code: 'failed', message: `failed ${rawSentinel}` } }));

    const events = eventsStore.get().events;
    expect(events).toEqual([]);
    expect(JSON.stringify(events)).not.toContain(rawSentinel);

    expect(operationsStore.get().last).toMatchObject({
      callId: 'call-1',
      status: 'failed',

      reason: `failed ${rawSentinel}`,
    });
  });

  it('sanitizes generic info, warning and error messages before retaining them', () => {
    const secret = 'sk-abcdefghijklmnopqrst';

    addEvent({
      type: 'info',
      ts: 999,
      phase: 'planning',
      message: `info ${secret}\u001b[31m`,
    });
    addEvent({
      type: 'warning',
      ts: 1_000,
      phase: 'planning',
      message: `warn ${secret}\u001b]0;owned\u0007`,
    });
    addEvent({
      type: 'error',
      ts: 1_001,
      phase: 'planning',
      message: `err ${secret}\u001b[31m`,
    });

    expect(eventsStore.get().events).toEqual([
      {
        type: 'info',
        ts: 999,
        phase: 'planning',
        message: 'info sk-***REDACTED***',
      },
      {
        type: 'warning',
        ts: 1_000,
        phase: 'planning',
        message: 'warn sk-***REDACTED***',
      },
      {
        type: 'error',
        ts: 1_001,
        phase: 'planning',
        message: 'err sk-***REDACTED***',
      },
    ]);
  });

  it('keeps the line breaks of a warning that states its facts one per line', () => {
    addEvent({
      type: 'warning',
      ts: 1_000,
      phase: 'planning',
      message: 'Working tree has 1 changed file.\r\nExamples: README.md\nFix: Commit it.\u001b[31m',
    });

    expect(eventsStore.get().events).toMatchObject([
      { message: 'Working tree has 1 changed file.\nExamples: README.md\nFix: Commit it.' },
    ]);
  });

  it('keeps recorded axes through live and replay activity projection and sanitizes each word', () => {
    const event = makeRunnerActivity({ axes: ['high', '\u001b[31mthinking\u001b[0m'] });
    const expected = expect.objectContaining({ axes: ['high', 'thinking'], redacted: true });
    addEvent(event);
    expect(eventsStore.get().events).toEqual([expected]);
    expect(foldEventLog([event]).events).toEqual([expected]);
  });

  it('keeps raw warning model ids through the activity projection and sanitizes them', () => {
    const warningRow = {
      kind: 'warning',
      label: 'warning claude_fallback',
      diagnosticPartial: 'claude-opus-5-5 → claude-sonnet-5 (overloaded)',
      originalModel: 'claude-opus-5-5',
      fallbackModel: 'claude-sonnet-5',
    } as const;
    addEvent(makeRunnerActivity({ ...warningRow }));
    addEvent(
      makeRunnerActivity({
        ...warningRow,
        activityId: 'call-1:warning:2',
        sequence: 4,
        originalModel: 'claude-opus-5-5\u001b[31m',
      }),
    );

    const events = eventsStore.get().events;
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: 'runner_call_activity',
      originalModel: 'claude-opus-5-5',
      fallbackModel: 'claude-sonnet-5',
      redacted: false,
    });
    // A control character in an added string is stripped and marks the row for the raw surface.
    expect(events[1]).toMatchObject({
      originalModel: 'claude-opus-5-5',
      fallbackModel: 'claude-sonnet-5',
      redacted: true,
    });
    expect(JSON.stringify(events)).not.toContain('\u001b');
  });

  it('stops coalescing when a different event type arrives', () => {
    addEvent(makePlannerText({ text: 'a' }));
    addEvent(makePlannerStatus({ phase: 'specifying' }));
    addEvent(makePlannerText({ text: 'b' }));
    const s = eventsStore.get();
    expect(s.events).toHaveLength(3);
    expect((s.events[0] as { text: string }).text).toBe('a');
    expect((s.events[2] as { text: string }).text).toBe('b');
  });

  describe('validate coalescing', () => {
    it('replaces running validate event with updated stages', () => {
      addEvent(
        makeValidate({
          status: 'running',
          passed: false,
          stages: { typecheck: false, lint: false, test: false },
        }),
      );
      addEvent(
        makeValidate({
          status: 'running',
          passed: false,
          stages: { typecheck: true, lint: false, test: false },
        }),
      );
      const events = eventsStore.get().events;
      expect(events).toHaveLength(1);
      expect((events[0] as { stages: { typecheck: boolean } }).stages.typecheck).toBe(true);
    });

    it('replaces the running validate of a brief with its settled verdict', () => {
      addEvent(makeValidate({ taskId: taskId('T001'), status: 'running', passed: false }));
      addEvent(makeValidate({ taskId: taskId('T001'), status: 'done', passed: true }));
      const events = eventsStore.get().events;
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ status: 'done', passed: true });
    });

    it('keeps the running validate of another brief', () => {
      addEvent(makeValidate({ taskId: taskId('T001'), status: 'running', passed: false }));
      addEvent(makeValidate({ taskId: taskId('T002'), status: 'done', passed: true }));
      expect(eventsStore.get().events).toHaveLength(2);
    });

    it('does not replace done validate with running', () => {
      addEvent(
        makeValidate({
          status: 'done',
          passed: true,
          stages: { typecheck: true, lint: true, test: true },
        }),
      );
      addEvent(
        makeValidate({
          status: 'running',
          passed: false,
          stages: { typecheck: false, lint: false, test: false },
        }),
      );
      expect(eventsStore.get().events).toHaveLength(2);
    });
  });

  describe('full_suite coalescing', () => {
    it('replays 40k alternating running and done command events into capped settled rows', () => {
      const log = Array.from({ length: 40_000 }, (_, index) =>
        makeFullSuite({
          ts: index,
          status: index % 2 === 0 ? 'running' : 'done',
          passed: index % 2 !== 0,
        }),
      );

      const events = foldEventLog(log).events;

      expect(events).toHaveLength(MAX_EVENTS);
      expect(events.every((event) => event.type === 'full_suite' && event.status === 'done')).toBe(
        true,
      );
      expect(events[0]?.ts).toBe(20_001);
      expect(events.at(-1)?.ts).toBe(39_999);
    });

    it.each([
      ['full_suite', makeFullSuite({ id: 'K1', moment: 'plan', ts: 1_000 })],
      ['validate', makeValidate({ taskId: taskId('T001'), status: 'running', ts: 1_000 })],
    ] as const)('settles %s across a warning before Stop in live and replay logs', (_, running) => {
      const done: EngineEvent = { ...running, status: 'done', passed: true, ts: 2_000 };
      const warning: EngineEvent = {
        type: 'warning',
        ts: 1_500,
        phase: running.phase,
        message: 'The test pattern was refused.',
      };
      const stop: EngineEvent = { type: 'turn_interrupted', ts: 3_000, phase: running.phase };
      const log: EngineEvent[] = [running, warning, done, stop];
      for (const event of log) addEvent(event);
      const expected = [done, warning, stop];
      expect(eventsStore.get().events).toEqual(expected);
      expect(log.reduce(mergeEvent, [])).toEqual(expected);
      expect(foldEventLog(log).events).toEqual(expected);
      expect(running.status).toBe('running');
    });

    it('keeps one gate row as running stages update across a warning', () => {
      const gate = makeValidate({ taskId: taskId('T001'), status: 'running', ts: 1_000 });
      const done = { ...gate, status: 'done' as const, passed: true, ts: 3_000 };
      const warning: EngineEvent = {
        type: 'warning',
        ts: 1_500,
        phase: gate.phase,
        message: 'The test pattern was refused.',
      };
      const stop: EngineEvent = { type: 'turn_interrupted', ts: 4_000, phase: gate.phase };
      const log: EngineEvent[] = [
        gate,
        warning,
        { ...gate, activeStage: 'test', ts: 2_000 },
        done,
        stop,
      ];
      expect(log.reduce(mergeEvent, [])).toEqual([done, warning, stop]);
      expect(foldEventLog(log).events).toEqual([done, warning, stop]);
    });

    it('merges each plan render into its own settled row', () => {
      for (const id of ['R1', 'R2']) {
        const render = makeFullSuite({ id, moment: 'plan', scenario: `workflow-${id}` });
        addEvent(render);
        addEvent({ ...render, status: 'done', passed: true, duration: 14_200 });
      }
      expect(eventsStore.get().events).toHaveLength(2);
      expect(eventsStore.get().events).toEqual([
        expect.objectContaining({ id: 'R1', status: 'done' }),
        expect.objectContaining({ id: 'R2', status: 'done' }),
      ]);
    });

    it.each(['turn_interrupted', 'workflow_cancelled'] as const)(
      '%s settles every unfinished command in live and batch logs, preserving settled checks',
      (type) => {
        const settled = makeFullSuite({ id: 'V1', moment: 'brief', status: 'running', ts: 1_000 });
        const fix = makeFullSuite({ id: 'V2', moment: 'brief', ts: 3_000 });
        const render = makeFullSuite({
          id: 'R1',
          moment: 'plan',
          scenario: 'workflow-x',
          ts: 4_000,
        });
        const verify = makeFullSuite({ id: 'V6', moment: 'verify', ts: 4_500 });
        const gate = makeValidate({ status: 'running', activeStage: 'test', ts: 5_000 });
        const log = [
          settled,
          makePlannerText({ ts: 1_100 }),
          { ...settled, status: 'done' as const, passed: false, ts: 2_000 },
          fix,
          render,
          verify,
          gate,
          { type, ts: 6_000, phase: 'implementing' as const },
        ];
        for (const event of log) addEvent(event);
        const live = eventsStore.get().events;
        expect(live).toEqual(foldEventLog(log).events);
        expect(live).toContainEqual({ ...fix, status: 'stopped' });
        expect(live).toContainEqual({ ...render, status: 'stopped' });
        expect(live).toContainEqual({ ...verify, status: 'stopped' });
        expect(live).toContainEqual({ ...gate, status: 'stopped' });
        expect(live[0]).toEqual({ ...settled, status: 'done', passed: false, ts: 2_000 });
        expect(fix.status).toBe('running');
        expect(render.status).toBe('running');
      },
    );

    it.each([
      [true, 'stopped'],
      [false, 'running'],
    ] as const)(
      'a replay marked by a process that went away (%s) leaves its commands %s in live and batch logs',
      (processWentAway, status) => {
        const fix = makeFullSuite({ id: 'V1', moment: 'brief', ts: 1_000 });
        const check = makeFullSuite({ id: 'V2', moment: 'pre-review', ts: 2_000 });
        const verify = makeFullSuite({ id: 'V2', moment: 'verify', ts: 2_500 });
        const gate = makeValidate({ status: 'running', activeStage: 'test', ts: 3_000 });
        const complete: EngineEvent = {
          type: 'replay_complete',
          ts: 3_000,
          phase: 'idle',
          totalEvents: 4,
          durationMs: 2_000,
          ...(processWentAway && { processWentAway }),
        };
        const log = [fix, check, verify, gate, complete];
        for (const event of log) addEvent(event);
        const live = eventsStore.get().events;
        expect(live).toEqual(foldEventLog(log).events);
        expect(live).toEqual([
          { ...fix, status },
          { ...check, status },
          { ...verify, status },
          { ...gate, status },
          complete,
        ]);
      },
    );

    it('accepts the durable interruption after local stop intent to settle the transcript', () => {
      const fix = makeFullSuite({ id: 'V1', moment: 'brief', ts: 1_000 });
      addEvent(fix);
      markCancellationRequested({ ts: 2_000 });
      addEvent({ type: 'turn_interrupted', ts: 3_000, phase: 'implementing' });
      expect(eventsStore.get().events[0]).toEqual({ ...fix, status: 'stopped' });
    });

    it('replaces a running stage entry with its settled verdict', () => {
      addEvent(makeFullSuite({ status: 'running' }));
      addEvent(makeFullSuite({ status: 'done', passed: true, duration: 12_000 }));

      const events = eventsStore.get().events;
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: 'full_suite', status: 'done', passed: true });
    });

    it('keeps one row per stage run', () => {
      addEvent(makeFullSuite({ stage: 'typecheck', command: 'tsc --noEmit' }));
      addEvent(
        makeFullSuite({
          stage: 'typecheck',
          command: 'tsc --noEmit',
          status: 'done',
          passed: true,
        }),
      );
      addEvent(makeFullSuite({ stage: 'test', command: 'npm test' }));
      addEvent(makeFullSuite({ stage: 'test', command: 'npm test', status: 'done', passed: true }));

      const events = eventsStore.get().events;
      expect(events).toHaveLength(2);
      expect(events.map((event) => (event as { stage: string }).stage)).toEqual([
        'typecheck',
        'test',
      ]);
    });

    it('keys a reviewer check by its id: V1 settles in place, V2 gets a row of its own', () => {
      const check = (overrides: Partial<EngineEventOf<'full_suite'>>) =>
        makeFullSuite({ stage: undefined, phase: 'final-review', ...overrides });
      addEvent(check({ id: 'V1', command: 'tsc --noEmit' }));
      addEvent(check({ id: 'V2', command: 'npm test' }));
      addEvent(check({ id: 'V2', command: 'npm test', status: 'done', passed: false }));

      const events = eventsStore.get().events;
      expect(events).toHaveLength(2);
      expect(
        events.map((event) => (event.type === 'full_suite' ? [event.id, event.status] : [])),
      ).toEqual([
        ['V1', 'running'],
        ['V2', 'done'],
      ]);
    });

    it.each([{ type: 'turn_interrupted' }, { type: 'workflow_resumed', inProcess: true }] as const)(
      '$type settles a running check but leaves a running base re-run to its engine',
      (boundary) => {
        const check = (overrides: Partial<EngineEventOf<'full_suite'>>) =>
          makeFullSuite({ stage: undefined, phase: 'implementing', ...overrides });
        addEvent(check({ id: 'V1', status: 'running', moment: 'base' }));
        addEvent(check({ id: 'K1', status: 'running', moment: 'plan' }));
        addEvent({ ...boundary, ts: 2_000, phase: 'implementing' });

        expect(
          eventsStore
            .get()
            .events.flatMap((event) =>
              event.type === 'full_suite' ? [[event.id, event.status]] : [],
            ),
        ).toEqual([
          ['V1', 'running'],
          ['K1', 'stopped'],
        ]);
      },
    );

    it.each([
      {
        name: 'a stop or an end',
        end: { type: 'workflow_cancelled', ts: 3_000, phase: 'implementing' },
      },
      {
        name: 'a continue in a new process',
        end: { type: 'workflow_resumed', ts: 3_000, phase: 'implementing' },
      },
      {
        name: 'the reopen of a run whose process went away',
        end: {
          type: 'replay_complete',
          ts: 3_000,
          phase: 'idle',
          totalEvents: 2,
          durationMs: 0,
          processWentAway: true,
        },
      },
    ] as const)('settles a base re-run still running at $name', ({ end }) => {
      const log = foldEventLog([
        makeFullSuite({ stage: undefined, phase: 'implementing', id: 'V1', moment: 'base' }),
        { type: 'turn_interrupted', ts: 2_000, phase: 'implementing' },
        end,
      ]).events;

      expect(log.flatMap((event) => (event.type === 'full_suite' ? [event.status] : []))).toEqual([
        'stopped',
      ]);
    });

    it('keeps the base re-run of a settled check as a row of its own', () => {
      const check = (overrides: Partial<EngineEventOf<'full_suite'>>) =>
        makeFullSuite({ stage: undefined, phase: 'final-review', id: 'V1', ...overrides });
      addEvent(check({ status: 'running' }));
      addEvent(check({ status: 'done', passed: false }));
      addEvent(check({ status: 'running', moment: 'base' }));
      addEvent(check({ status: 'done', moment: 'base', passed: false }));

      const events = eventsStore.get().events;
      expect(
        events.map((event) => (event.type === 'full_suite' ? [event.moment, event.status] : [])),
      ).toEqual([
        ['pre-review', 'done'],
        ['base', 'done'],
      ]);
    });

    it('keeps a running check and its running base re-run as two rows when no verdict lands between', () => {
      const check = (overrides: Partial<EngineEventOf<'full_suite'>>) =>
        makeFullSuite({ stage: undefined, phase: 'final-review', id: 'V1', ...overrides });
      addEvent(check({ status: 'running' }));
      addEvent(check({ status: 'running', moment: 'base' }));

      const events = eventsStore.get().events;
      expect(
        events.map((event) => (event.type === 'full_suite' ? [event.moment, event.status] : [])),
      ).toEqual([
        ['pre-review', 'running'],
        ['base', 'running'],
      ]);
    });
  });

  it('mergeEvent caps text and keeps most recent content', () => {
    const base = [makePlannerText({ text: 'a'.repeat(MAX_MERGED_TEXT_LENGTH) })];
    const result = mergeEvent(base, makePlannerText({ text: 'RECENT' }));
    const text = (result[0] as { text: string }).text;
    expect(text.length).toBe(MAX_MERGED_TEXT_LENGTH);
    expect(text.endsWith('RECENT')).toBe(true);
  });

  it('does not merge planner_text across differing roles so implementer output stays separate', () => {
    const base = [makePlannerText({ text: 'planner thinking' })];
    const result = mergeEvent(
      base,
      makePlannerText({ text: 'implementer writing', role: 'implementer' }),
    );
    expect(result).toHaveLength(2);
    expect((result[0] as { text: string }).text).toBe('planner thinking');
    expect(result[1]).toMatchObject({ text: 'implementer writing', role: 'implementer' });
  });

  it('keeps the text of two calls apart across the end of the first call', () => {
    const log = foldEventLog([
      makePlannerText({ text: 'first call' }),
      makeRunnerCallCompleted({ role: 'planner' }),
      makePlannerText({ text: 'second call' }),
    ]).events;
    expect(log.map((event) => event.type)).toEqual([
      'planner_text',
      'runner_call_completed',
      'planner_text',
    ]);
  });

  it('does not merge planner_text across differing content formats', () => {
    const base = [makePlannerText({ text: 'plain log' })];
    const result = mergeEvent(base, makePlannerText({ text: '### Plan', content: 'markdown' }));

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ text: 'plain log' });
    expect(result[1]).toMatchObject({ text: '### Plan', content: 'markdown' });
  });

  describe('planner_heartbeat coalescing', () => {
    it('drops heartbeats from the retained event log', () => {
      addEvent({
        type: 'planner_heartbeat',
        ts: 1000,
        phase: 'planning',
        elapsedMs: 5000,
      });
      addEvent({
        type: 'planner_heartbeat',
        ts: 3000,
        phase: 'planning',
        elapsedMs: 7000,
      });
      expect(eventsStore.get().events).toHaveLength(0);
    });

    it('does not split visible rows around a heartbeat', () => {
      addEvent(makePlannerText({ text: 'a' }));
      addEvent({
        type: 'planner_heartbeat',
        ts: 1000,
        phase: 'planning',
        elapsedMs: 5000,
      });
      addEvent(makePlannerText({ text: 'b' }));
      const events = eventsStore.get().events;
      expect(events).toHaveLength(1);
      expect((events[0] as { text: string }).text).toBe('ab');
    });
  });
});

describe.each(['recorded', 'newly projected'] as const)('%s long tool call', (source) => {
  it('a long call retains its activity summary beside an earlier request and warning', () => {
    const request = {
      type: 'user_message',
      ts: 1,
      phase: 'implementing',
      text: 'Inspect the checkout',
    } satisfies EngineEvent;
    const warning = {
      type: 'warning',
      ts: 2,
      phase: 'implementing',
      message: 'Keep this checkout warning',
    } satisfies EngineEvent;
    const callId = `long-tool-${source}`;
    const early = Array.from({ length: 4 }, (_, index) =>
      makeRunnerActivity({
        callId,
        activityId: `${callId}:tool:early-${index}`,
        sequence: index,
        target: `src/early-${index}.ts`,
        label: `reading src/early-${index}.ts`,
        kind: 'read',
      }),
    );
    const context = { callId, role: 'implementer', backendKind: 'cli' } as const;
    const delta = {
      ...context,
      type: 'call_tool_use_delta',
      channel: 'tool',
      ts: 3,
      toolUseId: 'long-tool',
      name: 'Read',
      inputDelta: '{"file_path":"src/long.ts"}',
    } satisfies RunnerCallEvent;
    const opts = { phase: 'implementing', rootDir: '/project' } as const;
    const project =
      source === 'newly projected'
        ? (sequence: number) => projectRunnerCallEvents(delta, { ...opts, sequence })
        : (sequence: number) => [
            makeRunnerActivity({
              ...context,
              activityId: `${callId}:tool:long-tool`,
              sequence,
              stage: 'updated',
              kind: 'read',
              target: 'src/long.ts',
              label: 'reading src/long.ts',
            }),
          ];
    const log = [
      request,
      warning,
      ...early,
      ...Array.from({ length: MAX_EVENTS + 1 }, (_, index) => project(4 + index)).flat(),
      ...projectRunnerCallEvents(
        {
          ...context,
          type: 'call_tool_use_done',
          channel: 'tool',
          ts: 4,
          toolUse: { id: 'long-tool', name: 'Read', input: { file_path: 'src/long.ts' } },
        },
        { ...opts, sequence: MAX_EVENTS + 5 },
      ),
    ];
    const state = log.reduce<EventsState>(appendTranscriptEvent, {
      events: [],
      openCalls: new Map(),
    });
    const replay = foldEventLog(log).events;
    expect(state.events).toEqual(replay);
    expect(replay).toHaveLength(8);
    expect(replay.slice(0, 2)).toEqual([request, warning]);
    const activities = replay.filter((event) => event.type === 'runner_call_activity');
    const model = buildActivityBatchViewModel({
      batchKey: 'long',
      events: activities,
      expanded: true,
    });
    expect(model.headerCount).toBe(5);
    expect(model.visibleItems.map(({ value }) => value)).toEqual([
      'src/early-0.ts',
      'src/early-1.ts',
      'src/early-2.ts',
      'src/early-3.ts',
      'src/long.ts',
    ]);
  });
});

it('keeps a later recorded target without adding another activity row', () => {
  const first = makeRunnerActivity({
    callId: 'recorded-parallel',
    activityId: 'recorded-parallel:tool:read',
    stage: 'updated',
    kind: 'read',
    label: 'reading file',
    target: undefined,
    sequence: 1,
  });
  const parallel = makeRunnerActivity({
    callId: 'recorded-parallel',
    activityId: 'recorded-parallel:tool:write',
    stage: 'updated',
    kind: 'write',
    label: 'editing src/second.ts',
    target: 'src/second.ts',
    sequence: 2,
  });
  const matched = { ...first, label: 'reading src/first.ts', target: 'src/first.ts', sequence: 3 };
  const tail = { ...first, sequence: 4 };
  const log = [first, parallel, matched, tail];
  const live = log.reduce<EventsState>(appendTranscriptEvent, { events: [], openCalls: new Map() });
  const replay = foldEventLog(log);
  expect(live.events).toEqual(replay.events);
  expect(replay.events).toEqual([
    { ...first, label: matched.label, target: matched.target },
    parallel,
  ]);
});

it('shows a compacted tool update at its latest position within the same fold', () => {
  const toolUpdate = (tool: string, sequence: number) =>
    makeRunnerActivity({
      ts: 1,
      sequence,
      activityId: `call-1:tool:${tool}`,
      stage: 'updated',
      kind: 'read',
      label: `reading ${tool}.ts`,
      target: `${tool}.ts`,
    });
  const read = toolUpdate('read', 0);
  const warning = makeRunnerActivity({
    activityId: 'call-1:warning:tool-output',
    stage: 'warning',
    kind: 'warning',
    label: 'Tool reported a warning',
    diagnosticPartial: 'Tool reported a warning',
    target: undefined,
  });
  const before: EngineEvent[] = [
    read,
    toolUpdate('write', 1),
    warning,
    toolUpdate('search', 3),
    toolUpdate('list', 4),
  ];
  const latest = {
    ...read,
    sequence: 8,
    target: 'latest-read.ts',
    label: 'reading latest-read.ts',
  };
  const input = (events: EngineEvent[]) => ({
    sections: groupEventsIntoSections(events),
    cols: 100,
    viewportHeight: 30,
    streaming: { taskId: null, lines: [], active: false },
    expandedDiffs: new Set<string>(),
    expandedActivityBatches: new Set<string>(),
  });
  const activityKey = (events: EngineEvent[]) =>
    [...buildConversationRowActions(input(events)).values()].find(
      (action) => action.type === 'toggle-activity-batch',
    )?.key;
  const initial = foldEventLog(before);
  const key = activityKey(initial.events);
  if (key === undefined) throw new Error('Expected a fold for the recorded activities');

  for (const { events } of [
    appendTranscriptEvent(initial, latest),
    foldEventLog([...before, latest]),
  ]) {
    expect(activityKey(events)).toBe(key);
    const withFold = input(events);
    const collapsed = buildConversationRows(withFold).rows.map(rowText).join('\n');
    expect(collapsed).toContain('+2 earlier');
    expect(collapsed).toMatch(/search\.ts[\s\S]*list\.ts[\s\S]*latest-read\.ts/);
    expect(collapsed).not.toContain('write.ts');

    withFold.expandedActivityBatches.add(key);
    const expanded = buildConversationRows(withFold).rows.map(rowText).join('\n');
    expect(expanded).toMatch(
      /write\.ts[\s\S]*Tool reported a warning[\s\S]*search\.ts[\s\S]*list\.ts[\s\S]*latest-read\.ts/,
    );
  }
});

describe.each(['live append', 'replay'] as const)('%s across a standalone warning', (mode) => {
  it.each([false, true])('keeps the later update below the warning (expanded=%s)', (expanded) => {
    const update = (tool: string, target: string, sequence: number) =>
      makeRunnerActivity({
        ts: 1,
        sequence,
        activityId: `call-1:tool:${tool}`,
        stage: 'updated',
        kind: 'read',
        label: `reading ${target}`,
        target,
      });
    const log: EngineEvent[] = [
      update('a', 'old.ts', 1),
      { type: 'warning', ts: 1, phase: 'implementing', message: 'Watch this checkout' },
      update('b', 'second.ts', 2),
      update('c', 'third.ts', 3),
      update('d', 'fourth.ts', 4),
      update('a', 'latest.ts', 5),
    ];
    const { events } =
      mode === 'live append'
        ? log.reduce<EventsState>(appendTranscriptEvent, { events: [], openCalls: new Map() })
        : foldEventLog(log);
    const input = {
      sections: groupEventsIntoSections(events),
      cols: 100,
      viewportHeight: 30,
      streaming: { taskId: null, lines: [], active: false },
      expandedDiffs: new Set<string>(),
      expandedActivityBatches: new Set<string>(),
    };
    if (expanded) {
      for (const action of buildConversationRowActions(input).values()) {
        if (action.type === 'toggle-activity-batch') input.expandedActivityBatches.add(action.key);
      }
    }
    const rows = buildConversationRows(input).rows.map(rowText).join('\n');
    expect(
      rows.match(/old\.ts|Watch this checkout|second\.ts|third\.ts|fourth\.ts|latest\.ts/g),
    ).toEqual([
      'old.ts',
      'Watch this checkout',
      ...(expanded ? ['second.ts'] : []),
      'third.ts',
      'fourth.ts',
      'latest.ts',
    ]);
  });
});
