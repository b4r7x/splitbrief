import { describe, expect, it } from 'vitest';
import { PHASES } from '../../../core/schemas/enums.js';
import { deriveLiveStatus, stallRunnerHint } from './live-activity.js';
import { lifecycleStore } from '../../../stores/workflow/lifecycle/state.js';
import { runViewStore } from '../../../stores/workflow/run-view.js';
import { addEvent } from '../../../stores/workflow/actions/event.js';
import { resetWorkflow } from '../../../stores/workflow/actions/reset.js';
import { makePlannerHeartbeat, makePlannerStatus } from '#testing/helpers/events/planner.js';
import { makeRetry, makeTaskComplete, makeTaskStart } from '#testing/helpers/events/task.js';
import {
  makeRunnerCallStarted,
  makeRunnerCallCompleted,
} from '#testing/helpers/events/runner-call.js';
import { operationsStore, selectRunningSuite } from '../../../stores/workflow/operations/state.js';
import { taskId } from '../../../core/schemas/task.js';

const base = {
  briefCut: false,
  awaitsConsult: false,
  status: 'running' as const,
  cancelled: false,
  startedAt: 1000,
  phaseFirstSeen: {},
  waitedMs: {},
  resumedAt: null,
  reviewerLabel: null,
  reviewNone: false,
  plannerCall: null,
  plannerCallStartedTs: null,
  suiteStage: null,
  activeOperation: null,
  briefClock: null,
  now: 0,
};

const FIRST_BRIEF_START = 5_000;
const NEXT_BRIEF_START = 4_750_000;

function startBuild() {
  resetWorkflow();
  addEvent({ type: 'workflow_started', ts: 1_000, phase: 'planning', feature: 'Test' });
  addEvent(makeTaskStart({ ts: FIRST_BRIEF_START, total: 2 }));
}

function liveStatusAt(now: number) {
  const lifecycle = lifecycleStore.get();
  const view = runViewStore.get();
  const operations = operationsStore.get();
  return deriveLiveStatus({
    ...base,
    status: lifecycle.status,
    startedAt: lifecycle.startedAt,
    phase: view.phase,
    briefCut: view.briefCut,
    awaitsConsult: view.awaitsConsult,
    phaseFirstSeen: view.phaseFirstSeen,
    resumedAt: lifecycle.resumedAt ?? null,
    activeOperation: operations.active,
    suiteStage: selectRunningSuite(operations),
    briefClock: lifecycle.briefClock ?? null,
    now,
  });
}

it.each([
  ['shell', 'Custom Shell'],
  ['agent', 'Agent'],
] as const)('names a recorded %s reviewer in the configured seat words', (backendKind, label) => {
  resetWorkflow();
  addEvent(
    makeRunnerCallStarted({
      phase: 'final-review',
      role: 'review',
      backendKind,
      runnerName: backendKind,
      model: 'gpt-5',
    }),
  );
  expect(
    deriveLiveStatus({
      ...base,
      phase: 'final-review',
      activeOperation: operationsStore.get().active,
    })
      ?.parts.map((part) => part.text)
      .join(''),
  ).toBe(`Review · ${label} · GPT-5 · reviewing changes`);
  resetWorkflow();
});

it('names the active reviewer from its recorded identity after the configured seat changes', () => {
  resetWorkflow();
  addEvent(
    makeRunnerCallStarted({
      phase: 'final-review',
      role: 'review',
      runnerName: 'codex',
      model: 'gpt-5',
      axes: ['high'],
      ts: 60_000,
    }),
  );
  expect(
    deriveLiveStatus({
      ...base,
      phase: 'final-review',
      activeOperation: operationsStore.get().active,
      reviewerLabel: 'Claude Code CLI · Sonnet 5 · low',
    })
      ?.parts.map((part) => part.text)
      .join(''),
  ).toBe('Review · OpenAI Codex CLI · GPT-5 · high · reviewing changes');
  resetWorkflow();
});

it('uses the reported model in the active reviewer byline', () => {
  resetWorkflow();
  try {
    const started = makeRunnerCallStarted({
      phase: 'final-review',
      role: 'review',
      runnerName: 'claude',
      model: 'sonnet',
    });
    addEvent(started);
    addEvent({
      ...started,
      type: 'runner_call_session_id',
      ts: started.ts + 1,
      sequence: started.sequence + 1,
      nativeSessionId: 'review-session',
      resolvedModel: 'claude-sonnet-4-6',
    });
    const byline = deriveLiveStatus({
      ...base,
      phase: 'final-review',
      activeOperation: operationsStore.get().active,
    });
    expect(byline?.parts.map((part) => part.text).join('')).toBe(
      'Review · Claude Code CLI · Claude Sonnet 4.6 · reviewing changes',
    );
  } finally {
    resetWorkflow();
  }
});

