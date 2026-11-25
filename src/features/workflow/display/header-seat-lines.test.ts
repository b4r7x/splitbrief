import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { buildConversationRows, rowText } from '#testing/helpers/event-rows.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import { makeSummary } from '#testing/helpers/factories/summary.js';
import { forceUnicodeGlyphs } from '#testing/helpers/glyphs.js';
import { CREW_SEAT_LABELS, type CrewSeatId } from '../../../core/crew/identity.js';
import { seatLineText } from '../../../core/crew/seat-line/collapse.js';
import { deriveCrewSeats } from '../../../core/crew/seats.js';
import { selectTaskListView } from '../../../core/run-view/briefs.js';
import {
  EMPTY_RUN_VIEW,
  reduceRunView,
  type RunView,
  type SeatResolvedModel,
} from '../../../core/run-view/reduce.js';
import { seatForRunningCall } from '../../../core/runners/seat-roles.js';
import type { Config } from '../../../core/schemas/config.js';
import type { EngineEventOf, EngineEvent } from '../../../engine/events/types.js';
import type { RunRecord } from '../../../core/sessions/run/record.js';
import { readCrewDisplayNames } from '../../../hooks/use-crew-display-names.js';
import { getTerminalCellWidth } from '../../../utils/display-text/width.js';
import { recordedCrew } from '../closed/view-model.js';
import { selectRailFormAndLine } from '../layout/chrome-rows.js';
import { deriveSidebarView } from '../layout/sidebar-view.js';
import { displayedSeatLines, headerSeats } from './header-seat-lines.js';
import { deriveRunningSeats, type RunningSeats } from './running-seats.js';
import { updateOperations } from '../../../stores/workflow/operations/reducer.js';
import {
  makeRunnerCallActivity,
  makeRunnerCallCompleted,
  makeRunnerCallStarted,
} from '#testing/helpers/events/runner-call.js';
import { makeTaskStart } from '#testing/helpers/events/task.js';
import { addEvent } from '../../../stores/workflow/actions/event.js';
import { loadEvents } from '../../../stores/workflow/actions/load.js';
import { resetWorkflow } from '../../../stores/workflow/actions/reset.js';
import { runViewStore } from '../../../stores/workflow/run-view.js';
import { operationsStore } from '../../../stores/workflow/operations/state.js';
import { lifecycleStore } from '../../../stores/workflow/lifecycle/state.js';
import { eventsStore } from '../../../stores/workflow/events/state.js';
import { MAX_EVENTS } from '../../../stores/workflow/events/merge.js';
import { groupEventsIntoSections } from '../../../core/sections/group.js';
import { configStore } from '../../../stores/project/config.js';
import { terminalSizeStore } from '../../../stores/ui/terminal-size.js';
import { InputFooter } from '../components/input-footer.js';
import { deriveBuildProgress } from './build-progress/derive.js';

const opus = { kind: 'cli', tool: 'claude-code', model: 'opus' } as const;
const auto = { ...opus, model: 'auto' };
const observed = 'claude-fable-5-1';

function modelEvent(model: string): SeatResolvedModel {
  return { runnerName: 'claude', backendKind: 'cli', model, resolvedModel: observed };
}

function crew(
  config: Config | null,
  resolvedModels: RunView['resolvedModels'] = {},
  { running = {}, record }: { running?: RunningSeats; record?: RunRecord } = {},
) {
  const displayNames = readCrewDisplayNames(config);
  const input = { config, running, displayNames, resolvedModels, halt: null, ranOn: null };
  const header = displayedSeatLines(record, headerSeats(input));
  const sidebar = deriveSidebarView({
    ...input,
    view: selectTaskListView({ tasks: [], totalTasks: 0 }),
    seats: config === null ? [] : deriveCrewSeats({ config, displayNames }),
    recordedCrew: record === undefined ? undefined : (recordedCrew(record) ?? undefined),
    width: 62,
    height: 45,
  });
  return {
    header,
    labels(seatId: CrewSeatId) {
      return {
        header: header.model.find(({ seat }) => seat === seatId)?.text,
        sidebar: sidebar.seatRows.find(({ seat }) => seat.id === seatId)?.rows,
      };
    },
  };
}

beforeEach(forceUnicodeGlyphs);

