import { describe, expect, it } from 'vitest';
import { PHASES } from '../../../core/schemas/enums.js';
import { taskId } from '../../../core/schemas/task.js';
import { EngineEventSchema } from '../../../engine/events/schema.js';
import { addEvent } from '../../../stores/workflow/actions/event.js';
import { resetWorkflow } from '../../../stores/workflow/actions/reset.js';
import { lifecycleStore } from '../../../stores/workflow/lifecycle/state.js';
import { operationsStore, selectRunningSuite } from '../../../stores/workflow/operations/state.js';
import { runViewStore } from '../../../stores/workflow/run-view.js';
import type { EngineEvent } from '../../../engine/events/types.js';
import {
  makeRunnerCallCompleted,
  makeRunnerCallStarted,
} from '#testing/helpers/events/runner-call.js';
import { makeTaskStart } from '#testing/helpers/events/task.js';
import { deriveBuildProgress } from './build-progress/derive.js';
import { deriveLiveStatus } from './live-activity.js';
import {
  activeVerb,
  suiteStatusParts,
  suiteStageParts,
  reviewActivityParts,
  reviewActivitySpans,
} from './phase-verb.js';

function suiteStageText(suite: Parameters<typeof suiteStageParts>[0]): string {
  return suiteStageParts(suite, 'live')
    .map((part) => part.text)
    .join('');
}

it.each(['live', 'transcript'] as const)(
  'returns %s check seat words and concept separators without a stage prefix',
  (context) => {
    expect(
      suiteStageParts({ id: 'V1', moment: 'pre-review', command: 'npm test' }, context),
    ).toEqual([
      { text: 'Reviewer', tone: 'reviewer' },
      { text: ' check V1', tone: 'textDim' },
      { text: ' · ', tone: 'textDim' },
      { text: 'npm test', tone: 'textDim' },
    ]);
    expect(reviewActivityParts(null, null, false)).toEqual({
      prefix: [
        { text: 'Review', tone: 'reviewer' },
        { text: ' · ', tone: 'textDim' },
      ],
      identity: null,
      suffix: [{ text: 'reviewing changes', tone: 'textDim' }],
    });
  },
);

it.each([['verdict', 'reviewing changes']] as const)(
  'keeps the review identity separate from the %s suffix',
  (step, words) => {
    resetWorkflow();
    addEvent({
      type: 'review_started',
      ts: 1_000,
      phase: 'final-review',
      scope: 'final',
      tool: 'codex',
    });
    addEvent({ type: 'review_step', ts: 1_000, phase: 'final-review', step });
    const operation = operationsStore.get().active;
    expect(reviewActivityParts(operation, 'codex · gpt-5', false)).toEqual({
      prefix: [
        { text: 'Review', tone: 'reviewer' },
        { text: ' · ', tone: 'textDim' },
      ],
      identity: { text: 'codex · gpt-5', tone: 'reviewer' },
      suffix: [
        { text: ' · ', tone: 'textDim' },
        { text: words, tone: 'textDim' },
      ],
    });
    resetWorkflow();
  },
);

it('says the reviewer answers again on the call after a refused answer', () => {
  resetWorkflow();
  addEvent({ type: 'review_step', ts: 1_000, phase: 'final-review', step: 'verdict' });
  addEvent({
    type: 'seat_answer_refused',
    ts: 2_000,
    phase: 'final-review',
    seat: 'reviewer',
    reasons: ['Task T001 is missing from the verdict.'],
  });
  addEvent(makeRunnerCallStarted({ ts: 2_100, phase: 'final-review', role: 'review' }));
  const text = reviewActivitySpans(reviewActivityParts(operationsStore.get().active, null, false))
    .map((part) => part.text)
    .join('');
  expect(text).toBe('Review · answering again');
  resetWorkflow();
});