it('leads the review byline with the render scenario and its own clock', () => {
  const status = deriveLiveStatus({
    ...base,
    phase: 'final-review',
    suiteStage: {
      id: 'R1',
      moment: 'plan',
      scenario: 'workflow-x',
      command: 'npm run tui-shots -- --scenario workflow-x --output /tmp/render',
      stageStartedTs: 90_000,
    },
  });
  expect(status).toEqual({
    parts: [
      { text: 'Review', tone: 'reviewer' },
      { text: ' · ', tone: 'textDim' },
      { text: 'Render workflow-x', tone: 'text' },
    ],
    stageStart: 90_000,
    waitedMs: 0,
  });
});

describe('deriveLiveStatus', () => {
  it.each([
    ['task', 'implementing'],
    ['final', 'final-review'],
  ] as const)(
    'keeps the recorded %s reviewer through the marker, calls, gaps and checks',
    (scope, phase) => {
      resetWorkflow();
      addEvent({ type: 'workflow_started', ts: 500, phase, feature: 'test' });
      addEvent({
        type: 'review_started',
        ts: 1_000,
        phase,
        scope,
        tool: 'codex',
        model: 'gpt-5',
        axes: ['high'],
        ...(scope === 'task' && { afterTaskId: 'T001' }),
      });
      addEvent({ type: 'review_step', ts: 1_000, phase, step: 'verdict' });
      const liveNow = () =>
        deriveLiveStatus({
          ...base,
          phase,
          reviewerLabel: 'Claude Code CLI · Sonnet 5 · low',
          activeOperation: operationsStore.get().active,
          suiteStage: operationsStore.get().suiteStage ?? null,
        });
      const reviewer = 'Review · OpenAI Codex CLI · GPT-5 · high';
      expect(liveNow()).toMatchObject({
        parts: [
          { text: 'Review', tone: 'reviewer' },
          { text: ' · ', tone: 'textDim' },
          { text: 'OpenAI Codex CLI · GPT-5 · high', tone: 'reviewer' },
          { text: ' · ', tone: 'textDim' },
          { text: 'reviewing changes', tone: 'textDim' },
        ],
        stageStart: 1_000,
      });
      addEvent({
        type: 'full_suite',
        ts: 1_300,
        phase,
        id: 'V1',
        moment: 'pre-review',
        command: 'npm test',
        status: 'running',
      });
      expect(liveNow()).toMatchObject({
        parts: [
          { text: 'Review', tone: 'reviewer' },
          { text: ' · ', tone: 'textDim' },
          { text: 'Reviewer', tone: 'reviewer' },
          { text: ' check V1', tone: 'textDim' },
          { text: ' · ', tone: 'textDim' },
          { text: 'npm test', tone: 'textDim' },
        ],
        stageStart: 1_300,
      });
      addEvent({
        type: 'full_suite',
        ts: 1_400,
        phase,
        id: 'V1',
        moment: 'pre-review',
        command: 'npm test',
        status: 'done',
        passed: true,
      });
      expect(
        liveNow()
          ?.parts.map((part) => part.text)
          .join(''),
      ).toBe(`${reviewer} · reviewing changes`);
      addEvent(
        makeRunnerCallStarted({
          ts: 1_500,
          phase,
          role: 'review',
          callId: 'review-verdict',
          runnerName: 'codex',
          model: 'gpt-5',
          axes: ['high'],
        }),
      );
      expect(
        liveNow()
          ?.parts.map((part) => part.text)
          .join(''),
      ).toBe(`${reviewer} · reviewing changes`);
      addEvent(
        makeRunnerCallCompleted({
          ts: 1_600,
          phase,
          role: 'review',
          callId: 'review-verdict',
          startedAt: 1_500,
          endedAt: 1_600,
          durationMs: 100,
        }),
      );
      addEvent({
        type: 'review_completed',
        ts: 1_700,
        phase,
        scope,
        tool: 'codex',
        verdict: 'pass',
        duration: 700,
      });
      expect(
        liveNow()
          ?.parts.map((part) => part.text)
          .join(''),
      ).toBe(scope === 'task' ? 'Implementing…' : 'Review · reviewing changes');
      resetWorkflow();
    },
  );
  it('is null when idle, complete, cancelled, or at a review gate', () => {
    expect(deriveLiveStatus({ ...base, phase: 'idle' })).toBeNull();
    expect(deriveLiveStatus({ ...base, phase: 'complete' })).toBeNull();
    expect(deriveLiveStatus({ ...base, phase: 'researching', cancelled: true })).toBeNull();
    expect(deriveLiveStatus({ ...base, phase: 'reviewing-spec' })).toBeNull();
    expect(deriveLiveStatus({ ...base, phase: 'reviewing-plan' })).toBeNull();
    expect(deriveLiveStatus({ ...base, phase: 'reviewing-briefs' })).toBeNull();
  });

  it('derives no live status when the lifecycle is interrupted', () => {
    expect(deriveLiveStatus({ ...base, phase: 'researching', status: 'interrupted' })).toBeNull();
  });

  it.each(['idle', 'complete'] as const)('shows no live BUILD clock when %s', (status) => {
    expect(
      deriveLiveStatus({
        ...base,
        phase: 'implementing',
        status,
        briefClock: {
          taskId: 'T001',
          stretch: { start: FIRST_BRIEF_START, latest: FIRST_BRIEF_START },
          workedMs: 0,
          cut: false,
        },
        now: 12_000,
      }),
    ).toBeNull();
  });

  it('deriveLiveStatus emits no spinner for paused', () => {
    expect(deriveLiveStatus({ ...base, phase: 'implementing', status: 'paused' })).toBeNull();
  });

  it.each([
    ['specifying', 'planner'],
    ['planning', 'planner'],
    ['validating-task', 'implementer'],
    ['escalating', 'textDim'],
    ['final-review', 'reviewer'],
  ] as const)('derives %s with the live %s byline tone', (phase, tone) => {
    expect(deriveLiveStatus({ ...base, phase })).toEqual({
      parts:
        phase === 'final-review'
          ? [
              { text: 'Review', tone: 'reviewer' },
              { text: ' · ', tone: 'textDim' },
              { text: 'reviewing changes', tone: 'textDim' },
            ]
          : [
              {
                text:
                  phase === 'specifying'
                    ? 'Specifying…'
                    : phase === 'planning'
                      ? 'Planning…'
                      : phase === 'validating-task'
                        ? 'Validating…'
                        : 'Between calls',
                tone,
              },
            ],
      stageStart:
        phase === 'validating-task' || phase === 'escalating' || phase === 'final-review'
          ? 0
          : 1000,
      waitedMs: 0,
    });
  });

  it('carries the verb, the stage start, and the role tone for a live planner stage', () => {
    const status = deriveLiveStatus({ ...base, phase: 'researching' });
    expect(status).toEqual({
      parts: [{ text: 'Researching…', tone: 'planner' }],
      stageStart: 1000,
      waitedMs: 0,
    });
  });

  it('says one verb for the planning session and names an old chain briefs call', () => {
    expect(
      deriveLiveStatus({ ...base, phase: 'planning', plannerCall: 'plan' })
        ?.parts.map((part) => part.text)
        .join(''),
    ).toBe('Planning…');
    expect(
      deriveLiveStatus({ ...base, phase: 'planning', plannerCall: 'tasks' })
        ?.parts.map((part) => part.text)
        .join(''),
    ).toBe('Compiling briefs…');
    expect(
      deriveLiveStatus({ ...base, phase: 'planning' })
        ?.parts.map((part) => part.text)
        .join(''),
    ).toBe('Planning…');
  });

  it('adds up the waits of the active Plan stage only', () => {
    const status = deriveLiveStatus({
      ...base,
      phase: 'specifying',
      waitedMs: { researching: 4_000, specifying: 1_000, planning: 9_000, implementing: 500 },
    });
    expect(status?.waitedMs).toBe(14_000);
  });

  it('shows no BUILD duration between T001 and T002', () => {
    startBuild();
    addEvent(makeTaskComplete({ ts: 12_000 }));
    expect(liveStatusAt(4_743_000)).toEqual({
      parts: [{ text: 'Implementing…', tone: 'implementer' }],
      stageStart: 0,
      waitedMs: 0,
    });
    resetWorkflow();
  });

  it.each([
    ['T001', FIRST_BRIEF_START],
    ['T002', NEXT_BRIEF_START],
  ] as const)('uses %s start time while the brief runs', (id, ts) => {
    startBuild();
    if (id === 'T002') {
      addEvent(makeTaskComplete({ ts: 12_000 }));
      addEvent(makeTaskStart({ taskId: taskId(id), index: 1, total: 2, ts }));
    }
    expect(liveStatusAt(ts + 7_000)).toMatchObject({ stageStart: ts, waitedMs: 0 });
    resetWorkflow();
  });

  it('counts the time before a retry and excludes the time parked in the same brief', () => {
    startBuild();
    addEvent(makeRetry({ ts: 8_000 }));
    expect.soft(liveStatusAt(10_000)).toMatchObject({
      stageStart: FIRST_BRIEF_START,
      waitedMs: 0,
    });
    addEvent({
      type: 'turn_interrupted',
      ts: 11_000,
      phase: 'implementing',
      at: 'mid-step',
      source: 'user',
      step: { kind: 'brief', taskId: taskId('T001'), attempt: 1 },
    });
    expect(liveStatusAt(20_000)).toBeNull();
    addEvent({ type: 'workflow_resumed', ts: 100_000, phase: 'implementing' });
    addEvent(makeTaskStart({ ts: 103_000, total: 2 }));
    expect(liveStatusAt(110_000)).toMatchObject({ stageStart: 97_000, waitedMs: 0 });
    resetWorkflow();
  });

  it.each([
    ['pre-review', 'Pre-review suite · npm test'],
    ['base', 'Base re-run · npm test'],
  ] as const)('names the %s suite stage and its command on its own clock', (moment, verb) => {
    const status = deriveLiveStatus({
      ...base,
      phase: 'implementing',
      phaseFirstSeen: { implementing: 5_000 },
      waitedMs: { implementing: 2_000 },
      briefClock: {
        taskId: 'T001',
        stretch: { start: 5_000, latest: 5_000 },
        workedMs: 0,
        cut: false,
      },
      now: 93_000,
      suiteStage: { stage: 'test', command: 'npm test', moment, stageStartedTs: 90_000 },
    });
    expect(status).toEqual({
      parts: [
        {
          text: moment === 'base' ? 'Base re-run' : 'Pre-review suite',
          tone: moment === 'base' ? 'text' : 'textDim',
        },
        { text: ' · ', tone: 'textDim' },
        { text: 'npm test', tone: 'textDim' },
      ],
      stageStart: 90_000,
      waitedMs: 0,
    });
    expect(status?.parts.map((part) => part.text).join('')).toBe(verb);
  });

  it.each([
    ['pre-review', 'Review · Reviewer check V1 · npm test'],
    ['base', 'Review · Base re-run V1 · npm test'],
    ['brief', 'Review · Fix check V1 · npm test'],
    ['verify', 'Review · Verify V1 · npm test'],
  ] as const)('names the %s reviewer check by its id on its own clock', (moment, verb) => {
    const status = deriveLiveStatus({
      ...base,
      phase: 'final-review',
      phaseFirstSeen: { 'final-review': 5_000 },
      suiteStage: { id: 'V1', command: 'npm test', moment, stageStartedTs: 90_000 },
    });
    expect(status).toEqual({
      parts: [
        { text: 'Review', tone: 'reviewer' },
        { text: ' · ', tone: 'textDim' },
        ...(moment === 'pre-review'
          ? [
              { text: 'Reviewer', tone: 'reviewer' },
              { text: ' check V1', tone: 'textDim' },
            ]
          : [
              {
                text: { base: 'Base re-run V1', brief: 'Fix check V1', verify: 'Verify V1' }[
                  moment
                ],
                tone: 'text',
              },
            ]),
        { text: ' · ', tone: 'textDim' },
        { text: 'npm test', tone: 'textDim' },
      ],
      stageStart: 90_000,
      waitedMs: 0,
    });
    expect(status?.parts.map((part) => part.text).join('')).toBe(verb);
  });

  it('has no review clock between a fix brief and the next reviewer operation', () => {
    const gap = deriveLiveStatus({
      ...base,
      phase: 'final-review',
      phaseFirstSeen: { implementing: 5_000, 'final-review': 120_000 },
      resumedAt: 90_000,
      now: 914_000,
    });
    expect(gap).toMatchObject({ stageStart: 0, waitedMs: 0 });
  });

  it('keeps the review gap untimed when a planner status marks the phase', () => {
    resetWorkflow();
    try {
      addEvent({ type: 'workflow_started', ts: 1_000, phase: 'final-review', feature: 'test' });
      addEvent(makePlannerStatus({ ts: 2_000, phase: 'final-review' }));
      expect(liveStatusAt(5_000)).toMatchObject({ stageStart: 0, waitedMs: 0 });
    } finally {
      resetWorkflow();
    }
  });

  it('counts the stage from the later of its opening and the run resuming', () => {
    const resumedMidStage = deriveLiveStatus({
      ...base,
      phase: 'planning',
      phaseFirstSeen: { planning: 5_000 },
      resumedAt: 90_000,
    });
    expect(resumedMidStage?.stageStart).toBe(90_000);

    const firstStage = deriveLiveStatus({ ...base, phase: 'researching', resumedAt: 90_000 });
    expect(firstStage?.stageStart).toBe(90_000);
  });

  it('opens the Plan clock with the run and counts the waits of every pre-build phase', () => {
    const waits = { researching: 1_000, specifying: 2_000, planning: 4_000, implementing: 8_000 };
    const oldChain = deriveLiveStatus({ ...base, phase: 'researching', waitedMs: waits });
    expect(oldChain).toEqual({
      parts: [{ text: 'Researching…', tone: 'planner' }],
      stageStart: 1000,
      waitedMs: 7_000,
    });

    const planning = deriveLiveStatus({
      ...base,
      phase: 'planning',
      phaseFirstSeen: { researching: 2_000, planning: 50_000 },
      waitedMs: waits,
    });
    expect(planning?.stageStart).toBe(1000);
    expect(planning?.waitedMs).toBe(7_000);
  });

  it('counts the planner call the engine names, and the stage once it names none', () => {
    const planStage = {
      ...base,
      phase: 'planning' as const,
      phaseFirstSeen: { planning: 5_000 },
    };

    expect(
      deriveLiveStatus({ ...planStage, plannerCall: 'tasks', plannerCallStartedTs: 60_000 })
        ?.stageStart,
    ).toBe(60_000);
    expect(deriveLiveStatus({ ...planStage, plannerCallStartedTs: 60_000 })?.stageStart).toBe(
      base.startedAt,
    );
    expect(
      deriveLiveStatus({
        ...planStage,
        plannerCall: 'tasks',
        plannerCallStartedTs: 60_000,
        resumedAt: 90_000,
      })?.stageStart,
    ).toBe(90_000);
  });

  it('uses the named planner call clock during BUILD', () => {
    expect(
      deriveLiveStatus({
        ...base,
        phase: 'implementing',
        phaseFirstSeen: { implementing: 5_000 },
        plannerCall: 'tasks',
        plannerCallStartedTs: 60_000,
        now: 62_000,
      }),
    ).toMatchObject({ stageStart: 60_000, waitedMs: 0 });
  });

  it('stays live while the planner rewrites a gate document from a change request', () => {
    const liveNow = () => {
      const lifecycle = lifecycleStore.get();
      const view = runViewStore.get();
      return deriveLiveStatus({
        ...base,
        phase: view.phase,
        status: lifecycle.status,
        startedAt: lifecycle.startedAt,
        phaseFirstSeen: view.phaseFirstSeen,
        plannerCall: lifecycle.plannerCall ?? null,
        plannerCallStartedTs: lifecycle.plannerCallStartedTs ?? null,
      });
    };
    const regenerate = (
      gate: 'reviewing-spec' | 'reviewing-plan' | 'reviewing-briefs',
      call: 'spec' | 'plan' | 'tasks',
    ) => {
      const statusPhase = call === 'spec' ? 'specifying' : 'planning';
      resetWorkflow();
      addEvent({ type: 'workflow_started', ts: 1_000, phase: 'researching', feature: 'test' });
      addEvent(makePlannerStatus({ phase: statusPhase, ts: 2_000, call }));
      addEvent(makePlannerStatus({ phase: gate, ts: 3_000 }));
      addEvent(makePlannerStatus({ phase: statusPhase, ts: 50_000, call }));
      addEvent(makePlannerHeartbeat({ phase: statusPhase, ts: 50_000 }));
      addEvent(makeRunnerCallStarted({ phase: gate, ts: 50_010 }));
    };

    regenerate('reviewing-plan', 'plan');
    expect(runViewStore.get().phase).toBe('reviewing-plan');
    expect(liveNow()).toEqual({
      parts: [{ text: 'Planning…', tone: 'planner' }],
      waitedMs: 0,
      stageStart: 50_000,
    });
    addEvent(makePlannerStatus({ phase: 'planning', ts: 60_000, status: 'done', call: 'plan' }));
    addEvent(makePlannerStatus({ phase: 'reviewing-plan', ts: 60_001 }));
    expect(liveNow()).toBeNull();

    regenerate('reviewing-spec', 'spec');
    expect(liveNow()).toEqual({
      parts: [{ text: 'Specifying…', tone: 'planner' }],
      stageStart: 50_000,
      waitedMs: 0,
    });

    regenerate('reviewing-briefs', 'tasks');
    expect(runViewStore.get().phase).toBe('reviewing-briefs');
    expect(liveNow()).toEqual({
      parts: [{ text: 'Compiling briefs…', tone: 'planner' }],
      stageStart: 50_000,
      waitedMs: 0,
    });
  });

  it('names the reviewer seat during final review only while a call runs, and names the step otherwise', () => {
    const running = {
      callId: 'call-1',
      role: 'review' as const,
      phase: 'final-review' as const,
      label: 'review',
      startedAt: 60_000,
      status: 'running' as const,
      endedAt: null,
      durationMs: null,
      partial: false as const,
      reason: null,
      usage: null,
      warnings: [],
    };
    const configured = deriveLiveStatus({
      ...base,
      phase: 'final-review',
      reviewerLabel: 'Sonnet 4.5',
      activeOperation: running,
    });
    expect(configured?.parts.map((part) => part.text).join('')).toContain('Sonnet 4.5');
    expect(configured?.stageStart).toBe(60_000);

    const betweenCalls = deriveLiveStatus({
      ...base,
      phase: 'final-review',
      reviewerLabel: 'Sonnet 4.5',
      activeOperation: null,
    });
    expect(betweenCalls?.parts.map((part) => part.text).join('')).toBe(
      'Review · reviewing changes',
    );

    const unconfigured = deriveLiveStatus({
      ...base,
      phase: 'final-review',
      activeOperation: running,
    });
    expect(unconfigured?.parts.map((part) => part.text).join('')).toBe(
      'Review · reviewing changes',
    );
  });

  it('names the recheck of the merged result, not a review, while a REVIEW None run checks it', () => {
    const recheck = deriveLiveStatus({
      ...base,
      phase: 'final-review',
      reviewerLabel: 'None',
      reviewNone: true,
    });
    expect(recheck?.parts.map((part) => part.text).join('')).toBe('Checking the merged result');
  });

  it('live verbs are Title Case', () => {
    const verbs = PHASES.flatMap(
      (phase) =>
        deriveLiveStatus({ ...base, phase })
          ?.parts.map((part) => part.text)
          .join('') ?? [],
    );
    expect(verbs.length).toBeGreaterThan(0);
    for (const verb of verbs) {
      expect(verb).toMatch(/^[A-Z]/);
    }
  });

  it.each(['planner', 'implementer'] as const)(
    'reads the %s role in the final review as no reviewer call',
    (role) => {
      const activeOperation = {
        callId: 'stage-marker',
        role,
        phase: 'final-review' as const,
        label: `${role} final-review`,
        startedAt: 1000,
        status: 'running' as const,
        endedAt: null,
        durationMs: null,
        partial: false as const,
        reason: null,
        usage: null,
        warnings: [],
      };
      expect(
        deriveLiveStatus({
          ...base,
          phase: 'final-review',
          reviewerLabel: 'GPT-6 Astra',
          activeOperation,
        })
          ?.parts.map((part) => part.text)
          .join(''),
      ).toBe('Review · reviewing changes');
    },
  );

  it.each(['summary', 'compaction', 'escalation'] as const)(
    'names the %s step without inheriting the reviewer identity',
    (role) => {
      const activeOperation = {
        callId: 'side-call',
        role,
        phase: 'final-review' as const,
        label: `${role} final-review (codex gpt-6-astra)`,
        startedAt: 1000,
        status: 'running' as const,
        endedAt: null,
        durationMs: null,
        partial: false as const,
        reason: null,
        usage: null,
        warnings: [],
      };
      const status = deriveLiveStatus({
        ...base,
        phase: 'final-review',
        reviewerLabel: 'GPT-6 Astra',
        activeOperation,
        phaseFirstSeen: { 'final-review': 500 },
      });
      expect(status?.stageStart).toBe(activeOperation.startedAt);
      const verb = status?.parts.map((part) => part.text).join('');
      expect(verb).toMatch(/^Review · /);
      expect(verb?.toLowerCase()).toContain(role);
      expect(verb).not.toContain('GPT-6 Astra');
      expect(verb).not.toContain('final-review');
    },
  );

  it('keeps a fix check in Build without a Review prefix', () => {
    expect(
      deriveLiveStatus({
        ...base,
        phase: 'implementing',
        suiteStage: { id: 'V1', command: 'npm test', moment: 'brief', stageStartedTs: 2000 },
      })
        ?.parts.map((part) => part.text)
        .join(''),
    ).toBe('Fix check V1 · npm test');
  });
});