describe.each(['live append', 'replay'] as const)('seat labels through %s', (mode) => {
  const cases = [
    { state: 'configured seat', model: 'opus', word: 'Opus 5.5' },
    { state: 'named BUILD profile', model: 'sonnet', profile: 'worker', word: 'Sonnet 5.5' },
    { state: 'Auto', model: 'auto', word: 'auto' },
    { state: 'resolved report', model: 'sonnet', resolvedModel: observed, word: 'Fable 5.1' },
    { state: 'no report after overlap', model: 'sonnet', word: 'Sonnet 5.5' },
    {
      state: 'evicted activity',
      model: 'auto',
      resolvedModel: observed,
      evict: true,
      word: 'Fable 5.1',
    },
  ] as const;

  it.each(cases)('shows the same $state model wherever the seat is named', async (row) => {
    const overlaps = row.state === 'no report after overlap';
    const selected = { ...opus, model: row.model };
    const config = makeConfig({
      implementer: selected,
      reviewer: 'profile' in row ? opus : selected,
      ...('profile' in row && {
        implementerProfiles: { default: 'default', profiles: { default: opus, worker: selected } },
      }),
    });
    const now = 30;
    const viewport = { cols: 160, rows: 45 };
    const full = `Claude Code CLI · ${row.word}`;
    const headerWord = row.word === 'auto' ? 'Claude Code CLI' : row.word;
    const brief = makeTaskStart({
      ts: 2,
      backendKind: 'cli',
      tool: 'claude-code',
      model: row.model,
      axes: [],
      ...('profile' in row && { implementerProfile: row.profile }),
    });

    function read(events: EngineEvent[], seat: 'build' | 'review') {
      resetWorkflow();
      if (mode === 'replay') loadEvents(events);
      else for (const event of events) addEvent(event);
      const view = runViewStore.get();
      const operations = operationsStore.get();
      const lifecycle = lifecycleStore.get();
      const running = deriveRunningSeats({
        active: operations.active,
        config,
        tasks: view.briefs,
        lifecycle,
        phase: view.phase,
        halted: false,
        cutCallParked: false,
        passSeats: view.passSeats,
      });
      const { rows } = buildConversationRows({
        sections: groupEventsIntoSections(eventsStore.get().events),
        expandedDiffs: new Set(),
        expandedActivityBatches: new Set(),
        cols: viewport.cols,
        viewportHeight: viewport.rows,
        streaming: { taskId: null, lines: [], active: false },
      });
      const progress = deriveBuildProgress({ lifecycle, operations, runView: view, now });
      expect.soft(crew(config, view.resolvedModels, { running }).labels(seat)).toEqual({
        header: `${CREW_SEAT_LABELS[seat]} ${headerWord}`,
        sidebar: [full],
      });
      expect.soft(progress.activityIdentity?.identity.text).toBe(full);
      expect
        .soft(rows.filter(({ kind }) => kind === 'activity').map(rowText))
        .toEqual([
          ...(seat === 'build' && overlaps
            ? [expect.stringContaining('[Claude Code CLI · Claude Sonnet 4.6]')]
            : []),
          expect.stringContaining(`[${full}]`),
        ]);
      if (seat === 'build') {
        const metadata = rows
          .filter(({ kind }) => kind === 'task-header')
          .flatMap(({ segments }) => segments)
          .filter(({ tone }) => tone === 'implementer')
          .map(({ text }) => text);
        expect.soft(metadata.join('')).toBe(full);
      }
    }

    const report = (
      start: EngineEventOf<'runner_call_started'>,
      resolvedModel: string,
    ): EngineEventOf<'runner_call_session_id'> => ({
      ...start,
      type: 'runner_call_session_id',
      nativeSessionId: start.callId,
      resolvedModel,
      ts: start.ts + 1,
    });
    const activity = (start: EngineEventOf<'runner_call_started'>, ts: number) =>
      makeRunnerCallActivity({
        ...start,
        type: 'runner_call_activity',
        ts,
        kind: 'read',
        label: 'reading the brief',
        activityId: `read:${ts}`,
      });
    const evidence = (start: EngineEventOf<'runner_call_started'>): EngineEvent[] => [
      start,
      ...('resolvedModel' in row ? [report(start, row.resolvedModel)] : []),
      ...('evict' in row
        ? [
            activity(start, 6),
            ...Array<EngineEvent>(MAX_EVENTS).fill({
              type: 'debug',
              phase: start.phase,
              ts: 7,
              message: 'diagnostic',
            }),
          ]
        : []),
    ];
    const build = makeRunnerCallStarted({
      ts: overlaps ? 5 : 3,
      taskId: brief.taskId,
      runnerName: 'claude',
      model: row.model,
      axes: [],
    });
    const earlierBuild = { ...build, callId: 'earlier-build', ts: 3 };
    const review = makeRunnerCallStarted({
      ts: 3,
      callId: 'review',
      phase: 'final-review',
      role: 'review',
      runnerName: 'claude',
      model: row.model,
      axes: [],
    });
    const later = { ...review, callId: 'later-review', ts: 10 };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      read(
        [
          { type: 'workflow_started', phase: build.phase, ts: 1, feature: 'Label a seat' },
          brief,
          ...(overlaps ? [earlierBuild] : []),
          ...evidence(build),
          ...(overlaps
            ? [{ ...report(earlierBuild, 'claude-sonnet-4-6'), ts: 7 }, activity(earlierBuild, 8)]
            : []),
          activity(build, 20),
          ...(overlaps
            ? [
                makeRunnerCallCompleted({
                  ...earlierBuild,
                  type: 'runner_call_completed',
                  ts: 22,
                  startedAt: earlierBuild.ts,
                  endedAt: 22,
                  durationMs: 22 - earlierBuild.ts,
                }),
              ]
            : []),
        ],
        'build',
      );
      if ('profile' in row) {
        expect.soft(crew(config).labels('review').header).toBe('REVIEW Opus 5.5');
      }
      read(
        [
          { type: 'workflow_started', phase: review.phase, ts: 1, feature: 'Label a seat' },
          ...evidence(review),
          later,
          report(later, 'claude-sonnet-4-6'),
          makeRunnerCallCompleted({ ...later, type: 'runner_call_completed', ts: 12, endedAt: 12 }),
          activity(review, 20),
        ],
        'review',
      );
      configStore.__testReset({ config, projectDir: '/tmp/project' });
      terminalSizeStore.__testReset({ ...viewport, isSmall: false });
      const footer = renderFeature(createElement(InputFooter, {}), viewport);
      try {
        await flushEffects();
        expect(stripAnsiStyles(footer.lastFrame())).toContain(
          `Review · ${full} · reviewing changes`,
        );
      } finally {
        footer.unmount();
      }
    } finally {
      clock.mockRestore();
      resetWorkflow();
      configStore.__testReset();
      terminalSizeStore.__testReset();
    }
  });
});