it.each([
  [
    { id: 'R1', moment: 'plan', scenario: 'workflow-x', command: 'npm run tui-shots' },
    'Render workflow-x',
  ],
  [{ id: 'V1', moment: 'base', command: 'npm test' }, 'Base re-run V1'],
  [{ id: 'V1', moment: 'brief', command: 'npm test' }, 'Fix check V1'],
  [{ id: 'K034', moment: 'plan', taskId: taskId('T007'), command: 'npm test' }, 'T007 check K034'],
  [{ id: 'P1', moment: 'plan', command: 'npm test' }, 'Plan check P1'],
  [{ id: 'T001-K1', moment: 'plan', taskId: taskId('T001'), command: 'npm test' }, 'Check T001-K1'],
  [
    { id: 'T002-K1', moment: 'plan', taskId: taskId('T001'), command: 'npm test' },
    'T001 check T002-K1',
  ],
  [{ moment: 'base', command: 'npm test' }, 'Base re-run'],
  [{ moment: 'brief', command: 'npm test' }, 'Fix check'],
] as const)('paints the %s lead for live activity and transcript rows', (suite, lead) => {
  for (const [context, tone] of [
    ['live', 'text'],
    ['transcript', 'textDim'],
  ] as const) {
    expect(suiteStageParts(suite, context)).toEqual([
      { text: lead, tone },
      ...('scenario' in suite
        ? []
        : [
            { text: ' · ', tone: 'textDim' },
            { text: suite.command, tone: 'textDim' },
          ]),
    ]);
  }
});

it.each([
  ['live', 'text'],
  ['transcript', 'textDim'],
] as const)(
  'ends a %s check that has no command on its lead, with no empty slot',
  (context, tone) => {
    expect(
      suiteStageParts({ id: 'K4', moment: 'plan', taskId: taskId('T002'), command: '' }, context),
    ).toEqual([{ text: 'T002 check K4', tone }]);
  },
);

it('ends the live status of a check that has no command on its lead', () => {
  expect(
    suiteStatusText({
      phase: 'implementing',
      suite: { id: 'K4', moment: 'plan', taskId: taskId('T002'), command: '' },
    }),
  ).toBe('T002 check K4');
});

describe('activeVerb', () => {
  it('uses the review activity wording for a running reviewer and for a waiting verdict', () => {
    resetWorkflow();
    try {
      addEvent(makeRunnerCallStarted({ phase: 'final-review', role: 'review' }));
      for (const reviewerLabel of ['codex · gpt-5', 'Claude Code CLI · Sonnet 4.5']) {
        const spans = reviewActivitySpans(
          reviewActivityParts(operationsStore.get().active, reviewerLabel, false),
        );
        expect(activeVerb('final-review', reviewerLabel, null)).toBe(
          spans.map((span) => span.text).join(''),
        );
      }
      expect(activeVerb('final-review', null, null)).toBe(
        reviewActivitySpans(reviewActivityParts(null, null, false))
          .map((span) => span.text)
          .join(''),
      );
    } finally {
      resetWorkflow();
    }
  });

  it.each([
    {
      name: 'ordinary',
      next: { status: 'running', call: 'plan', turn: 'open' },
      verb: 'Planning…',
    },
    { name: 'repair', next: null, verb: 'Repairing the plan…' },
    { name: 'old log', next: { status: 'running', call: 'plan' }, verb: 'Planning…' },
    { name: 'legacy tasks', next: { status: 'running', call: 'tasks' }, verb: 'Compiling briefs…' },
    { name: 'settled', next: { status: 'done', call: 'plan' }, verb: 'Planning…' },
  ] as const)('shows $name plan activity', ({ next, verb }) => {
    resetWorkflow();
    const repair = {
      type: 'planner_status',
      ts: 1,
      phase: 'planning',
      status: 'running',
      call: 'plan',
      turn: 'repair',
    } as const;
    try {
      addEvent(repair);
      if (next !== null)
        addEvent(
          EngineEventSchema.parse({ type: 'planner_status', ts: 2, phase: 'planning', ...next }),
        );
      const { plannerCall, plannerTurn } = lifecycleStore.get();
      expect(activeVerb('planning', null, plannerCall ?? null, plannerTurn)).toBe(verb);
      expect(plannerTurn ?? null).toBe(
        next === null ? 'repair' : 'turn' in next ? next.turn : null,
      );
    } finally {
      resetWorkflow();
    }
  });

  it('says only that it is planning until the engine names the call', () => {
    expect(activeVerb('planning', null, null)).toBe('Planning…');
    expect(activeVerb('planning', null, 'research')).toBe('Planning…');
  });

  it('never claims briefs are being compiled while the plan is still being written', () => {
    for (const call of ['plan', null] as const) {
      expect(activeVerb('planning', null, call)).not.toContain('briefs');
    }
  });

  it('names the call a gate runs to rewrite its document with the verb it has outside the gate', () => {
    expect(activeVerb('reviewing-spec', null, 'spec')).toBe(activeVerb('specifying', null, 'spec'));
    expect(activeVerb('reviewing-plan', null, 'plan')).toBe('Planning…');
    expect(activeVerb('reviewing-plan', null, null)).toBe('Reviewing plan…');
    expect(activeVerb('reviewing-briefs', null, 'tasks')).toBe('Compiling briefs…');
    expect(activeVerb('reviewing-briefs', null, null)).toBe('Reviewing briefs…');
  });

  it('leaves every other phase to its own verb, whatever call is named', () => {
    for (const phase of PHASES) {
      if (
        phase === 'planning' ||
        phase === 'reviewing-spec' ||
        phase === 'reviewing-plan' ||
        phase === 'reviewing-briefs'
      )
        continue;
      expect(activeVerb(phase, null, 'tasks')).toBe(activeVerb(phase, null, null));
    }
    expect(activeVerb('final-review', 'Sonnet 4.5', null)).toBe(
      'Review · Sonnet 4.5 · reviewing changes',
    );
    expect(activeVerb('final-review', null, null)).toBe('Review · reviewing changes');
  });
});