describe('stallRunnerHint', () => {
  it('explains the silence for a runner that only reports finished tools', () => {
    expect(stallRunnerHint('opencode', 'cli')).toBe('tools report when done');
    expect(stallRunnerHint('opencode')).toBe('tools report when done');
    expect(stallRunnerHint('kilo-code', 'cli')).toBe('tools report when done');
  });

  it('never hands the CLI hint to an API call that reuses the name', () => {
    expect(stallRunnerHint('opencode', 'api')).toBeNull();
    expect(stallRunnerHint('opencode', 'shell')).toBeNull();
    expect(stallRunnerHint('opencode', 'agent')).toBeNull();
  });

  it('stays silent for runners that stream tool use live, and when the runner is unknown', () => {
    expect(stallRunnerHint('claude-code', 'cli')).toBeNull();
    expect(stallRunnerHint('codex', 'cli')).toBeNull();
    expect(stallRunnerHint(null, 'cli')).toBeNull();
  });

  it('is short enough to sit inside the byline', () => {
    expect((stallRunnerHint('opencode', 'cli') ?? '').length).toBeLessThanOrEqual(24);
  });
});

it.each(['planning', 'implementing', 'final-review'] as const)(
  'keeps running check labels and metadata in their own tones during %s',
  (phase) => {
    expect(
      deriveLiveStatus({
        ...base,
        phase,
        suiteStage: { id: 'V1', command: 'npm test', moment: 'plan', stageStartedTs: 2000 },
      }),
    ).toEqual({
      parts: [
        ...(phase === 'final-review'
          ? [
              { text: 'Review', tone: 'reviewer' },
              { text: ' · ', tone: 'textDim' },
            ]
          : []),
        { text: 'Plan check V1', tone: 'text' },
        { text: ' · ', tone: 'textDim' },
        { text: 'npm test', tone: 'textDim' },
      ],
      stageStart: 2000,
      waitedMs: 0,
    });
  },
);