describe('the effective seat before model matching', () => {
  const configured = { kind: 'cli', tool: 'claude-code' } as const;
  const alias = { ...configured, model: 'sonnet' };
  const runningBuild = makeRunnerCallStarted({ runnerName: 'claude', model: 'sonnet', axes: [] });
  const namedBuild = {
    default: 'default',
    profiles: { default: configured, worker: alias },
  };
  const runningPlan = { ...runningBuild, role: 'planner', phase: 'planning' } as const;
  const runningReview = { ...runningBuild, role: 'review', phase: 'final-review' } as const;

  function project(config: Config, events: EngineEvent[], reports: RunView['resolvedModels']) {
    const view = events.reduce(reduceRunView, EMPTY_RUN_VIEW);
    const operations = events
      .flatMap((event): EngineEvent[] => {
        if (event.type !== 'runner_call_started') return [event];
        const seat = seatForRunningCall(event);
        const report = seat === null ? undefined : reports[seat];
        return report === undefined
          ? [event]
          : [
              event,
              {
                ...event,
                ...report,
                type: 'runner_call_session_id',
                nativeSessionId: event.callId,
              },
            ];
      })
      .reduce(updateOperations, { active: null, last: null, byCallId: new Map() });
    const running = deriveRunningSeats({
      active: operations.active,
      tasks: view.briefs,
      config,
      lifecycle: { status: 'running' },
      phase: view.phase,
      halted: false,
      cutCallParked: false,
      passSeats: view.passSeats,
    });
    return crew(config, reports, { running });
  }

  it.each([
    {
      state: 'active named BUILD profile',
      seat: 'build',
      config: makeConfig({ implementerProfiles: namedBuild }),
      event: runningBuild,
    },
    {
      state: 'in-progress named BUILD route',
      seat: 'build',
      config: makeConfig({ implementerProfiles: namedBuild }),
      event: makeTaskStart({
        tool: 'claude-code',
        model: 'sonnet',
        axes: [],
        backendKind: 'cli',
        implementerProfile: 'worker',
      }),
    },
    {
      state: 'recorded BUILD pass',
      seat: 'build',
      config: makeConfig({ implementerProfiles: namedBuild }),
      event: {
        type: 'workflow_config',
        ts: 1,
        phase: 'implementing',
        plannerTool: 'claude-code',
        implementerTool: 'claude-code',
        implementerModel: 'sonnet',
        implementerAxes: [],
        implementerKind: 'cli',
      },
    },
    {
      state: 'default BUILD with a concrete host model',
      seat: 'build',
      config: makeConfig({ implementer: configured }),
      event: runningBuild,
    },
    {
      state: 'PLAN with an omitted model',
      seat: 'plan',
      config: makeConfig({ planner: configured }),
      event: runningPlan,
    },
    {
      state: 'explicit REVIEW with an omitted model',
      seat: 'review',
      config: makeConfig({ reviewer: configured }),
      event: runningReview,
    },
  ] satisfies ReadonlyArray<{
    state: string;
    seat: CrewSeatId;
    config: Config;
    event: EngineEvent;
  }>)('matches the report against the $state', ({ seat, config, event }) => {
    const label = CREW_SEAT_LABELS[seat];
    expect(project(config, [event], { [seat]: modelEvent('sonnet') }).labels(seat)).toEqual({
      header: `${label} Fable 5.1`,
      sidebar: ['Claude Code CLI · Fable 5.1'],
    });
  });

  it.each([
    { reportState: 'no report', report: undefined },
    { reportState: 'a stale report for Auto', report: modelEvent('auto') },
    { reportState: 'a report for another model', report: modelEvent('opus') },
    {
      reportState: 'a report from another tool',
      report: { ...modelEvent('sonnet'), runnerName: 'codex' },
    },
    {
      reportState: 'a report from another backend',
      report: { ...modelEvent('sonnet'), backendKind: 'api' },
    },
  ] satisfies ReadonlyArray<{ reportState: string; report: SeatResolvedModel | undefined }>)(
    'shows the named BUILD alias with $reportState',
    ({ report }) => {
      const config = makeConfig({ implementerProfiles: namedBuild });
      expect(
        project(config, [runningBuild], report ? { build: report } : {}).labels('build'),
      ).toEqual({
        header: 'BUILD Sonnet 5.5',
        sidebar: ['Claude Code CLI · Sonnet 5.5'],
      });
    },
  );

  it('keeps explicit Auto and a concrete running model distinct', () => {
    const config = makeConfig({ implementer: { ...configured, model: 'auto' } });
    expect(
      project(config, [runningBuild], { build: modelEvent('auto') }).labels('build').header,
    ).toBe('BUILD Sonnet 5.5');
    const omitted = makeConfig({ implementer: configured });
    const defaultCall = makeRunnerCallStarted({ runnerName: 'claude', model: 'auto' });
    expect(
      project(omitted, [defaultCall], { build: modelEvent('auto') }).labels('build').header,
    ).toBe('BUILD Fable 5.1');
    const concrete = makeRunnerCallStarted({ runnerName: 'claude', model: 'claude-sonnet-4-6' });
    expect(project(omitted, [concrete], { build: modelEvent('auto') }).labels('build').header).toBe(
      'BUILD Claude Sonnet 4.6',
    );
  });

  it.each([
    { reviewer: undefined, marker: '= PLAN' },
    { reviewer: 'none', marker: 'None' },
  ] as const)('keeps REVIEW $marker beside the effective PLAN', ({ reviewer, marker }) => {
    const config = makeConfig({ planner: configured, ...(reviewer !== undefined && { reviewer }) });
    const shown = project(config, [runningReview, runningPlan], {
      plan: modelEvent('sonnet'),
      review: modelEvent('sonnet'),
    });
    expect(shown.labels('review')).toEqual({ header: `REVIEW ${marker}`, sidebar: [marker] });
    expect(shown.labels('plan')).toEqual({
      header: 'PLAN Fable 5.1',
      sidebar: ['Claude Code CLI · Fable 5.1'],
    });
  });
});