describe('suiteStageText', () => {
  it('keeps task reviewer checks and their base re-runs in Review', () => {
    resetWorkflow();
    addEvent({
      type: 'review_started',
      ts: 1_000,
      phase: 'implementing',
      scope: 'task',
      tool: 'codex',
    });
    const review = operationsStore.get().active;
    expect(
      suiteStatusText({
        phase: 'implementing',
        suite: { id: 'V1', moment: 'pre-review', command: 'npm test' },
        operation: review,
      }),
    ).toBe('Review · Reviewer check V1 · npm test');
    expect(
      suiteStatusText({
        phase: 'implementing',
        suite: { id: 'V1', moment: 'base', command: 'npm test' },
        operation: review,
      }),
    ).toBe('Review · Base re-run V1 · npm test');
    expect(
      suiteStatusText({
        phase: 'implementing',
        suite: { id: 'V1', moment: 'brief', command: 'npm test' },
      }),
    ).toBe('Fix check V1 · npm test');
    resetWorkflow();
  });
  it('names the moment of the full suite and the command it runs', () => {
    expect(suiteStageText({ moment: 'base', command: 'npm test -- src/legacy.test.ts' })).toBe(
      'Base re-run · npm test -- src/legacy.test.ts',
    );
    expect(suiteStageText({ moment: 'pre-review', command: 'npm run lint' })).toBe(
      'Pre-review suite · npm run lint',
    );
    expect(suiteStageText({ moment: 'pre-review', command: 'npm test' })).toBe(
      'Pre-review suite · npm test',
    );
  });

  it('names a reviewer check and its re-run at the run base by the check id', () => {
    expect(suiteStageText({ id: 'V2', moment: 'pre-review', command: 'npm test' })).toBe(
      'Reviewer check V2 · npm test',
    );
    expect(suiteStageText({ id: 'V2', moment: 'base', command: 'npm test' })).toBe(
      'Base re-run V2 · npm test',
    );
  });

  it('names a reviewer check a fix brief runs again as a fix check', () => {
    expect(suiteStageText({ id: 'V2', moment: 'brief', command: 'npm test' })).toBe(
      'Fix check V2 · npm test',
    );
  });
});

describe('review waiting spans', () => {
  it('is the status text while reviewing changes in final review', () => {
    expect(
      reviewActivitySpans(reviewActivityParts(null, null, false))
        .map((part) => part.text)
        .join(''),
    ).toBe('Review · reviewing changes');
  });

  it('names the recheck of the merged result, not a review, when REVIEW is None', () => {
    expect(reviewActivityParts(null, 'None', true)).toEqual({
      prefix: [],
      identity: null,
      suffix: [{ text: 'Checking the merged result', tone: 'textDim' }],
    });
  });
});