it('carries only the structured Review and Reviewer words in the reviewer tone', () => {
  expect(
    deriveLiveStatus({
      ...base,
      phase: 'final-review',
      suiteStage: { id: 'V1', command: 'npm test', moment: 'pre-review', stageStartedTs: 2000 },
    })?.parts,
  ).toEqual([
    { text: 'Review', tone: 'reviewer' },
    { text: ' · ', tone: 'textDim' },
    { text: 'Reviewer', tone: 'reviewer' },
    { text: ' check V1', tone: 'textDim' },
    { text: ' · ', tone: 'textDim' },
    { text: 'npm test', tone: 'textDim' },
  ]);
});

it('keeps separators inside a working reviewer identity in the seat tone', () => {
  resetWorkflow();
  addEvent(makeRunnerCallStarted({ phase: 'final-review', role: 'review', ts: 60_000 }));
  expect(
    deriveLiveStatus({
      ...base,
      phase: 'final-review',
      reviewerLabel: 'Codex CLI · GPT-6 Astra',
      activeOperation: operationsStore.get().active,
    })?.parts,
  ).toEqual([
    { text: 'Review', tone: 'reviewer' },
    { text: ' · ', tone: 'textDim' },
    { text: 'Codex CLI · GPT-6 Astra', tone: 'reviewer' },
    { text: ' · ', tone: 'textDim' },
    { text: 'reviewing changes', tone: 'textDim' },
  ]);
  resetWorkflow();
});