describe.each(['live', 'replay'] as const)('overlapping crew calls on %s', (mode) => {
  const selected = { ...opus, model: 'sonnet' };
  const seats = [
    { name: 'PLAN', seat: 'plan', role: 'planner', config: makeConfig({ planner: selected }) },
    {
      name: 'default BUILD',
      seat: 'build',
      role: 'implementer',
      config: makeConfig({ implementer: selected }),
    },
    {
      name: 'named BUILD',
      seat: 'build',
      role: 'implementer',
      config: makeConfig({
        implementerProfiles: { default: 'default', profiles: { default: opus, worker: selected } },
      }),
    },
    {
      name: 'explicit REVIEW',
      seat: 'review',
      role: 'review',
      config: makeConfig({ reviewer: selected }),
    },
  ] as const;

  function read(config: Config, events: EngineEvent[], record?: RunRecord) {
    resetWorkflow();
    if (mode === 'replay') loadEvents(events);
    else for (const event of events) addEvent(event);
    const view = runViewStore.get();
    const running = deriveRunningSeats({
      active: operationsStore.get().active,
      config,
      tasks: view.briefs,
      lifecycle: { status: 'running' },
      phase: view.phase,
      halted: view.halt !== null,
      cutCallParked: false,
      passSeats: view.passSeats,
    });
    return crew(config, view.resolvedModels, { running, ...(record !== undefined && { record }) });
  }

  it.each([
    { state: 'inherited REVIEW', reviewer: undefined, marker: '= PLAN' },
    { state: 'REVIEW None', reviewer: 'none', marker: 'None' },
    { state: 'a side call', reviewer: undefined, marker: '= PLAN', side: true },
    { state: 'a BUILD brief route', reviewer: undefined, marker: '= PLAN', route: true },
    { state: 'a recorded pass', reviewer: undefined, marker: '= PLAN', pass: true },
    { state: 'a closed recorded crew', reviewer: undefined, marker: '= PLAN', closed: true },
  ] as const)('keeps $state when overlapping PLAN calls finish', (variant) => {
    const config = makeConfig({
      planner: selected,
      ...(variant.reviewer !== undefined && { reviewer: variant.reviewer }),
    });
    const first = makeRunnerCallStarted({
      role: 'planner',
      phase: 'implementing',
      callId: 'first',
      runnerName: 'claude',
      model: 'sonnet',
      ts: 2,
    });
    const second = { ...first, callId: 'second', ts: 4 };
    const building: EngineEvent[] = [];
    if ('route' in variant)
      building.push(
        makeTaskStart({
          ts: 1,
          tool: 'claude-code',
          model: 'opus',
          axes: [],
          backendKind: 'cli',
        }),
      );
    if ('pass' in variant)
      building.push({
        type: 'workflow_config',
        ts: 1,
        phase: 'implementing',
        plannerTool: 'claude-code',
        implementerTool: 'claude-code',
        implementerModel: 'opus',
        implementerAxes: [],
        implementerKind: 'cli',
      });
    const events: EngineEvent[] = [
      ...building,
      first,
      {
        ...first,
        type: 'runner_call_session_id',
        ts: 3,
        nativeSessionId: 'first',
        resolvedModel: observed,
      },
      second,
      {
        ...second,
        type: 'runner_call_session_id',
        ts: 5,
        nativeSessionId: 'second',
        resolvedModel: 'claude-sonnet-4-6',
      },
      makeRunnerCallCompleted({ callId: 'second', role: 'planner', ts: 6, endedAt: 6 }),
    ];
    const shown = read(config, events);
    expect.soft(shown.labels('plan').header).toBe('PLAN Fable 5.1');
    expect(shown.labels('review')).toEqual({
      header: `REVIEW ${variant.marker}`,
      sidebar: [variant.marker],
    });
    if ('side' in variant) {
      const side = { ...first, role: 'compaction', callId: 'side', ts: 7 } as const;
      const replay = read(config, [
        ...events,
        side,
        {
          ...side,
          type: 'runner_call_session_id',
          ts: 8,
          nativeSessionId: 'side',
          resolvedModel: 'claude-opus-4-6',
        },
      ]);
      expect(replay.labels('plan').header).toBe('PLAN Claude Sonnet 4.6');
    }
    if ('route' in variant || 'pass' in variant) {
      expect(shown.labels('build')).toEqual({
        header: 'BUILD Opus 5.5',
        sidebar: ['Claude Code CLI · Opus 5.5'],
      });
    }
    if ('closed' in variant) {
      const closed = makeRunRecord({
        summary: makeSummary({
          plannerTool: 'claude-code',
          plannerKind: 'cli',
          plannerModel: 'opus',
          reviewerSeat: 'none',
        }),
      });
      expect(read(config, events, closed).labels('plan')).toEqual({
        header: 'PLAN Opus 5.5',
        sidebar: ['Claude Code CLI · Opus 5.5'],
      });
    }
  });

  describe.each(seats)('$name', ({ config, role, seat }) => {
    const phase =
      role === 'planner' ? 'planning' : role === 'review' ? 'final-review' : 'implementing';
    const first = makeRunnerCallStarted({
      role,
      phase,
      callId: 'first',
      runnerName: 'claude',
      model: 'sonnet',
      ts: 1,
    });
    const second = { ...first, callId: 'second', ts: 3 };
    const report = (
      start: EngineEventOf<'runner_call_started'>,
      ts: number,
      resolvedModel: string,
    ): EngineEventOf<'runner_call_session_id'> => ({
      ...start,
      type: 'runner_call_session_id',
      ts,
      nativeSessionId: start.callId,
      resolvedModel,
    });
    const firstReport = report(first, 2, observed);
    const secondReport = report(second, 4, 'claude-sonnet-4-6');
    const finish = (start: EngineEventOf<'runner_call_started'>, ts: number) =>
      makeRunnerCallCompleted({
        role,
        phase,
        callId: start.callId,
        ts,
        startedAt: start.ts,
        endedAt: ts,
      });
    const labels = (word: string) => ({
      header: `${CREW_SEAT_LABELS[seat]} ${word}`,
      sidebar: [`Claude Code CLI · ${word}`],
    });

    it.each([
      {
        state: 'both calls report',
        events: [first, firstReport, second, secondReport],
        firstModel: 'Fable 5.1',
        secondModel: 'Claude Sonnet 4.6',
      },
      {
        state: 'only the newer call reports',
        events: [first, second, secondReport],
        firstModel: 'Sonnet 5.5',
        secondModel: 'Claude Sonnet 4.6',
      },
      {
        state: 'only the older call reports',
        events: [first, firstReport, second],
        firstModel: 'Fable 5.1',
        secondModel: 'Sonnet 5.5',
      },
      {
        state: 'the older call reports late',
        events: [first, second, secondReport, { ...firstReport, ts: 5 }],
        firstModel: 'Fable 5.1',
        secondModel: 'Claude Sonnet 4.6',
      },
    ])(
      'uses the running call in both completion orders when $state',
      ({ events, firstModel, secondModel }) => {
        expect
          .soft(read(config, [...events, finish(second, 6)]).labels(seat))
          .toEqual(labels(firstModel));
        expect
          .soft(read(config, [...events, finish(first, 6)]).labels(seat))
          .toEqual(labels(secondModel));
      },
    );
  });
});