function suiteStatusText(input: {
  phase: Parameters<typeof suiteStatusParts>[0];
  suite: Parameters<typeof suiteStatusParts>[1];
  operation?: Parameters<typeof suiteStatusParts>[2];
}): string {
  return suiteStatusParts(input.phase, input.suite, input.operation)
    .map((part) => part.text)
    .join('');
}

it('names the consult while the planner answers for Build', () => {
  expect(activeVerb('escalating', null, null)).toMatch(/consult/i);
});

describe('the BUILD activity of a brief after a consult or a stop', () => {
  const T001 = taskId('T001');
  const consultDue: EngineEvent[] = [
    { type: 'workflow_started', ts: 1_000, phase: 'planning', feature: 'Test' },
    makeTaskStart({ ts: 2_000, taskId: T001 }),
    makeRunnerCallStarted({ ts: 2_100, callId: 'build-1', taskId: T001 }),
    makeRunnerCallCompleted({ ts: 3_000, callId: 'build-1', startedAt: 2_100, endedAt: 3_000 }),
    { type: 'task_escalating', ts: 3_100, phase: 'escalating', taskId: T001 },
    { type: 'consult_started', ts: 3_150, phase: 'escalating', taskId: T001 },
  ];
  const consultCall = makeRunnerCallStarted({
    ts: 3_200,
    phase: 'escalating',
    callId: 'consult-1',
    role: 'planner',
    taskId: T001,
  });
  const consultDone = makeRunnerCallCompleted({
    ts: 4_000,
    phase: 'escalating',
    callId: 'consult-1',
    role: 'planner',
    startedAt: 3_200,
    endedAt: 4_000,
  });
  const answer: EngineEvent = {
    type: 'consult_answered',
    ts: 4_050,
    phase: 'escalating',
    taskId: T001,
    action: 'guidance',
    reason: 'failed',
    diagnosis: 'Correct the return value.',
    newTaskIds: null,
  };
  const retry = makeRunnerCallStarted({
    ts: 4_100,
    phase: 'escalating',
    callId: 'build-2',
    taskId: T001,
  });
  const guidedBuild = [consultCall, consultDone, answer, retry];
  const cut: EngineEvent = {
    type: 'turn_interrupted',
    ts: 5_000,
    phase: 'escalating',
    source: 'user',
    at: 'mid-step',
    step: { kind: 'brief', taskId: T001, attempt: 1 },
  };
  const resumed: EngineEvent = { type: 'workflow_resumed', ts: 6_000, phase: 'escalating' };
  const retakenBuildStart = makeRunnerCallStarted({
    ts: 6_100,
    phase: 'escalating',
    callId: 'build-3',
    taskId: T001,
  });
  const retakenBuild: EngineEvent[] = [
    retakenBuildStart,
    makeRunnerCallCompleted({
      ts: 6_900,
      phase: 'escalating',
      callId: 'build-3',
      startedAt: 6_100,
      endedAt: 6_900,
    }),
  ];
  const checksCut: EngineEvent[] = [
    ...consultDue.slice(0, 4),
    {
      type: 'task_validating',
      ts: 3_100,
      phase: 'validating-task',
      taskId: T001,
      check: { id: 'K1', command: 'npm test' },
    },
    { ...cut, phase: 'validating-task', step: { kind: 'brief', taskId: T001, attempt: 0 } },
    { ...resumed, phase: 'validating-task' },
  ];
  const buildCut: EngineEvent[] = [
    ...consultDue.slice(0, 3),
    { ...cut, phase: 'implementing', step: { kind: 'brief', taskId: T001, attempt: 0 } },
    { ...resumed, phase: 'implementing' },
  ];
  const resumedCall = makeRunnerCallStarted({
    ts: 6_100,
    phase: 'implementing',
    callId: 'build-resumed',
    taskId: T001,
  });
  const WAIT = 'Waiting for the consult answer';

  function surfaces(): { block: string; byline: string | null } {
    const lifecycle = lifecycleStore.get();
    const runView = runViewStore.get();
    const operations = operationsStore.get();
    const now = 7_000;
    const live = deriveLiveStatus({
      ...runView,
      status: lifecycle.status,
      cancelled: lifecycle.cancelled,
      startedAt: lifecycle.startedAt,
      phaseFirstSeen: runView.phaseFirstSeen,
      waitedMs: lifecycle.waitedMs ?? {},
      resumedAt: lifecycle.resumedAt ?? null,
      reviewerLabel: null,
      reviewNone: runView.reviewNone,
      plannerCall: lifecycle.plannerCall ?? null,
      plannerCallStartedTs: lifecycle.plannerCallStartedTs ?? null,
      suiteStage: selectRunningSuite(operations),
      activeOperation: operations.active,
      briefClock: lifecycle.briefClock ?? null,
      now,
    });
    return {
      block: deriveBuildProgress({ lifecycle, operations, runView, now }).activity,
      byline: live === null ? null : live.parts.map((part) => part.text).join(''),
    };
  }

  it('follows the consult answer through the retry, its check and a second consult', () => {
    resetWorkflow();
    for (const event of consultDue) addEvent(event);
    const check = (block: string, byline: string | null = block) => {
      const shown = surfaces();
      expect.soft(shown.block).toContain(block);
      expect.soft(shown.byline).toBe(byline);
    };
    check(WAIT);
    addEvent(consultCall);
    check('answering the consult on T001', 'Answering the consult…');
    addEvent(consultDone);
    check(WAIT);
    addEvent(answer);
    check('Between calls');
    addEvent(retry);
    check('working on T001', 'Implementing…');
    addEvent(
      makeRunnerCallCompleted({
        ts: 4_200,
        phase: 'escalating',
        callId: 'build-2',
        startedAt: 4_100,
        endedAt: 4_200,
      }),
    );
    check('Between calls');
    addEvent({
      type: 'task_validating',
      ts: 4_300,
      phase: 'escalating',
      taskId: T001,
      check: { id: 'H1', command: 'npm test' },
    });
    check('T001 check H1 · npm test');
    addEvent({
      type: 'checks_run',
      ts: 4_400,
      phase: 'escalating',
      taskId: T001,
      results: [{ id: 'H1', status: 'fail' }],
    });
    check('Between calls');
    addEvent({ type: 'consult_started', ts: 4_500, phase: 'escalating', taskId: T001 });
    check(WAIT);
    addEvent(cut);
    check('Between calls', null);
    addEvent(resumed);
    check('Between calls');
    addEvent(retakenBuildStart);
    check('working on T001', 'Implementing…');
    resetWorkflow();
  });

  it.each<[string, readonly EngineEvent[], string, string | null]>([
    ['waits on its consult', consultDue, WAIT, WAIT],
    [
      'has the consult seat answering',
      [...consultDue, consultCall],
      'answering the consult on T001',
      'Answering the consult…',
    ],
    [
      'has BUILD on the attempt the consult guided',
      [...consultDue, ...guidedBuild],
      'working on T001',
      'Implementing…',
    ],
    ['was cut by a stop mid-attempt', [...consultDue, ...guidedBuild, cut], 'Between calls', null],
    [
      'continues after the stop that cut it',
      [...consultDue, ...guidedBuild, cut, resumed],
      'Between calls',
      'Between calls',
    ],
    [
      'continues after a stop that cut its consult call',
      [...consultDue, consultCall, cut, resumed],
      'Between calls',
      'Between calls',
    ],
    ['continues after a stop that cut its checks', checksCut, 'Between calls', 'Between calls'],
    ['continues after a stop that cut a BUILD call', buildCut, 'Between calls', 'Between calls'],
    [
      'started the resumed BUILD call after a stop that cut a guided retry',
      [...consultDue, ...guidedBuild, cut, resumed, retakenBuildStart],
      'working on T001',
      'Implementing…',
    ],
    [
      'started the resumed BUILD call after a stop that cut its checks',
      [...checksCut, resumedCall],
      'working on T001',
      'Implementing…',
    ],
    [
      'ended the BUILD call that took it up again',
      [...consultDue, ...guidedBuild, cut, resumed, ...retakenBuild],
      'Between calls',
      'Between calls',
    ],
    ['continues at its consult wait', [...consultDue, resumed], WAIT, WAIT],
  ])('reads the brief that %s', (_name, events, block, byline) => {
    resetWorkflow();
    for (const event of events) addEvent(event);
    const shown = surfaces();
    expect(shown.block).toContain(block);
    expect(shown.byline).toBe(byline);
    resetWorkflow();
  });
});