it('uses the clock of a planner consult running in Build between briefs', () => {
  resetWorkflow();
  addEvent(makeRunnerCallStarted({ phase: 'implementing', role: 'planner', ts: 60_000 }));
  expect(
    deriveLiveStatus({
      ...base,
      phase: 'implementing',
      activeOperation: operationsStore.get().active,
    }),
  ).toEqual({
    parts: [{ text: expect.stringMatching(/consult/i), tone: 'planner' }],
    stageStart: 60_000,
    waitedMs: 0,
  });
  resetWorkflow();
});

it.each(['planner', 'escalation'] as const)(
  'uses a running %s consult clock and planner tone inside an active brief',
  (role) => {
    startBuild();
    addEvent(
      makeRunnerCallStarted({ phase: 'escalating', role, taskId: taskId('T001'), ts: 60_000 }),
    );
    expect(liveStatusAt(60_000)).toEqual({
      parts: [{ text: 'Answering the consult…', tone: 'planner' }],
      stageStart: 60_000,
      waitedMs: 0,
    });
    resetWorkflow();
  },
);

it('restores the brief working clock after the consult ends', () => {
  startBuild();
  const call = makeRunnerCallStarted({
    phase: 'escalating',
    role: 'planner',
    taskId: taskId('T001'),
    ts: 60_000,
  });
  addEvent(call);
  addEvent(
    makeRunnerCallCompleted({
      phase: call.phase,
      role: call.role,
      taskId: call.taskId,
      callId: call.callId,
      ts: 64_000,
      startedAt: call.ts,
      endedAt: 64_000,
      durationMs: 4_000,
    }),
  );
  addEvent(makeRetry({ ts: 64_000 }));
  expect(liveStatusAt(65_000)).toEqual({
    parts: [{ text: 'Implementing…', tone: 'implementer' }],
    stageStart: FIRST_BRIEF_START,
    waitedMs: 0,
  });
  resetWorkflow();
});