describe('a model reported by a runner', () => {
  it('keeps the configured model name consistent when a call has no report', () => {
    const shown = crew(makeConfig({ planner: { ...opus, model: 'claude-sonnet-4' } }));
    expect(shown.labels('plan')).toEqual({
      header: 'PLAN Claude Sonnet 4',
      sidebar: ['Claude Code CLI · Claude Sonnet 4'],
    });
  });

  it('uses display names for resolved model IDs in the header and sidebar', () => {
    const shown = crew(makeConfig({ planner: auto, implementer: { ...opus, model: 'sonnet' } }), {
      plan: modelEvent('auto'),
      build: { ...modelEvent('sonnet'), resolvedModel: 'claude-sonnet-4-6' },
    });
    expect({
      plan: shown.labels('plan'),
      build: shown.labels('build'),
    }).toEqual({
      plan: { header: 'PLAN Fable 5.1', sidebar: ['Claude Code CLI · Fable 5.1'] },
      build: {
        header: 'BUILD Claude Sonnet 4.6',
        sidebar: ['Claude Code CLI · Claude Sonnet 4.6'],
      },
    });
  });

  const cases: ReadonlyArray<{
    name: string;
    seat: CrewSeatId;
    config: Config;
    model: string;
    running?: RunningSeats;
  }> = [
    {
      name: 'PLAN alias',
      seat: 'plan',
      config: makeConfig({ planner: opus }),
      model: 'opus',
    },
    {
      name: 'PLAN Auto',
      seat: 'plan',
      config: makeConfig({ planner: auto }),
      model: 'auto',
    },
    {
      name: 'default BUILD',
      seat: 'build',
      config: makeConfig({ implementer: auto }),
      model: 'auto',
    },
    {
      name: 'configured BUILD profile',
      seat: 'build',
      config: makeConfig({
        implementerProfiles: { default: 'worker', profiles: { worker: opus } },
      }),
      model: 'opus',
    },
    {
      name: 'running BUILD profile',
      seat: 'build',
      config: makeConfig(),
      running: { build: { seat: auto } },
      model: 'auto',
    },
    {
      name: 'explicit REVIEW',
      seat: 'review',
      config: makeConfig({ reviewer: opus }),
      model: 'opus',
    },
  ];

  it.each(cases)(
    'header and sidebar show Fable 5.1 for $name with configured $model',
    ({ config, seat, model, running }) => {
      const shown = crew(config, { [seat]: modelEvent(model) }, { ...(running && { running }) });
      expect(shown.labels(seat)).toEqual({
        header: `${CREW_SEAT_LABELS[seat]} Fable 5.1`,
        sidebar: ['Claude Code CLI · Fable 5.1'],
      });
    },
  );

  const stale = {
    running: {
      plan: { seat: { ...opus, model: 'sonnet' } },
    },
  };

  it.each([
    { name: 'wrong tool', event: { ...modelEvent('opus'), runnerName: 'codex' }, word: 'Opus 5.5' },
    { name: 'changed model', event: modelEvent('sonnet'), word: 'Opus 5.5' },
    {
      name: 'stale event on a running fallback',
      event: modelEvent('opus'),
      word: 'Sonnet 5.5',
      options: stale,
    },
    { name: 'absent evidence', event: undefined, word: 'Opus 5.5' },
    {
      name: 'explicit equivalent model',
      event: modelEvent(observed),
      word: 'Fable 5.1',
      model: observed,
    },
  ])(
    'keeps the saved or running identity readable with $name',
    ({ event, word, model, options }) => {
      const config = makeConfig({ planner: { ...opus, model: model ?? 'opus' } });
      const shown = crew(
        config,
        event === undefined ? { build: modelEvent('auto') } : { plan: event },
        options,
      );
      expect(shown.labels('plan')).toEqual({
        header: `PLAN ${word}`,
        sidebar: [`Claude Code CLI · ${word}`],
      });
    },
  );
});

describe.each([
  { kind: 'shell', toolWord: 'Custom Shell' },
  { kind: 'agent', toolWord: 'Agent' },
] as const)('an explicit $kind reviewer', ({ kind, toolWord }) => {
  const reviewer = { kind, command: 'review', model: 'sonnet' };
  const config = makeConfig({ planner: opus, reviewer });
  const running: RunningSeats = {
    review: { seat: { kind, tool: kind, model: 'haiku', axes: [] } },
  };
  const report = { runnerName: 'review', backendKind: kind, resolvedModel: observed };

  it.each([
    { state: 'saved with no observation', name: 'Sonnet' },
    { state: 'running with no observation', running, name: 'Haiku' },
    {
      state: 'running with a stale observation',
      running,
      event: { ...report, model: 'sonnet' },
      name: 'Haiku',
    },
    {
      state: 'saved with an equivalent observation',
      event: { ...report, model: 'sonnet', resolvedModel: 'sonnet' },
      name: 'Sonnet',
    },
  ])('uses its own model when $state', ({ running = {}, event, name }) => {
    const shown = crew(config, event === undefined ? {} : { review: event }, { running });
    expect(shown.labels('plan').header).toBe('PLAN Opus 5.5');
    expect(shown.labels('review')).toEqual({
      header: `REVIEW ${name}`,
      sidebar: [`${toolWord} · ${name}`],
    });
  });

  it.each([
    { source: 'saved', model: 'sonnet' },
    { source: 'running', model: 'haiku', running },
  ])('uses a matching observation on the $source seat', ({ running = {}, model }) => {
    const shown = crew(config, { review: { ...report, model } }, { running });
    expect(shown.labels('review')).toEqual({
      header: 'REVIEW Claude Fable 5.1',
      sidebar: [`${toolWord} · Claude Fable 5.1`],
    });
  });

  it.each([{ model: 'auto', name: 'Auto' }, { name: 'omitted' }])(
    'uses its own tool when the model is $name',
    ({ model }) => {
      const configured = makeConfig({
        planner: opus,
        reviewer: { kind, command: 'review', ...(model === undefined ? {} : { model }) },
      });
      expect(crew(configured).labels('review').header).toBe(`REVIEW ${toolWord}`);
    },
  );
});