it('keeps the check clock ahead of the consult clock', () => {
  startBuild();
  addEvent(makeRunnerCallStarted({ phase: 'escalating', role: 'planner', ts: 60_000 }));
  expect(
    deriveLiveStatus({
      ...base,
      phase: 'escalating',
      activeOperation: operationsStore.get().active,
      briefClock: lifecycleStore.get().briefClock ?? null,
      suiteStage: { id: 'K1', command: 'npm test', moment: 'verify', stageStartedTs: 62_000 },
      now: 64_000,
    }),
  ).toMatchObject({
    parts: [{ text: 'Verify K1' }, { text: ' · ' }, { text: 'npm test' }],
    stageStart: 62_000,
    waitedMs: 0,
  });
  resetWorkflow();
});

it('keeps the task REVIEW clock ahead of the active brief clock', () => {
  startBuild();
  addEvent(makeRunnerCallStarted({ phase: 'implementing', role: 'review', ts: 60_000 }));
  const status = liveStatusAt(64_000);
  expect(status).toMatchObject({
    stageStart: 60_000,
    waitedMs: 0,
  });
  expect(status?.parts[0]).toEqual({ text: 'Review', tone: 'reviewer' });
  resetWorkflow();
});

it.each(['escalating', 'validating-task', 'implementing'] as const)(
  'shows Between calls before the resumed BUILD call starts after a cut in %s, then Implementing… once it starts',
  (phase) => {
    const beforeCall = deriveLiveStatus({
      ...base,
      phase,
      briefCut: true,
      activeOperation: null,
    });
    expect(beforeCall?.parts).toEqual([{ text: 'Between calls', tone: 'textDim' }]);

    resetWorkflow();
    try {
      addEvent(makeRunnerCallStarted({ phase, role: 'implementer', ts: 60_000 }));
      const started = deriveLiveStatus({
        ...base,
        phase,
        briefCut: false,
        activeOperation: operationsStore.get().active,
      });
      expect(started?.parts).toEqual([{ text: 'Implementing…', tone: 'implementer' }]);
    } finally {
      resetWorkflow();
    }
  },
);

it('keeps the Plan verb when briefCut is set outside the Build stage', () => {
  const status = deriveLiveStatus({
    ...base,
    phase: 'planning',
    briefCut: true,
    activeOperation: null,
  });
  expect(status?.parts).toEqual([{ text: 'Planning…', tone: 'planner' }]);
});