describe('crew display rules', () => {
  it('uses the running reviewer display name when its model has no matching observation', () => {
    const reviewer = { ...opus, model: 'sonnet' };
    const shown = crew(
      makeConfig({ planner: opus, reviewer }),
      {},
      {
        running: { review: { seat: reviewer, displayName: 'Fallback Sonnet' } },
      },
    );
    expect(shown.labels('review')).toEqual({
      header: 'REVIEW Fallback Sonnet',
      sidebar: ['Claude Code CLI · Fallback Sonnet'],
    });
  });

  it.each([
    { config: makeConfig({ planner: auto }), mark: '= PLAN' },
    { config: makeConfig({ planner: auto, reviewer: 'none' }), mark: 'None' },
  ])('keeps REVIEW $mark when it has no seat of its own', ({ config, mark }) => {
    const shown = crew(config, { review: modelEvent('auto') });
    expect(shown.labels('review')).toEqual({ header: `REVIEW ${mark}`, sidebar: [mark] });
  });

  it('uses the running fallback identity without an observation', () => {
    const shown = crew(
      makeConfig({ planner: opus }),
      {},
      {
        running: { plan: { seat: { ...opus, model: 'sonnet' }, displayName: 'Fallback Sonnet' } },
      },
    );
    expect(shown.labels('plan')).toEqual({
      header: 'PLAN Fallback Sonnet',
      sidebar: ['Claude Code CLI · Fallback Sonnet'],
    });
  });

  it('keeps the crew empty without config or a recorded crew', () => {
    const shown = crew(null, { plan: modelEvent('auto') });
    expect(shown.header).toEqual({ model: [], tool: [] });
    expect(shown.labels('plan')).toEqual({ header: undefined, sidebar: undefined });
  });

  it('shows the closed run crew in place of current config and observations', () => {
    const record = makeRunRecord({
      summary: makeSummary({
        plannerTool: 'claude-code',
        plannerKind: 'cli',
        plannerModel: 'sonnet',
        reviewerSeat: 'none',
      }),
    });
    const shown = crew(makeConfig({ planner: auto }), { plan: modelEvent('auto') }, { record });
    expect(shown.labels('plan')).toEqual({
      header: 'PLAN Sonnet 5.5',
      sidebar: ['Claude Code CLI · Sonnet 5.5'],
    });
    expect(shown.labels('review')).toEqual({ header: 'REVIEW None', sidebar: ['None'] });
  });

  it('fits the tool-only crew beside the rail at 60 columns', () => {
    const config = makeConfig({ planner: auto, implementer: opus, reviewer: opus });
    const { header } = crew(config, { plan: modelEvent('auto') });
    const choice = selectRailFormAndLine({
      cols: 60,
      railWidths: { C: 10 },
      modelLineCells: getTerminalCellWidth(seatLineText(header.model)),
      toolLineCells: getTerminalCellWidth(seatLineText(header.tool)),
    });
    expect(choice.line).toBe('tool');
    expect(seatLineText(header.tool)).toBe('PLAN claude · BUILD claude · REVIEW claude');
  });
});
