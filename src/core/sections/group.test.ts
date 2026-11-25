import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { isSettledSection } from './types.js';
import { groupEventsIntoSections } from './group.js';
import type { SectionableEvent } from './events.js';
import type { Section } from './types.js';
import type { Phase } from '../schemas/enums.js';
import type { EngineEvent } from '../../engine/events/types.js';
import { engineEventFromLogEntry } from '../../engine/events/replay.js';
import { SessionLogEntrySchema } from '../schemas/session-log.js';
import { taskId } from '../schemas/task.js';
import {
  makeRunnerCallCompleted,
  makeRunnerCallStarted,
} from '#testing/helpers/events/runner-call.js';
import { makePlannerText } from '#testing/helpers/events/planner.js';
import { makeTaskStart, makeTaskComplete, makeTaskSkipped } from '#testing/helpers/events/task.js';
import { makeImplementerGenerate } from '#testing/helpers/events/implementer.js';

function requireSection<T extends Section['type']>(
  sections: Section[],
  idx: number,
  type: T,
): Extract<Section, { type: T }> {
  const section = sections[idx];
  if (!section) throw new Error(`Expected section at index ${idx}, got undefined`);
  if (section.type !== type)
    throw new Error(`Expected section[${idx}].type === '${type}', got '${section.type}'`);
  return section as Extract<Section, { type: T }>;
}

describe('groupEventsIntoSections', () => {
  it('keeps a model report without treating it as planning activity', () => {
    const report = { type: 'runner_call_session_id', ts: 1_100, phase: 'planning' } as const;
    const events: SectionableEvent[] = [
      { type: 'workflow_started', ts: 1_000, phase: 'implementing' },
      report,
      makeTaskStart({ ts: 1_200 }),
    ];

    expect(groupEventsIntoSections(events).map((section) => section.type)).toEqual([
      'events',
      'active-task',
    ]);
  });

  it.each(['final', 'task'] as const)(
    'settles an unfinished %s review at resume while a reviewer check runs',
    (scope) => {
      const phase = scope === 'final' ? 'final-review' : 'implementing';
      const events: EngineEvent[] = [
        { type: 'review_started', ts: 1_000, phase, scope, tool: 'codex' },
        makeRunnerCallCompleted({
          ts: 3_000,
          phase,
          role: 'review',
          startedAt: 1_000,
          endedAt: 3_000,
          durationMs: 2_000,
        }),
        {
          type: 'full_suite',
          ts: 4_000,
          phase,
          status: 'running',
          id: 'V1',
          command: 'npm test',
          moment: 'pre-review',
        },
        { type: 'workflow_resumed', ts: 65_000, phase },
        { type: 'review_started', ts: 66_000, phase, scope, tool: 'codex' },
        {
          type: 'review_completed',
          ts: 70_000,
          phase,
          scope,
          tool: 'codex',
          verdict: 'pass',
          duration: 4_000,
        },
      ];
      const sections = groupEventsIntoSections(events);
      expect(sections.map((section) => section.type)).toEqual([
        'settled-stage',
        'events',
        'settled-stage',
      ]);
      expect(sections[0]).toMatchObject({
        items: events.slice(0, 3),
        summary: { stage: 'review', scope, outcome: 'stopped', duration: 3_000, rerunsBefore: 0 },
      });
      expect(sections[1]?.items).toEqual([events[3]]);
      expect(sections[2]).toMatchObject({
        summary: { outcome: 'passed', duration: 4_000, rerunsBefore: scope === 'final' ? 1 : 0 },
      });
    },
  );

  it.each(['review_fix_started', 'workflow_complete'] as const)(
    'preserves a legacy failed review recorded by %s before a new review passes',
    (terminal) => {
      const legacy: EngineEvent[] = [
        { type: 'all_tasks_done', ts: 3_000, phase: 'final-review' },
        {
          type: 'full_suite',
          ts: 4_000,
          phase: 'final-review',
          status: 'done',
          command: 'npm test',
          moment: 'pre-review',
          passed: false,
          duration: 1_000,
        },
        ...(terminal === 'workflow_complete'
          ? [{ type: 'workflow_complete', ts: 5_000, phase: 'complete', review: 'failed' } as const]
          : []),
        {
          type: 'review_fix_started',
          ts: 6_000,
          phase: 'implementing',
          cycle: 1,
          taskIds: [taskId('T003')],
        },
      ];
      const events: EngineEvent[] = [
        makeTaskStart({ ts: 1_000 }),
        makeTaskComplete({ ts: 2_000 }),
        ...legacy,
        makeTaskStart({ ts: 7_000, taskId: taskId('T003'), index: 2 }),
        makeTaskComplete({ ts: 8_000, taskId: taskId('T003') }),
        { type: 'review_started', ts: 9_000, phase: 'final-review', scope: 'final', tool: 'codex' },
        {
          type: 'review_completed',
          ts: 71_000,
          phase: 'final-review',
          scope: 'final',
          tool: 'codex',
          verdict: 'pass',
          findings: { blocking: 0, minor: 0 },
          duration: 62_000,
        },
        { type: 'workflow_complete', ts: 72_000, phase: 'complete', review: 'passed' },
      ];
      const sections = groupEventsIntoSections(events);
      const reviews = sections.filter((section) => section.type === 'settled-stage');
      expect(reviews.map((section) => section.summary)).toEqual([
        {
          stage: 'review',
          scope: 'final',
          fixCyclesBefore: 0,
          rerunsBefore: 0,
          outcome: 'failed',
          failedCommands: ['npm test'],
          failedChecks: 0,
          fixes: ['T003'],
          duration: 3_000,
        },
        {
          stage: 'review',
          scope: 'final',
          fixCyclesBefore: 1,
          rerunsBefore: 0,
          outcome: 'passed',
          findings: { blocking: 0, minor: 0 },
          failedCommands: [],
          failedChecks: 0,
          fixes: [],
          duration: 62_000,
        },
      ]);
      expect(reviews[0]?.items).toEqual(legacy);
      expect(sections.map((section) => section.type)).toEqual([
        'completed-task',
        'settled-stage',
        'completed-task',
        'settled-stage',
        'events',
      ]);
    },
  );

  it.each(['no-verdict', 'stopped'] as const)(
    'settles an explicit %s without findings or a derived pass',
    (verdict) => {
      const events: EngineEvent[] = [
        makeTaskStart({ ts: 1_000 }),
        makeTaskComplete({ ts: 2_000 }),
        {
          type: 'review_started',
          ts: 3_000,
          phase: 'implementing',
          scope: 'task',
          afterTaskId: 'T001',
          tool: 'codex',
        },
        {
          type: 'review_completed',
          ts: 52_000,
          phase: 'implementing',
          scope: 'task',
          afterTaskId: 'T001',
          tool: 'codex',
          verdict,
          duration: 49_000,
        },
        { type: 'workflow_complete', ts: 53_000, phase: 'complete', review: 'passed' },
      ];
      const reviews = groupEventsIntoSections(events).filter(
        (section) => section.type === 'settled-stage',
      );
      expect(reviews).toHaveLength(1);
      expect(reviews[0]?.summary).toMatchObject({
        scope: 'task',
        afterTaskId: 'T001',
        outcome: verdict,
        duration: 49_000,
      });
      expect(reviews[0]?.summary).not.toHaveProperty('findings');
    },
  );

  it('derives no verdict from workflow completion once a review lifecycle event exists', () => {
    const events: EngineEvent[] = [
      makeTaskStart(),
      makeTaskComplete(),
      { type: 'review_started', ts: 3_000, phase: 'final-review', scope: 'final', tool: 'codex' },
      { type: 'workflow_complete', ts: 4_000, phase: 'complete', review: 'passed' },
    ];
    expect(groupEventsIntoSections(events).map((section) => section.type)).toEqual([
      'completed-task',
      'active-review',
    ]);
  });

  it('settles task reviews between briefs and counts their fix cycles before the final review', () => {
    const seat = { tool: 'codex', model: 'gpt-6.1-sol', axes: ['high'] };
    const events: EngineEvent[] = [
      makeTaskStart({ ts: 1_000 }),
      makeTaskComplete({ ts: 2_000 }),
      { type: 'warning', ts: 2_100, phase: 'implementing', message: 'Trailing build row.' },
      {
        type: 'review_started',
        ts: 3_000,
        phase: 'implementing',
        scope: 'task',
        afterTaskId: 'T001',
        ...seat,
      },
      {
        type: 'runner_call_started',
        ts: 3_100,
        phase: 'implementing',
        callId: 'review-T001',
        role: 'review',
        backendKind: 'cli',
        attempt: 1,
        sequence: 0,
      },
      makeRunnerCallCompleted({
        ts: 3_200,
        callId: 'review-T001',
        role: 'review',
        startedAt: 3_100,
        endedAt: 3_200,
        durationMs: 100,
      }),
      {
        type: 'full_suite',
        ts: 3_400,
        phase: 'implementing',
        id: 'V1',
        command: 'npm test',
        moment: 'pre-review',
        status: 'done',
        passed: true,
        duration: 100,
      },
      {
        type: 'review_completed',
        ts: 52_000,
        phase: 'implementing',
        scope: 'task',
        afterTaskId: 'T001',
        verdict: 'pass',
        findings: { blocking: 0, minor: 0 },
        duration: 49_000,
        ...seat,
      },
      makeTaskStart({ ts: 53_000, taskId: taskId('T002'), index: 1 }),
      makeTaskComplete({ ts: 54_000, taskId: taskId('T002') }),
      {
        type: 'review_started',
        ts: 55_000,
        phase: 'implementing',
        scope: 'task',
        afterTaskId: 'T002',
        ...seat,
      },
      {
        type: 'review_completed',
        ts: 104_000,
        phase: 'implementing',
        scope: 'task',
        afterTaskId: 'T002',
        verdict: 'fail',
        findings: { blocking: 1, minor: 0 },
        duration: 49_000,
        ...seat,
      },
      {
        type: 'review_fix_started',
        ts: 105_000,
        phase: 'implementing',
        cycle: 1,
        taskIds: [taskId('T003')],
      },
      makeTaskStart({ ts: 106_000, taskId: taskId('T003'), index: 2 }),
      makeTaskComplete({ ts: 107_000, taskId: taskId('T003') }),
      { type: 'review_started', ts: 108_000, phase: 'final-review', scope: 'final', ...seat },
      {
        type: 'review_completed',
        ts: 170_000,
        phase: 'final-review',
        scope: 'final',
        verdict: 'pass',
        findings: { blocking: 0, minor: 0 },
        duration: 62_000,
        ...seat,
      },
      { type: 'workflow_complete', ts: 171_000, phase: 'complete', review: 'passed' },
    ];
    const sections = groupEventsIntoSections(events);
    const settled = sections.filter(isSettledSection);
    expect(settled.map((section) => section.type)).toEqual([
      'completed-task',
      'settled-stage',
      'completed-task',
      'settled-stage',
      'completed-task',
      'settled-stage',
    ]);
    expect(settled[0]?.items).toEqual(events.slice(0, 3));
    expect(settled[1]).toMatchObject({
      summary: {
        stage: 'review',
        scope: 'task',
        afterTaskId: 'T001',
        outcome: 'passed',
        findings: { blocking: 0, minor: 0 },
        duration: 49_000,
      },
    });
    expect(settled[3]).toMatchObject({
      summary: {
        stage: 'review',
        scope: 'task',
        afterTaskId: 'T002',
        outcome: 'failed',
        findings: { blocking: 1, minor: 0 },
        fixes: ['T003'],
        duration: 49_000,
      },
    });
    expect(settled[3]?.items).toContainEqual(events[12]);
    expect(settled[5]).toMatchObject({
      summary: {
        stage: 'review',
        scope: 'final',
        fixCyclesBefore: 1,
        rerunsBefore: 0,
        outcome: 'passed',
        duration: 62_000,
      },
    });
  });

  // A `review: task` run: two task reviews and a final review started fixes, a third task review
  // started the fourth cycle, and the last final review halted after fix cycle 4.
  it('names each final review by every fix cycle the run spent before it, task reviews included', () => {
    const fail = (scope: 'task' | 'final', ts: number, afterTaskId?: string): EngineEvent[] => {
      const phase = scope === 'final' ? 'final-review' : 'implementing';
      const named = { scope, ...(afterTaskId !== undefined && { afterTaskId }), tool: 'codex' };
      return [
        { type: 'review_started', ts, phase, ...named },
        {
          type: 'review_completed',
          ts: ts + 1,
          phase,
          ...named,
          verdict: 'fail',
          findings: { blocking: 1, minor: 0 },
          duration: 1,
        },
      ];
    };
    const fix = (ts: number, cycle: number, id: string): EngineEvent => ({
      type: 'review_fix_started',
      ts,
      phase: 'implementing',
      cycle,
      taskIds: [taskId(id)],
    });
    const brief = (id: string, index: number, ts: number): EngineEvent[] => [
      makeTaskStart({ ts, taskId: taskId(id), index }),
      makeTaskComplete({ ts: ts + 1, taskId: taskId(id) }),
    ];
    const events: EngineEvent[] = [
      ...brief('T001', 0, 1_000),
      ...brief('T002', 1, 2_000),
      ...fail('task', 3_000, 'T002'),
      fix(3_002, 1, 'T003'),
      ...brief('T003', 2, 4_000),
      ...fail('task', 5_000, 'T003'),
      fix(5_002, 2, 'T004'),
      ...brief('T004', 3, 6_000),
      ...fail('final', 7_000),
      fix(7_002, 3, 'T005'),
      ...brief('T005', 4, 8_000),
      ...fail('task', 9_000, 'T005'),
      fix(9_002, 4, 'T006'),
      ...brief('T006', 5, 10_000),
      ...fail('final', 11_000),
    ];
    const finals = groupEventsIntoSections(events).flatMap((section) =>
      section.type === 'settled-stage' &&
      section.summary.stage === 'review' &&
      section.summary.scope === 'final'
        ? [section.summary]
        : [],
    );
    expect(finals).toMatchObject([
      { outcome: 'failed', fixCyclesBefore: 2, rerunsBefore: 0, fixes: ['T005'] },
      { outcome: 'failed', fixCyclesBefore: 4, rerunsBefore: 0, fixes: [] },
    ]);
  });

  describe('a fix cycle that starts no fix brief', () => {
    const at = (type: string, ts: number, fields: Record<string, unknown> = {}) => ({
      type,
      ts,
      phase: 'final-review' as const,
      ...fields,
    });
    const final = (ts: number, verdict: 'pass' | 'fail') => [
      at('review_started', ts, { scope: 'final' }),
      at('review_completed', ts + 1, { scope: 'final', verdict }),
    ];
    const cycle = (ts: number, n: number, taskIds: string[] = []) =>
      at('review_fix_started', ts, { cycle: n, taskIds });
    const resumed = (ts: number) => at('workflow_resumed', ts);
    const finals = (events: { type: string; ts: number; phase: Phase }[]) => {
      const sections = groupEventsIntoSections(events);
      expect(
        sections.flatMap((section) => section.items.map((_, i) => section.startIndex + i)),
      ).toEqual(events.map((_, i) => i));
      return sections.flatMap((section) =>
        section.type === 'settled-stage' &&
        section.summary.stage === 'review' &&
        section.summary.scope === 'final'
          ? [section.summary]
          : [],
      );
    };

    it('names each final review after the cycles before it, none a re-run', () => {
      expect(
        finals([
          ...final(1_000, 'fail'),
          cycle(1_002, 1),
          ...final(2_000, 'fail'),
          cycle(2_002, 2),
          ...final(3_000, 'fail'),
        ]),
      ).toMatchObject([
        { fixCyclesBefore: 0, rerunsBefore: 0 },
        { fixCyclesBefore: 1, rerunsBefore: 0 },
        { fixCyclesBefore: 2, rerunsBefore: 0 },
      ]);
    });

    it('starts each section where the one before it ends, a build row between two reviews in its own', () => {
      const events = [
        ...final(1_000, 'fail'),
        cycle(1_002, 1),
        at('planner_text', 1_003, { phase: 'implementing', text: 'Fix cycle 1 starts no brief' }),
        ...final(2_000, 'pass'),
        at('workflow_complete', 2_002, { phase: 'complete', review: 'passed' }),
      ];
      expect(
        groupEventsIntoSections(events).map((section) => [section.type, section.startIndex]),
      ).toEqual([
        ['settled-stage', 0],
        ['events', 3],
        ['settled-stage', 4],
        ['events', 6],
      ]);
    });

    // Apply found the checkout changed a file the run changed: it spent a fix cycle and sent the
    // merged result to review. A ready run continues after Apply; a halted Apply continues first.
    const notice = (ts: number) => at('planner_text', ts, { text: 'Your checkout changed 1 file' });
    it.each([
      ['before the run continues', [cycle(4_000, 2), notice(4_001), resumed(4_003)]],
      ['after the run continued', [resumed(4_000), cycle(4_002, 2), notice(4_003)]],
    ])('counts the cycle an Apply re-review spent %s, as its cap halt does', (_, apply) => {
      const events = [
        ...final(1_000, 'fail'),
        cycle(1_002, 1, ['T002']),
        makeTaskStart({ ts: 2_000, taskId: taskId('T002'), index: 1 }),
        makeTaskComplete({ ts: 2_001, taskId: taskId('T002') }),
        ...final(3_000, 'pass'),
        at('workflow_complete', 3_002, { phase: 'complete', review: 'passed' }),
        ...apply,
        ...final(5_000, 'fail'),
      ];
      expect(finals(events)).toMatchObject([
        { outcome: 'failed', fixCyclesBefore: 0, rerunsBefore: 0 },
        { outcome: 'passed', fixCyclesBefore: 1, rerunsBefore: 0, fixes: [] },
        { outcome: 'failed', fixCyclesBefore: 2, rerunsBefore: 0 },
      ]);
      const passed = groupEventsIntoSections(events).find(
        (section) =>
          section.type === 'settled-stage' &&
          section.summary.stage === 'review' &&
          section.summary.outcome === 'passed',
      );
      expect(passed?.items.at(-1)).toMatchObject({ type: 'review_completed', verdict: 'pass' });
    });
  });

  // A planner split T001 into T003 and T004 on its consult; the task review of T003 ran while T004
  // waited on a halt, and T004 ran again after its reset.
  it('gives a split brief, each of its parts and each review one section, every row in one of them', () => {
    const at = (type: string, phase: Phase, ts: number, fields: Record<string, unknown> = {}) => ({
      type,
      ts,
      phase,
      ...fields,
    });
    const start = (id: string, index: number, ts: number) =>
      makeTaskStart({ ts, taskId: taskId(id), title: id, index });
    const complete = (id: string, ts: number) => makeTaskComplete({ ts, taskId: taskId(id) });
    const taskReview = (after: string, ts: number, verdict: string) => [
      at('full_suite', 'implementing', ts, {
        status: 'done',
        command: 'npm test',
        moment: 'plan',
        passed: true,
      }),
      at('checks_run', 'implementing', ts, {
        taskId: after,
        results: [{ id: 'K-1', status: 'pass' }],
      }),
      at('review_started', 'implementing', ts + 1, { scope: 'task', afterTaskId: after }),
      at('review_completed', 'implementing', ts + 2, {
        scope: 'task',
        afterTaskId: after,
        verdict,
        duration: 1,
      }),
    ];
    const events = [
      at('workflow_started', 'planning', 1_000, { feature: 'Add two small things' }),
      at('tasks_planned', 'planning', 1_100, { tasks: [], total: 2 }),
      at('plan_approved', 'reviewing-plan', 1_200),
      at('tasks_planned', 'implementing', 1_300, { tasks: [], total: 2 }),
      start('T001', 0, 2_000),
      at('runner_call_activity', 'implementing', 2_100, { taskId: 'T001', role: 'implementer' }),
      at('task_escalating', 'implementing', 2_200, { taskId: 'T001' }),
      at('consult_answered', 'implementing', 2_300, { taskId: 'T001' }),
      at('tasks_planned', 'implementing', 2_400, { tasks: [], total: 3 }),
      at('tasks_inserted', 'implementing', 2_400, { parentId: 'T001', taskIds: ['T003', 'T004'] }),
      start('T003', 0, 3_000),
      at('consult_answered', 'implementing', 3_100, { taskId: 'T003' }),
      complete('T003', 3_200),
      start('T004', 1, 4_000),
      at('task_escalating', 'implementing', 4_100, { taskId: 'T004' }),
      at('recovery_prompted', 'implementing', 4_200, { taskId: 'T004' }),
      ...taskReview('T003', 4_300, 'pass-with-notes'),
      at('recovery_action_selected', 'implementing', 4_400),
      at('task_reset', 'implementing', 4_500, { taskId: 'T004' }),
      at('recovery_resolved', 'implementing', 4_500),
      at('workflow_resumed', 'implementing', 4_600),
      at('tasks_planned', 'implementing', 4_600, { tasks: [], total: 3 }),
      start('T004', 1, 5_000),
      complete('T004', 5_100),
      ...taskReview('T004', 5_200, 'pass-with-notes'),
      start('T002', 2, 6_000),
      complete('T002', 6_100),
      ...taskReview('T002', 6_200, 'pass'),
      at('full_suite', 'final-review', 7_000, {
        status: 'done',
        command: 'npm test',
        moment: 'pre-review',
        passed: true,
      }),
      at('review_started', 'final-review', 7_001, { scope: 'final' }),
      at('review_completed', 'final-review', 7_002, {
        scope: 'final',
        verdict: 'pass',
        duration: 1,
      }),
    ];

    const sections = groupEventsIntoSections(events);

    expect(
      sections.flatMap((section) => section.items.map((_, i) => section.startIndex + i)),
    ).toEqual(events.map((_, i) => i));
    expect(
      sections.map((section) =>
        section.type === 'completed-task'
          ? section.summary.id
          : section.type === 'settled-stage' && section.summary.stage === 'review'
            ? `review ${section.summary.afterTaskId ?? 'final'}`
            : section.type === 'settled-stage'
              ? section.summary.stage
              : section.type,
      ),
    ).toEqual([
      'plan',
      'events',
      'T003',
      'T004',
      'review T004',
      'T002',
      'review T002',
      'review final',
    ]);
  });

  it('keeps a running task review outside its completed brief in the live tail', () => {
    const tail: EngineEvent[] = [
      {
        type: 'review_started',
        ts: 3_000,
        phase: 'implementing',
        scope: 'task',
        afterTaskId: 'T001',
        tool: 'codex',
      },
    ];
    const sections = groupEventsIntoSections([
      makeTaskStart({ ts: 1_000 }),
      makeTaskComplete({ ts: 2_000 }),
      ...tail,
    ]);
    expect(sections.map((section) => section.type)).toEqual(['completed-task', 'active-review']);
    expect(sections[1]).toMatchObject({
      items: tail,
      review: { scope: 'task', afterTaskId: 'T001', fixCyclesBefore: 0, rerunsBefore: 0 },
    });
  });

  describe('a final review whose plan check runs before the review call', () => {
    const planCheck: EngineEvent = {
      type: 'full_suite',
      ts: 3_000,
      phase: 'final-review',
      status: 'running',
      id: 'K1',
      command: 'node --test tests/math.test.js',
      moment: 'plan',
    };
    const review = { phase: 'final-review', scope: 'final', tool: 'claude-code' } as const;

    it('opens the live review at the plan check and settles it from the same row', () => {
      const events: EngineEvent[] = [
        makeTaskStart({ ts: 1_000 }),
        makeTaskComplete({ ts: 2_000 }),
        planCheck,
        { ...planCheck, ts: 3_100, status: 'done', passed: true, duration: 100 },
        {
          type: 'checks_run',
          ts: 3_200,
          phase: 'final-review',
          taskId: taskId('T001'),
          results: [{ id: 'K1', status: 'pass' }],
        },
        { type: 'review_started', ts: 3_300, ...review },
        { type: 'review_completed', ts: 18_000, ...review, verdict: 'pass', duration: 14_700 },
      ];
      for (let count = 3; count < events.length; count++) {
        expect(groupEventsIntoSections(events.slice(0, count))[1]).toMatchObject({
          type: 'active-review',
          startIndex: 2,
          review: { stage: 'review', scope: 'final', fixCyclesBefore: 0, rerunsBefore: 0 },
        });
      }
      expect(groupEventsIntoSections(events)[1]).toMatchObject({
        type: 'settled-stage',
        startIndex: 2,
        summary: { stage: 'review', scope: 'final', outcome: 'passed', rerunsBefore: 0 },
      });
    });

    it('settles a review stopped at its plan check as stopped once the run continues', () => {
      const events: EngineEvent[] = [
        makeTaskStart({ ts: 1_000 }),
        makeTaskComplete({ ts: 2_000 }),
        planCheck,
        { type: 'workflow_resumed', ts: 9_000, phase: 'final-review' },
        { ...planCheck, ts: 9_100 },
        { type: 'review_started', ts: 9_300, ...review },
        { type: 'review_completed', ts: 20_000, ...review, verdict: 'pass', duration: 10_700 },
      ];
      const sections = groupEventsIntoSections(events);
      expect(sections.map((section) => section.type)).toEqual([
        'completed-task',
        'settled-stage',
        'events',
        'settled-stage',
      ]);
      expect(sections[1]).toMatchObject({ items: [planCheck], summary: { outcome: 'stopped' } });
      expect(sections[3]).toMatchObject({ summary: { outcome: 'passed', rerunsBefore: 1 } });
    });
  });

  it('accepts engine events with an explicitly undefined or nullable task id', () => {
    const events = [
      {
        type: 'no_progress_cut',
        ts: 1,
        phase: 'final-review',
        taskId: null,
        seat: 'review',
        silentMs: 10,
      },
      {
        type: 'runner_call_started',
        ts: 2,
        phase: 'final-review',
        taskId: undefined,
        callId: 'review',
        role: 'review',
        backendKind: 'cli',
        attempt: 1,
        sequence: 0,
      },
    ] satisfies import('../../engine/events/types.js').EngineEvent[];
    expect(groupEventsIntoSections(events)[0]?.items).toEqual(events);
  });

  it('none opens no review stage', () => {
    const events = [
      makeTaskStart({ ts: 1_000 }),
      makeTaskComplete({ ts: 2_000 }),
      { type: 'workflow_complete', ts: 8_000, phase: 'complete', review: 'none' },
    ] satisfies import('../../engine/events/types.js').EngineEvent[];

    const reviewStages = groupEventsIntoSections(events).filter(
      (section) => section.type === 'settled-stage' && section.summary.stage === 'review',
    );

    expect(reviewStages).toEqual([]);
  });

  it.each(['passed', 'failed'] as const)(
    'settles a terminal %s Review from its explicit verdict',
    (review) => {
      const events = [
        makeTaskStart({ ts: 1_000 }),
        makeTaskComplete({ ts: 2_000 }),
        { type: 'planner_text', ts: 3_000, phase: 'final-review', text: 'Checking the diff.' },
        { type: 'workflow_complete', ts: 8_000, phase: 'complete', review },
      ] satisfies import('../../engine/events/types.js').EngineEvent[];
      const sections = groupEventsIntoSections(events);
      expect(sections).toHaveLength(2);
      expect(requireSection(sections, 1, 'settled-stage')).toMatchObject({
        startIndex: 2,
        items: events.slice(2),
        summary: {
          stage: 'review',
          fixCyclesBefore: 0,
          rerunsBefore: 0,
          outcome: review,
          fixes: [],
          duration: 5_000,
        },
      });
    },
  );

  it.each(['runner_call_started', 'turn_interrupted', 'workflow_cancelled', 'workflow_complete'])(
    'keeps a review live after %s without an explicit verdict',
    (type) => {
      const tail = [
        { type: 'planner_text', phase: 'final-review' as const, ts: 3_000 },
        { type, phase: 'final-review' as const, ts: 4_000 },
      ];
      const sections = groupEventsIntoSections([makeTaskStart(), makeTaskComplete(), ...tail]);
      expect(requireSection(sections, 1, 'events').items).toEqual(tail);
    },
  );

  it('leaves recovery rows after a terminal failed verdict in the live transcript', () => {
    const recovery = { type: 'recovery_prompted', phase: 'final-review' as const, ts: 9_000 };
    const sections = groupEventsIntoSections([
      makeTaskStart(),
      makeTaskComplete(),
      { type: 'planner_text', phase: 'final-review' as const, ts: 3_000 },
      {
        type: 'workflow_complete',
        phase: 'final-review' as const,
        ts: 8_000,
        review: 'failed' as const,
      },
      recovery,
    ]);
    expect(requireSection(sections, 1, 'settled-stage').summary).toMatchObject({
      outcome: 'failed',
      duration: 5_000,
    });
    expect(requireSection(sections, 2, 'events').items).toEqual([recovery]);
  });

  it('returns empty array for empty events', () => {
    expect(groupEventsIntoSections([])).toEqual([]);
  });

  it('wraps non-task events in events section', () => {
    const events = [makePlannerText(), makePlannerText()];
    const sections = groupEventsIntoSections(events);
    expect(sections).toHaveLength(1);
    expect(requireSection(sections, 0, 'events').items).toHaveLength(2);
  });

  it('creates completed-task section for task-start + task-complete pair', () => {
    const generateEvent = makeImplementerGenerate();
    const events = [
      makeTaskStart({ taskId: taskId('T001'), title: 'Auth', index: 0 }),
      generateEvent,
      makeTaskComplete({ taskId: taskId('T001'), method: 'local', retries: 1, duration: 8000 }),
    ];
    const sections = groupEventsIntoSections(events);
    expect(sections).toHaveLength(1);
    const section = requireSection(sections, 0, 'completed-task');
    const summary = section.summary;
    expect(summary.id).toBe('T001');
    expect(summary.title).toBe('Auth');
    expect(summary.method).toBe('local');
    expect(summary.retries).toBe(1);
    expect(summary.duration).toBe(8000);
    expect(section.items).toEqual(events);
    expect(section.items).toContain(generateEvent);
    expect(section.startIndex).toBe(0);
  });

  it('creates completed-task section for task-start + task-skipped pair', () => {
    const events = [
      makeTaskStart({ taskId: taskId('T002'), title: 'Skipped task', index: 1 }),
      makeTaskSkipped({ taskId: taskId('T002'), reason: 'dep failed' }),
    ];
    const sections = groupEventsIntoSections(events);
    expect(sections).toHaveLength(1);
    const summary = requireSection(sections, 0, 'completed-task').summary;
    expect(summary.method).toBe('skipped');
    expect(summary.reason).toBe('dep failed');
    expect(summary.retries).toBe(0);
    expect(summary.duration).toBe(0);
  });

  it('settles a pre-hook skip without task_started between the briefs that finished around it', () => {
    const events: EngineEvent[] = [
      makeTaskStart({ taskId: taskId('T001'), ts: 1_000 }),
      makeTaskComplete({ taskId: taskId('T001'), ts: 2_000 }),
      { type: 'warning', ts: 3_000, phase: 'implementing', message: 'pre_task blocked: policy' },
      makeTaskSkipped({
        taskId: taskId('T002'),
        title: 'Skipped brief',
        reason: 'policy',
        ts: 3_000,
      }),
      makeTaskStart({ taskId: taskId('T003'), index: 2, ts: 4_000 }),
      makeTaskComplete({ taskId: taskId('T003'), ts: 5_000 }),
    ];
    const sections = groupEventsIntoSections(events);
    expect(sections).toHaveLength(3);
    expect(requireSection(sections, 0, 'completed-task').summary.id).toBe('T001');
    expect(requireSection(sections, 1, 'completed-task')).toMatchObject({
      startIndex: 3,
      items: [events[3]],
      summary: { id: 'T002', title: 'Skipped brief', method: 'skipped', reason: 'policy' },
    });
    expect(requireSection(sections, 2, 'completed-task').summary.id).toBe('T003');
  });

  it.each([false, true])(
    'settles failed Review, correction, and passing Review without intervening briefs, later brief %s',
    (laterBrief) => {
      const events: EngineEvent[] = [
        makeTaskStart({ ts: 1_000 }),
        makeTaskComplete({ ts: 2_000 }),
        { type: 'planner_text', ts: 3_000, phase: 'final-review', text: 'A blocking finding.' },
        { type: 'workflow_complete', ts: 8_000, phase: 'final-review', review: 'failed' },
        {
          type: 'user_message',
          ts: 9_000,
          phase: 'final-review',
          text: 'Check the updated fixture.',
        },
        { type: 'planner_text', ts: 10_000, phase: 'final-review', text: 'Checking again.' },
        { type: 'workflow_complete', ts: 14_000, phase: 'complete', review: 'passed' },
        ...(laterBrief ? [makeTaskStart({ taskId: taskId('T002'), index: 1, ts: 15_000 })] : []),
      ];
      const sections = groupEventsIntoSections(events);
      expect(sections).toHaveLength(laterBrief ? 4 : 3);
      expect(requireSection(sections, 1, 'settled-stage')).toMatchObject({
        startIndex: 2,
        items: events.slice(2, 4),
        summary: {
          stage: 'review',
          fixCyclesBefore: 0,
          rerunsBefore: 0,
          outcome: 'failed',
          duration: 5_000,
        },
      });
      expect(requireSection(sections, 2, 'settled-stage')).toMatchObject({
        startIndex: 4,
        items: events.slice(4, 7),
        summary: {
          stage: 'review',
          fixCyclesBefore: 0,
          rerunsBefore: 1,
          outcome: 'passed',
          duration: 5_000,
        },
      });
      if (laterBrief) expect(requireSection(sections, 3, 'active-task').startIndex).toBe(7);
    },
  );

  it('creates active-task section for unclosed task-start', () => {
    const events = [
      makeTaskStart({ taskId: taskId('T001') }),
      makeImplementerGenerate({ status: 'running' }),
    ];
    const sections = groupEventsIntoSections(events);
    expect(sections).toHaveLength(1);
    expect(requireSection(sections, 0, 'active-task').items).toHaveLength(2);
  });

  it('treats task_reset as an abandoned attempt boundary before retry completion', () => {
    const reset = {
      type: 'task_reset',
      ts: 20,
      phase: 'implementing',
      taskId: taskId('T001'),
    } as const;
    const retryStart = makeTaskStart({ taskId: taskId('T001'), title: 'Retry auth', index: 0 });
    const retryComplete = makeTaskComplete({ taskId: taskId('T001'), method: 'local' });
    const events = [
      makeTaskStart({ taskId: taskId('T001'), title: 'Auth', index: 0 }),
      makeImplementerGenerate({ status: 'running' }),
      reset,
      retryStart,
      retryComplete,
    ];

    const sections = groupEventsIntoSections(events);

    expect(sections).toHaveLength(1);
    const completed = requireSection(sections, 0, 'completed-task');
    expect(completed.items).toEqual(events);
    expect(completed.startIndex).toBe(0);
  });

  it('abandons a previous open attempt when the same task starts again', () => {
    const retryStart = makeTaskStart({ taskId: taskId('T001'), title: 'Retry auth', index: 0 });
    const retryComplete = makeTaskComplete({ taskId: taskId('T001'), method: 'local' });
    const events = [
      makeTaskStart({ taskId: taskId('T001'), title: 'Auth', index: 0 }),
      makeImplementerGenerate({ status: 'running' }),
      retryStart,
      retryComplete,
    ];

    const sections = groupEventsIntoSections(events);

    expect(sections).toHaveLength(1);
    const completed = requireSection(sections, 0, 'completed-task');
    expect(completed.items).toEqual(events);
    expect(completed.summary.title).toBe('Retry auth');
  });

  describe('an abandoned attempt joins its task', () => {
    const at = (type: string, fields: Record<string, unknown> = {}) => ({
      type,
      ts: 1,
      phase: 'implementing' as const,
      ...fields,
    });
    const start = (id: string, index: number) =>
      makeTaskStart({ taskId: taskId(id), title: id, index });
    const complete = (id: string) => makeTaskComplete({ taskId: taskId(id), retries: 1 });
    const retriedRun = () => [
      start('T002', 1),
      at('error', { message: 'Your checkout changed under T002' }),
      at('recovery_prompted', { issueId: 'i1', taskId: 'T002' }),
      at('recovery_action_selected', { issueId: 'i1', action: 'retry' }),
      at('task_reset', { taskId: 'T002' }),
      at('recovery_resolved', { issueId: 'i1', outcome: 'retry-current-task' }),
      start('T002', 1),
      complete('T002'),
      start('T003', 2),
      complete('T003'),
      start('T004', 3),
    ];

    it('folds the halt, the recovery and the retry into the completed task', () => {
      const events = retriedRun();
      const sections = groupEventsIntoSections(events);

      expect(sections.map((section) => section.type)).toEqual([
        'completed-task',
        'completed-task',
        'active-task',
      ]);
      const t002 = requireSection(sections, 0, 'completed-task');
      expect(t002.summary.id).toBe('T002');
      expect(t002.summary.retries).toBe(1);
      expect(t002.startIndex).toBe(0);
      expect(t002.items).toEqual(events.slice(0, 8));
      expect(requireSection(sections, 1, 'completed-task').summary.id).toBe('T003');
      expect(requireSection(sections, 2, 'active-task').startIndex).toBe(10);
    });

    it('starts the running retry at its first attempt', () => {
      const events = retriedRun().slice(0, 7);
      const sections = groupEventsIntoSections(events);

      expect(sections).toHaveLength(1);
      const active = requireSection(sections, 0, 'active-task');
      expect(active.startIndex).toBe(0);
      expect(active.items).toEqual(events);
    });

    it('keeps a reset with no restart as a loose section', () => {
      const events = [start('T002', 1), at('task_reset', { taskId: 'T002' })];
      const sections = groupEventsIntoSections(events);

      expect(sections).toHaveLength(1);
      expect(requireSection(sections, 0, 'events').items).toEqual(events);
    });

    it('keeps the outcome of the recovery that reset the brief in its range', () => {
      const events = [
        start('T002', 1),
        at('recovery_prompted', { issueId: 'i1', taskId: 'T002' }),
        at('recovery_action_selected', { issueId: 'i1', action: 'retry-same-worker' }),
        at('task_reset', { taskId: 'T002' }),
        at('recovery_resolved', { issueId: 'i1', outcome: 'retry-current-task' }),
      ];
      const sections = groupEventsIntoSections(events);

      expect(sections).toHaveLength(1);
      expect(requireSection(sections, 0, 'events').items).toEqual(events);
    });

    it('keeps the outcome of the recovery that skipped the brief in its range', () => {
      const events = [
        start('T002', 1),
        at('recovery_prompted', { issueId: 'i1', taskId: 'T002' }),
        at('recovery_action_selected', { issueId: 'i1', action: 'skip-current-task' }),
        makeTaskSkipped({ taskId: taskId('T002'), title: 'T002' }),
        at('recovery_resolved', { issueId: 'i1', outcome: 'skipped-current-task' }),
      ];
      const sections = groupEventsIntoSections(events);

      expect(sections).toHaveLength(1);
      const skipped = requireSection(sections, 0, 'completed-task');
      expect(skipped.items).toEqual(events);
      expect(skipped.summary.method).toBe('skipped');
    });

    it('keeps the outcome of the recovery that skipped a brief that never started', () => {
      const events = [
        at('recovery_prompted', { issueId: 'i1', taskId: 'T002' }),
        at('recovery_action_selected', { issueId: 'i1', action: 'skip-current-task' }),
        makeTaskSkipped({ taskId: taskId('T002'), title: 'T002' }),
        at('recovery_resolved', { issueId: 'i1', outcome: 'skipped-current-task' }),
      ];
      const sections = groupEventsIntoSections(events);

      expect(sections).toHaveLength(1);
      expect(requireSection(sections, 0, 'completed-task').items).toEqual(events);
    });

    it('folds a run-level error between two tasks into the task that closed before it', () => {
      const runError = at('error', { message: 'run-level' });
      const events = [start('T001', 0), complete('T001'), runError, start('T002', 1)];
      const sections = groupEventsIntoSections(events);

      expect(sections.map((section) => section.type)).toEqual(['completed-task', 'active-task']);
      expect(requireSection(sections, 0, 'completed-task').items).toEqual(events.slice(0, 3));
      expect(requireSection(sections, 1, 'active-task').startIndex).toBe(3);
    });

    it('keeps attempts apart when another task ran between them', () => {
      const events = [
        start('T002', 1),
        at('task_reset', { taskId: 'T002' }),
        start('T003', 2),
        complete('T003'),
        start('T002', 1),
        complete('T002'),
      ];
      const sections = groupEventsIntoSections(events);

      expect(sections.map((section) => section.type)).toEqual([
        'events',
        'completed-task',
        'completed-task',
      ]);
      expect(requireSection(sections, 2, 'completed-task').startIndex).toBe(4);
    });

    it('starts a brief skipped before it started at its halt, after a settled brief', () => {
      const events = [
        start('T001', 0),
        at('recovery_prompted', { issueId: 'i1', taskId: 'T001' }),
        at('recovery_action_selected', { issueId: 'i1', action: 'skip-current-task' }),
        makeTaskSkipped({ taskId: taskId('T001'), title: 'T001' }),
        at('recovery_resolved', { issueId: 'i1', outcome: 'skipped-current-task' }),
        at('workflow_resumed'),
        at('recovery_prompted', { issueId: 'i2', taskId: 'T002' }),
        at('recovery_action_selected', { issueId: 'i2', action: 'skip-current-task' }),
        makeTaskSkipped({ taskId: taskId('T002'), title: 'T002' }),
        at('recovery_resolved', { issueId: 'i2', outcome: 'skipped-current-task' }),
      ];
      const sections = groupEventsIntoSections(events);

      expect(sections.map((section) => section.type)).toEqual(['completed-task', 'completed-task']);
      expect(requireSection(sections, 0, 'completed-task').items).toEqual(events.slice(0, 6));
      const t002 = requireSection(sections, 1, 'completed-task');
      expect(t002.summary.id).toBe('T002');
      expect(t002.startIndex).toBe(6);
      expect(t002.items).toEqual(events.slice(6));
    });
  });

  it('handles multiple completed tasks in sequence', () => {
    const events = [
      makeTaskStart({ taskId: taskId('T001'), index: 0 }),
      makeTaskComplete({ taskId: taskId('T001') }),
      makeTaskStart({ taskId: taskId('T002'), index: 1 }),
      makeTaskComplete({ taskId: taskId('T002') }),
    ];
    const sections = groupEventsIntoSections(events);
    expect(sections).toHaveLength(2);
    requireSection(sections, 0, 'completed-task');
    requireSection(sections, 1, 'completed-task');
  });

  it('interleaved: plan stage, task, review stage, task', () => {
    const events = [
      makePlannerText({ text: 'Start', phase: 'planning' }),
      makeTaskStart({ taskId: taskId('T001'), index: 0 }),
      makeTaskComplete({ taskId: taskId('T001') }),
      makePlannerText({ text: 'Middle', phase: 'final-review' }),
      { type: 'workflow_complete', phase: 'complete', review: 'passed' } as const,
      makeTaskStart({ taskId: taskId('T002'), index: 1 }),
      makeTaskComplete({ taskId: taskId('T002') }),
    ];
    const sections = groupEventsIntoSections(events);
    expect(sections).toHaveLength(4);
    expect(requireSection(sections, 0, 'settled-stage').summary.stage).toBe('plan');
    requireSection(sections, 1, 'completed-task');
    expect(requireSection(sections, 2, 'settled-stage').summary.stage).toBe('review');
    requireSection(sections, 3, 'completed-task');
  });

  // In a real run, rows no brief owned stayed above the live brief
  // for the rest of the run. A build row between briefs stays in that brief's retained body.
  describe('a build row no brief owns joins a brief', () => {
    const row = (type: string, phase: Phase, fields: Record<string, unknown> = {}) => ({
      type,
      ts: 1,
      phase,
      ...fields,
    });
    const start = (id: string, index: number) =>
      makeTaskStart({ taskId: taskId(id), title: id, index });
    const complete = (id: string) => makeTaskComplete({ taskId: taskId(id) });
    const suite = (status: 'running' | 'done', moment: string) =>
      row('full_suite', 'implementing', { status, stage: 'test', command: 'npm test', moment });

    it('joins the boundary rows to the brief that closed before them once the next brief starts', () => {
      const events = [
        start('T004', 3),
        complete('T004'),
        row('task_touched_not_suggested', 'implementing', { taskId: 'T004', files: ['a.md'] }),
        row('task_tokens', 'implementing', { taskId: 'T004' }),
        suite('running', 'boundary'),
        suite('done', 'boundary'),
        start('T005', 4),
      ];
      const sections = groupEventsIntoSections(events);

      expect(sections.map((section) => section.type)).toEqual(['completed-task', 'active-task']);
      expect(requireSection(sections, 0, 'completed-task').items).toEqual(events.slice(0, 6));
      const active = requireSection(sections, 1, 'active-task');
      expect(active.startIndex).toBe(6);
      expect(active.items).toEqual([events[6]]);
    });

    it('joins the run-level rows to the first brief and settles the planning rows as the plan stage', () => {
      const planning = [
        row('planner_text', 'planning', { text: 'The plan' }),
        row('plan_approved', 'reviewing-plan'),
      ];
      const runLevel = [
        row('tasks_planned', 'implementing', { tasks: [], total: 1 }),
        suite('running', 'base'),
        suite('done', 'base'),
        row('warning', 'implementing', {
          message: 'Ignoring changed files that could not be read: src/tmp.lock.',
        }),
      ];
      const events = [...planning, ...runLevel, start('T001', 0), complete('T001')];
      const sections = groupEventsIntoSections(events);

      expect(sections.map((section) => section.type)).toEqual(['settled-stage', 'completed-task']);
      expect(requireSection(sections, 0, 'settled-stage').items).toEqual(planning);
      const first = requireSection(sections, 1, 'completed-task');
      expect(first.startIndex).toBe(2);
      expect(first.items).toEqual(events.slice(2));
    });

    it('keeps the run-level rows beside the first brief while it runs', () => {
      const events = [
        row('tasks_planned', 'implementing', { tasks: [], total: 1 }),
        row('warning', 'implementing', {
          message: 'Ignoring changed files that could not be read: src/tmp.lock.',
        }),
        start('T001', 0),
      ];
      const sections = groupEventsIntoSections(events);

      expect(sections).toHaveLength(1);
      const active = requireSection(sections, 0, 'active-task');
      expect(active.startIndex).toBe(0);
      expect(active.items).toEqual(events);
    });

    it('keeps the rows after the last closed brief loose while no next brief has started', () => {
      const boundary = [suite('running', 'boundary'), suite('done', 'boundary')];
      const events = [start('T001', 0), complete('T001'), ...boundary];
      const sections = groupEventsIntoSections(events);

      expect(sections.map((section) => section.type)).toEqual(['completed-task', 'events']);
      expect(requireSection(sections, 1, 'events').items).toEqual(boundary);
    });

    it('joins a task-scope review fix to the next brief without a loose events section', () => {
      const events = [
        start('T001', 0),
        complete('T001'),
        row('review_fix_started', 'implementing', { cycle: 1, taskIds: ['T002'] }),
        start('T002', 1),
      ];
      const sections = groupEventsIntoSections(events);

      expect(sections.map((section) => section.type)).toEqual(['completed-task', 'active-task']);
      expect(requireSection(sections, 0, 'completed-task').items).toEqual(events.slice(0, 2));
      const active = requireSection(sections, 1, 'active-task');
      expect(active.startIndex).toBe(2);
      expect(active.items).toEqual(events.slice(2));
    });

    it('settles the final review between the last brief and a fix brief, its fix cycle with it', () => {
      const touched = row('task_touched_not_suggested', 'implementing', {
        taskId: 'T003',
        files: ['b.ts'],
      });
      const review = [
        row('warning', 'final-review', { message: 'Review packet written' }),
        row('planner_text', 'final-review', { text: 'Two blocking findings' }),
      ];
      const reentry = [
        row('review_fix_started', 'implementing', { cycle: 1, taskIds: ['T004'] }),
        row('tasks_planned', 'implementing', { tasks: [], total: 4 }),
      ];
      const events = [
        start('T003', 2),
        complete('T003'),
        touched,
        ...review,
        ...reentry,
        start('T004', 3),
      ];
      const sections = groupEventsIntoSections(events);

      expect(sections.map((section) => section.type)).toEqual([
        'completed-task',
        'settled-stage',
        'active-task',
      ]);
      expect(requireSection(sections, 0, 'completed-task').items).toEqual(events.slice(0, 3));
      expect(requireSection(sections, 1, 'settled-stage').items).toEqual(events.slice(3, 6));
      expect(requireSection(sections, 2, 'active-task').startIndex).toBe(6);
    });

    it("joins a consult before its brief starts to that brief's section", () => {
      const consult = row('consult_answered', 'implementing', { taskId: 'T009' });
      const userMessage = row('user_message', 'implementing', { text: 'Use redis' });
      const events = [
        start('T008', 7),
        complete('T008'),
        consult,
        userMessage,
        start('T009', 8),
        complete('T009'),
      ];
      const sections = groupEventsIntoSections(events);

      expect(sections.map((section) => section.type)).toEqual(['completed-task', 'completed-task']);
      const t008 = requireSection(sections, 0, 'completed-task');
      expect(t008.summary.id).toBe('T008');
      expect(t008.items).toEqual(events.slice(0, 2));
      const t009 = requireSection(sections, 1, 'completed-task');
      expect(t009.summary.id).toBe('T009');
      expect(t009.items).toEqual(events.slice(2));
      expect(t009.startIndex).toBe(2);
    });

    it('joins boundary rows to the earlier brief and a pre-start consult to the next brief', () => {
      const boundary = row('task_tokens', 'implementing', { taskId: 'T008' });
      const consult = row('consult_answered', 'implementing', { taskId: 'T009' });
      const userMessage = row('user_message', 'implementing', { text: 'Use redis' });
      const events = [
        start('T008', 7),
        complete('T008'),
        boundary,
        consult,
        userMessage,
        start('T009', 8),
        complete('T009'),
      ];
      const sections = groupEventsIntoSections(events);

      expect(sections.map((section) => section.type)).toEqual(['completed-task', 'completed-task']);
      const t008 = requireSection(sections, 0, 'completed-task');
      expect(t008.summary.id).toBe('T008');
      expect(t008.items).toEqual(events.slice(0, 3));
      const t009 = requireSection(sections, 1, 'completed-task');
      expect(t009.summary.id).toBe('T009');
      expect(t009.items).toEqual(events.slice(3));
      expect(t009.startIndex).toBe(3);
    });

    it("joins a pre-start consult to an active brief's section", () => {
      const consult = row('consult_answered', 'implementing', { taskId: 'T009' });
      const userMessage = row('user_message', 'implementing', { text: 'Use redis' });
      const events = [start('T008', 7), complete('T008'), consult, userMessage, start('T009', 8)];
      const sections = groupEventsIntoSections(events);

      expect(sections.map((section) => section.type)).toEqual(['completed-task', 'active-task']);
      expect(requireSection(sections, 0, 'completed-task').items).toEqual(events.slice(0, 2));
      const t009 = requireSection(sections, 1, 'active-task');
      expect(t009.items).toEqual(events.slice(2));
      expect(t009.startIndex).toBe(2);
    });

    // A partial reject at Apply reverts T001 and publishes only `run_rejected`, so the stopped T002
    // attempt never ends before T001 runs again in the same window.
    it('ends a stopped brief that never ended once another brief starts, so each row has one section', () => {
      const t002Activity = row('runner_call_activity', 'implementing', { taskId: 'T002' });
      const rejected = { type: 'run_rejected', ts: 1 };
      const resumed = row('workflow_resumed', 'implementing');
      const consult = row('consult_answered', 'implementing', { taskId: 'T001' });
      const events = [
        start('T001', 0),
        complete('T001'),
        start('T002', 1),
        t002Activity,
        row('turn_interrupted', 'implementing'),
        rejected,
        resumed,
        consult,
        start('T001', 0),
        complete('T001'),
        start('T002', 1),
      ];
      const sections = groupEventsIntoSections(events);

      expect(
        sections.flatMap((section) => section.items.map((_, i) => section.startIndex + i)),
      ).toEqual(events.map((_, i) => i));
      expect(sections.map((section) => section.type)).toEqual([
        'completed-task',
        'events',
        'events',
        'completed-task',
        'active-task',
      ]);
      expect(sections[1]?.items).toEqual(events.slice(2, 4));
      expect(sections[2]?.items).toEqual([events[4], rejected]);
      expect(requireSection(sections, 3, 'completed-task').items).toEqual(events.slice(6, 10));
    });
  });

  // In a real run, under `Completed · 9/9 briefs passed` the transcript painted
  // the first plan, its validation warning and two earlier pre-review cycles.
  // Each stage the run left settles in time order between the briefs; only the live stage is loose.
  describe('the stages a run left settle between its briefs', () => {
    const at = (type: string, phase: Phase, ts: number, fields: Record<string, unknown> = {}) => ({
      type,
      ts,
      phase,
      ...fields,
    });
    const start = (id: string, index: number) =>
      makeTaskStart({ taskId: taskId(id), title: id, index });
    const complete = (id: string) => makeTaskComplete({ taskId: taskId(id) });
    const suite = (ts: number, command: string, passed?: boolean) =>
      at('full_suite', 'final-review', ts, {
        status: passed === undefined ? 'running' : 'done',
        stage: command === 'npm test' ? 'test' : 'typecheck',
        command,
        moment: 'pre-review',
        ...(passed !== undefined && { passed, duration: 1000 }),
      });

    const plan = [
      at('workflow_started', 'planning', 1_000, { feature: 'Fix the red tests' }),
      at('user_message', 'planning', 1_000, { text: 'Fix the red tests' }),
      at('plan_compiled', 'planning', 5_000, {
        summary: 'Fix the red tests',
        briefs: 2,
        criteria: 1,
        changed: false,
        planPath: 'plan.md',
        tasksPath: 'tasks.md',
      }),
      at('warning', 'planning', 5_000, { message: 'The test stage does not take the pattern' }),
      at('plan_approved', 'reviewing-plan', 9_000),
    ];
    const runStart = [at('tasks_planned', 'implementing', 9_100, { tasks: [], total: 2 })];
    const review1 = [
      at('all_tasks_done', 'final-review', 20_000),
      suite(21_000, 'npm run typecheck', true),
      suite(30_000, 'npm test', false),
      at('checks_run', 'final-review', 31_000, {
        taskId: 'T001',
        results: [
          { id: 'K-a', status: 'fail' },
          { id: 'K-b', status: 'pass' },
        ],
      }),
      at('runner_call_activity', 'final-review', 40_000, { role: 'review', callId: 'review-1' }),
      at('review_fix_started', 'implementing', 50_000, { cycle: 1, taskIds: ['T003', 'T004'] }),
    ];
    const reentry1 = [at('tasks_planned', 'implementing', 50_001, { tasks: [], total: 4 })];
    const review2 = [
      suite(60_000, 'npm run typecheck', false),
      suite(70_000, 'npm test', false),
      at('review_fix_started', 'implementing', 75_000, { cycle: 2, taskIds: ['T005'] }),
    ];
    const review3 = [suite(80_000, 'npm run typecheck', true), suite(81_000, 'npm test')];
    const events = [
      ...plan,
      ...runStart,
      start('T001', 0),
      complete('T001'),
      start('T002', 1),
      complete('T002'),
      ...review1,
      ...reentry1,
      start('T003', 2),
      complete('T003'),
      start('T004', 3),
      complete('T004'),
      ...review2,
      start('T005', 4),
      complete('T005'),
      ...review3,
    ];

    it('reads Plan, the briefs, each review cycle and its fix briefs in time order, with the live cycle last', () => {
      const sections = groupEventsIntoSections(events);

      expect(
        sections.map((section) =>
          section.type === 'completed-task'
            ? section.summary.id
            : section.type === 'settled-stage'
              ? section.summary.stage
              : section.type,
        ),
      ).toEqual([
        'plan',
        'T001',
        'T002',
        'review',
        'T003',
        'T004',
        'review',
        'T005',
        'active-review',
      ]);
      expect(requireSection(sections, 8, 'active-review')).toMatchObject({
        items: review3,
        review: { scope: 'final', fixCyclesBefore: 2, rerunsBefore: 0 },
      });
    });

    it('settles the plan with its own rows only and names the run it planned', () => {
      const sections = groupEventsIntoSections(events);
      const planStage = requireSection(sections, 0, 'settled-stage');

      expect(planStage.items).toEqual(plan);
      expect(planStage.summary).toEqual({
        stage: 'plan',
        feature: 'Fix the red tests',
        duration: 8_000,
      });
      expect(requireSection(sections, 1, 'completed-task').startIndex).toBe(plan.length);
    });

    it('closes each review cycle on the fix cycle it started and counts the cycles', () => {
      const sections = groupEventsIntoSections(events);
      const first = requireSection(sections, 3, 'settled-stage');
      const second = requireSection(sections, 6, 'settled-stage');

      expect(first.items).toEqual(review1);
      expect(first.summary).toEqual({
        stage: 'review',
        scope: 'final',
        outcome: 'failed',
        fixCyclesBefore: 0,
        rerunsBefore: 0,
        failedCommands: ['npm test'],
        failedChecks: 1,
        fixes: ['T003', 'T004'],
        duration: 30_000,
      });
      expect(requireSection(sections, 4, 'completed-task').items[0]).toEqual(reentry1[0]);
      expect(second.items).toEqual(review2);
      expect(second.summary).toEqual({
        stage: 'review',
        scope: 'final',
        outcome: 'failed',
        fixCyclesBefore: 1,
        rerunsBefore: 0,
        failedCommands: ['npm run typecheck', 'npm test'],
        failedChecks: 0,
        fixes: ['T005'],
        duration: 16_000,
      });
    });

    it('settles a review that passed between two batches with no fix cycle', () => {
      const passed = [
        suite(20_000, 'npm test', true),
        at('workflow_complete', 'complete', 21_000, { review: 'passed' }),
      ];
      const sections = groupEventsIntoSections([
        start('T001', 0),
        complete('T001'),
        ...passed,
        start('T002', 1),
      ]);

      expect(requireSection(sections, 1, 'settled-stage').summary).toEqual({
        stage: 'review',
        scope: 'final',
        outcome: 'passed',
        fixCyclesBefore: 0,
        rerunsBefore: 0,
        failedCommands: [],
        failedChecks: 0,
        fixes: [],
        duration: 2_000,
      });
    });

    it('keeps the plan live while no brief has started', () => {
      const sections = groupEventsIntoSections([...plan, ...runStart]);

      expect(sections.map((section) => section.type)).toEqual(['events']);
    });

    it('deduplicates failed commands, counts every failed check and uses the last fix boundary', () => {
      const sections = groupEventsIntoSections([
        start('T001', 0),
        complete('T001'),
        suite(20_000, 'npm test', false),
        suite(21_000, 'npm test', false),
        at('checks_run', 'final-review', 22_000, { results: [{ status: 'fail' }] }),
        at('checks_run', 'final-review', 23_000, {
          results: [
            { status: 'pass' },
            { status: 'fail' },
            { status: 'fail' },
            { status: 'refused' },
            { status: 'not-runnable' },
          ],
        }),
        at('review_fix_started', 'implementing', 24_000, { taskIds: ['T002'] }),
        at('review_fix_started', 'implementing', 25_000, { taskIds: ['T003', 'T004'] }),
        start('T003', 2),
      ]);

      expect(requireSection(sections, 1, 'settled-stage').summary).toEqual({
        stage: 'review',
        scope: 'final',
        outcome: 'failed',
        fixCyclesBefore: 0,
        rerunsBefore: 0,
        failedCommands: ['npm test'],
        failedChecks: 3,
        fixes: ['T003', 'T004'],
        duration: 6_000,
      });
    });

    it('names only the pre-review commands as failed, not the red base re-run that marks them pre-existing', () => {
      const sections = groupEventsIntoSections([
        start('T001', 0),
        complete('T001'),
        suite(20_000, 'npm test', false),
        at('full_suite', 'final-review', 21_000, {
          status: 'done',
          stage: 'test',
          command: 'npx vitest run src/legacy.test.ts',
          moment: 'base',
          passed: false,
          duration: 500,
        }),
        at('review_fix_started', 'implementing', 22_000, { taskIds: ['T002'] }),
        start('T002', 1),
      ]);

      expect(requireSection(sections, 1, 'settled-stage').summary).toMatchObject({
        stage: 'review',
        scope: 'final',
        failedCommands: ['npm test'],
      });
    });

    it('counts a red reviewer check as a failed command, not its refused, skipped or base rows', () => {
      const check = (ts: number, id: string, fields: Record<string, unknown>) =>
        at('full_suite', 'final-review', ts, { id, moment: 'pre-review', ...fields });
      const sections = groupEventsIntoSections([
        start('T001', 0),
        complete('T001'),
        check(19_500, 'V1', { status: 'refused', command: 'npm run lint', detail: 'changed' }),
        check(20_000, 'V2', { status: 'done', command: 'npm run typecheck', passed: true }),
        check(20_500, 'V3', { status: 'done', command: 'npm test', passed: false }),
        check(21_000, 'V3', { status: 'done', command: 'npm test', moment: 'base', passed: false }),
        check(21_500, 'V4', { status: 'not-run', command: 'make test', detail: 'V3 failed' }),
        check(21_600, 'K1', {
          moment: 'plan',
          status: 'done',
          command: 'make check',
          passed: false,
        }),
        check(21_700, 'R1', {
          moment: 'plan',
          status: 'done',
          command: 'npm run tui-shots',
          scenario: 'workflow-x',
          passed: false,
        }),
        check(21_800, 'V5', { moment: 'brief', status: 'stopped', command: 'npm run test-ci' }),
        at('review_fix_started', 'implementing', 22_000, { taskIds: ['T002'] }),
        start('T002', 1),
      ]);

      expect(requireSection(sections, 1, 'settled-stage').summary).toMatchObject({
        stage: 'review',
        scope: 'final',
        failedCommands: ['npm test'],
        fixes: ['T002'],
      });
    });

    it('counts a red reviewer check whose split finds every failure pre-existing as no failed command, and ignores base rows beside the build', () => {
      const check = (ts: number, id: string, fields: Record<string, unknown>) =>
        at('full_suite', 'final-review', ts, { id, moment: 'pre-review', ...fields });
      const sections = groupEventsIntoSections([
        start('T001', 0),
        at('full_suite', 'implementing', 500, {
          id: 'V1',
          moment: 'base',
          status: 'running',
          command: 'npm test',
        }),
        complete('T001'),
        at('full_suite', 'final-review', 19_000, {
          id: 'V1',
          moment: 'base',
          status: 'done',
          command: 'npm test',
          passed: false,
          duration: 18_500,
        }),
        check(20_000, 'V1', {
          status: 'done',
          command: 'npm test',
          passed: false,
          duration: 1_000,
          newFailures: 0,
          preExisting: 2,
        }),
        check(21_000, 'V2', {
          status: 'done',
          command: 'make test',
          passed: false,
          duration: 1_000,
          newFailures: 0,
          preExisting: 0,
          notVerified: 1,
          detail: 'both runs timed out',
        }),
        at('review_fix_started', 'implementing', 23_000, { taskIds: ['T002'] }),
        start('T002', 1),
      ]);

      expect(requireSection(sections, 1, 'settled-stage').summary).toMatchObject({
        stage: 'review',
        scope: 'final',
        failedCommands: ['make test'],
        duration: 4_000,
      });
    });

    // Q2 review B3: a red whose every failure also fails at the run base counted as a failed command.
    it('counts a red whose every failure is pre-existing as no failed command, and a red not verified at the run base as one', () => {
      const check = (ts: number, id: string, fields: Record<string, unknown>) =>
        at('full_suite', 'final-review', ts, { id, moment: 'pre-review', ...fields });
      const sections = groupEventsIntoSections([
        start('T001', 0),
        complete('T001'),
        check(20_000, 'V1', { status: 'done', command: 'npm test', passed: false }),
        check(20_500, 'V1', {
          status: 'done',
          command: 'npm test',
          moment: 'base',
          passed: false,
          newFailures: 0,
          preExisting: 2,
        }),
        check(21_000, 'V2', { status: 'done', command: 'make test', passed: false }),
        check(21_500, 'V2', {
          status: 'done',
          command: 'make test',
          moment: 'base',
          passed: false,
          newFailures: 1,
          preExisting: 1,
        }),
        check(22_000, 'V3', { status: 'done', command: 'cargo test', passed: false }),
        check(22_500, 'V3', {
          status: 'done',
          command: 'cargo test',
          moment: 'base',
          passed: false,
          newFailures: 0,
          preExisting: 0,
          notVerified: 1,
          detail: 'both runs timed out',
        }),
        at('review_fix_started', 'implementing', 23_000, { taskIds: ['T002'] }),
        start('T002', 1),
      ]);

      expect(requireSection(sections, 1, 'settled-stage').summary).toMatchObject({
        stage: 'review',
        scope: 'final',
        failedCommands: ['make test', 'cargo test'],
      });
    });

    it('ignores untimed rows and uses zero duration when a stage has only one timestamp', () => {
      const sections = groupEventsIntoSections([
        { type: 'planner_text', phase: 'planning' } as const,
        at('warning', 'planning', 5_000),
        start('T001', 0),
      ]);

      expect(requireSection(sections, 0, 'settled-stage').summary).toEqual({
        stage: 'plan',
        feature: '',
        duration: 0,
      });
    });

    it('is the one predicate every consumer reads for a section the ledger owns', () => {
      const sections = groupEventsIntoSections(events);

      expect(sections.filter(isSettledSection).map((section) => section.startIndex)).toEqual(
        sections.slice(0, 8).map((section) => section.startIndex),
      );
      expect(isSettledSection(requireSection(sections, 8, 'active-review'))).toBe(false);
    });
  });

  describe('a final review after a pause before it', () => {
    const at = (ts: number, phase: Phase, type: string, fields: Record<string, unknown> = {}) => ({
      type,
      ts,
      phase,
      ...fields,
    });
    const parkedBeforeReview = (ts: number, cycle = 0) =>
      at(ts, 'implementing', 'turn_interrupted', {
        source: 'user',
        at: 'boundary',
        step: { kind: 'review', cycle },
      });
    const reviewStarted = (ts: number) =>
      at(ts, 'final-review', 'review_started', { scope: 'final', tool: 'codex' });
    const reviewCall = (ts: number, callId: string) =>
      makeRunnerCallStarted({ ts, phase: 'final-review', role: 'review', callId });
    const reviewerCheck = (ts: number, fields: Record<string, unknown> = {}) =>
      at(ts, 'final-review', 'full_suite', {
        status: 'running',
        id: 'V1',
        command: 'npm test',
        moment: 'pre-review',
        ...fields,
      });
    const cutReviewCall = (ts: number, callId: string) =>
      at(ts, 'final-review', 'runner_call_activity', {
        callId,
        role: 'review',
        activityId: `${callId}:terminal`,
        stage: 'aborted',
        kind: 'error',
        label: 'aborted runner_interrupted',
      });
    const midReviewStop = (ts: number, source: 'user' | 'watchdog' = 'user') =>
      at(ts, 'final-review', 'turn_interrupted', {
        source,
        at: 'mid-step',
        step: { kind: 'review', cycle: 0 },
      });
    const brief = [makeTaskStart({ ts: 1_000 }), makeTaskComplete({ ts: 2_000 })];
    const lastSection = (events: readonly SectionableEvent[]) =>
      groupEventsIntoSections([...events]).at(-1);

    const pauses = {
      'Pause after this brief or a seat save': [
        parkedBeforeReview(3_000),
        at(3_100, 'implementing', 'workflow_resumed', { inProcess: true }),
      ],
      'a Stop at the parked prompt and a continue in a new process': [
        parkedBeforeReview(3_000),
        at(3_050, 'implementing', 'workflow_cancelled', { reason: 'user' }),
        at(3_100, 'implementing', 'workflow_resumed'),
      ],
    };
    const runningReviews = {
      'a plan check runs': [reviewerCheck(4_000, { id: 'K1', moment: 'plan' })],
      'a reviewer check runs': [reviewStarted(4_000), reviewerCheck(5_000)],
      'a render runs': [reviewStarted(4_000), reviewerCheck(5_000, { scenario: 'workflow-x' })],
      'the review halts': [
        reviewStarted(4_000),
        reviewCall(4_002, 'verdict'),
        at(5_000, 'final-review', 'recovery_prompted', { reason: 'seat-down' }),
      ],
    };
    const states = Object.entries(pauses).flatMap(([pause, paused]) =>
      Object.entries(runningReviews).map(
        ([state, review]) => [state, pause, [...brief, ...paused, ...review]] as const,
      ),
    );

    it.each(states)('keeps the review running while %s after %s', (_state, _pause, events) => {
      expect(lastSection(events)).toMatchObject({
        type: 'active-review',
        review: { stage: 'review', scope: 'final', fixCyclesBefore: 0, rerunsBefore: 0 },
      });
    });

    // A reopen marks its replay's end when the run's process went away mid-step.
    const processWentAway = (ts: number) =>
      at(ts, 'idle', 'replay_complete', { totalEvents: 0, durationMs: 0, processWentAway: true });
    const stops = {
      'a Stop': [midReviewStop(9_000)],
      'an End run': [
        midReviewStop(9_000),
        at(9_000, 'final-review', 'workflow_cancelled', { reason: 'user_cancelled' }),
      ],
      'a process that went away': [processWentAway(9_000)],
    };
    const runningBeforeAHalt = Object.entries(runningReviews).filter(
      ([state]) => state !== 'the review halts',
    );
    const stoppedStates = Object.entries({ ...pauses, 'no pause': [] }).flatMap(([pause, paused]) =>
      runningBeforeAHalt.flatMap(([state, review]) =>
        Object.entries(stops).map(
          ([stop, ended]) =>
            [state, stop, pause, [...brief, ...paused, ...review, ...ended]] as const,
        ),
      ),
    );

    it.each(stoppedStates)(
      'reads the review stopped when %s and %s ends it after %s',
      (_state, _stop, _pause, events) => {
        expect(lastSection(events)).toMatchObject({
          type: 'settled-stage',
          summary: { stage: 'review', scope: 'final', outcome: 'stopped' },
        });
      },
    );

    it.each(runningBeforeAHalt)(
      'ends the review at its last mark when the process went away while %s',
      (state, review) => {
        const wentAway = lastSection([...brief, ...review, processWentAway(9_000)]);
        expect(wentAway).toMatchObject({
          summary: { outcome: 'stopped', duration: state === 'a plan check runs' ? 0 : 1_000 },
        });
        expect(wentAway).not.toHaveProperty('summary.endUnknown');
      },
    );

    it.each([
      ['Continue', at(65_000, 'final-review', 'workflow_resumed')],
      [
        'End run',
        at(65_000, 'final-review', 'workflow_cancelled', {
          reason: 'user_cancelled',
          atRestFrom: 65_000,
        }),
      ],
    ])('excludes queue reader updates from the stopped review duration on %s', (_action, end) => {
      const sections = groupEventsIntoSections([
        ...brief,
        reviewStarted(4_000),
        reviewerCheck(5_000),
        midReviewStop(6_000),
        at(64_000, 'final-review', 'queue_reader', { seat: 'review', timing: 'ends' }),
        end,
      ]);
      expect(sections).toContainEqual(
        expect.objectContaining({
          type: 'settled-stage',
          summary: expect.objectContaining({
            stage: 'review',
            outcome: 'stopped',
            duration: 2_000,
          }),
        }),
      );
    });

    it('starts the clock where the first plan check started once it finished', () => {
      const events = [
        ...brief,
        ...pauses['Pause after this brief or a seat save'],
        reviewerCheck(184_000, {
          id: 'K1',
          moment: 'plan',
          status: 'done',
          passed: true,
          duration: 180_000,
        }),
        reviewerCheck(184_100, { id: 'K2', moment: 'plan' }),
        midReviewStop(188_100),
      ];
      expect(lastSection(events)).toMatchObject({
        summary: { outcome: 'stopped', duration: 184_100 },
      });
    });

    it.each([
      [
        'a stop in a reviewer check',
        [reviewStarted(4_000), reviewerCheck(5_000), midReviewStop(6_000)],
        2_000,
      ],
      [
        'a process that went away in a plan check',
        [reviewerCheck(4_000, { id: 'K1', moment: 'plan' }), processWentAway(5_000)],
        0,
      ],
    ])('counts no time at rest when End run at rest follows %s', (_state, review, duration) => {
      const endedAtRest = at(3_606_000, 'final-review', 'workflow_cancelled', {
        reason: 'user_cancelled',
        atRestFrom: 3_606_000,
      });
      expect(lastSection([...brief, ...review, endedAtRest])).toMatchObject({
        summary: { outcome: 'stopped', duration },
      });
    });

    it('keeps the review running after a replay whose process did not go away', () => {
      const events = [
        ...brief,
        ...runningReviews['a plan check runs'],
        at(9_000, 'idle', 'replay_complete', { totalEvents: 0, durationMs: 0 }),
      ];
      expect(lastSection(events)).toMatchObject({ type: 'active-review' });
    });

    it('reads no review when a stop comes in the review phase before the review opened', () => {
      const sections = groupEventsIntoSections([
        ...brief,
        midReviewStop(3_000),
        makeTaskStart({ ts: 4_000, taskId: taskId('T002') }),
      ]);
      expect(sections.some((section) => section.type === 'settled-stage')).toBe(false);
    });

    it.each([
      ['pass', 'passed'],
      ['fail', 'failed'],
      ['no-verdict', 'no-verdict'],
    ] as const)('settles the review on its %s verdict after the pause', (verdict, outcome) => {
      const events = [
        ...brief,
        ...pauses['Pause after this brief or a seat save'],
        ...runningReviews['a reviewer check runs'],
        at(9_000, 'final-review', 'review_completed', {
          scope: 'final',
          tool: 'codex',
          verdict,
          duration: 5_000,
        }),
      ];
      expect(lastSection(events)).toMatchObject({
        type: 'settled-stage',
        summary: { stage: 'review', outcome },
      });
    });

    it.each([
      ['the cut review call', [cutReviewCall(6_000, 'verdict')]],
      ['a stop inside the review', [cutReviewCall(6_000, 'verdict'), midReviewStop(6_000)]],
      [
        'a stop that ends the run',
        [
          cutReviewCall(6_000, 'verdict'),
          midReviewStop(6_000),
          at(6_000, 'final-review', 'workflow_cancelled', { reason: 'user' }),
        ],
      ],
    ])('still reads stopped after %s during the review', (_mark, stop) => {
      const events = [
        ...brief,
        ...pauses['Pause after this brief or a seat save'],
        reviewStarted(4_000),
        reviewCall(4_002, 'verdict'),
        ...stop,
      ];
      expect(lastSection(events)).toMatchObject({
        type: 'settled-stage',
        summary: { stage: 'review', outcome: 'stopped', duration: 2_000 },
      });
    });

    it.each(['user', 'watchdog'] as const)(
      'runs again once a review call the %s cut continues in place',
      (source) => {
        const cut = [
          ...brief,
          reviewStarted(4_000),
          reviewCall(4_002, 'first'),
          cutReviewCall(6_000, 'first'),
          midReviewStop(6_001, source),
        ];
        expect(lastSection(cut)).toMatchObject({ summary: { outcome: 'stopped' } });
        const continued = [...cut, reviewCall(8_000, 'continued')];
        expect(lastSection(continued)).toMatchObject({ type: 'active-review' });
        expect(
          lastSection([
            ...continued,
            at(9_000, 'final-review', 'review_completed', {
              scope: 'final',
              tool: 'codex',
              verdict: 'pass',
              duration: 5_000,
            }),
          ]),
        ).toMatchObject({ type: 'settled-stage', summary: { outcome: 'passed' } });
      },
    );

    it('keeps the re-review of a fix cycle running after a pause on its last fix brief', () => {
      const events = [
        ...brief,
        reviewStarted(3_000),
        at(4_000, 'final-review', 'review_completed', {
          scope: 'final',
          tool: 'codex',
          verdict: 'fail',
          duration: 1_000,
        }),
        at(4_100, 'implementing', 'review_fix_started', { cycle: 1, taskIds: [taskId('T002')] }),
        makeTaskStart({ ts: 5_000, taskId: taskId('T002') }),
        makeTaskComplete({ ts: 6_000, taskId: taskId('T002') }),
        parkedBeforeReview(6_100, 1),
        at(6_200, 'implementing', 'workflow_resumed', { inProcess: true }),
        reviewStarted(7_000),
        reviewCall(7_002, 'verdict'),
      ];
      const sections = groupEventsIntoSections(events);
      expect(sections.map((section) => section.type)).toEqual([
        'completed-task',
        'settled-stage',
        'completed-task',
        'events',
        'active-review',
      ]);
      expect(sections[1]).toMatchObject({ summary: { outcome: 'failed' } });
      expect(sections[4]).toMatchObject({ review: { fixCyclesBefore: 1, rerunsBefore: 0 } });
    });

    it.each([
      [
        'a stop inside the brief',
        [
          at(1_500, 'implementing', 'turn_interrupted', {
            source: 'user',
            at: 'mid-step',
            step: { kind: 'brief', taskId: 'T001', attempt: 0 },
          }),
        ],
      ],
      [
        'a halt on the brief',
        [at(1_500, 'implementing', 'recovery_prompted', { taskId: taskId('T001') })],
      ],
    ])('keeps the review running after %s and a continue', (_cut, cut) => {
      const events = [
        makeTaskStart({ ts: 1_000 }),
        ...cut,
        at(1_600, 'implementing', 'workflow_resumed'),
        makeTaskStart({ ts: 1_700 }),
        makeTaskComplete({ ts: 2_000 }),
        reviewStarted(4_000),
        reviewCall(4_002, 'verdict'),
      ];
      const sections = groupEventsIntoSections(events);
      expect(sections.map((section) => section.type)).toEqual(['completed-task', 'active-review']);
      expect(sections[0]?.items).toContain(cut[0]);
    });

    // The live runs: a pause after the last brief (rU) and a seat save during it (rB2), with the
    // events of their logs fed in one prefix at a time.
    it.each(['review-after-pause', 'review-after-seat-save'])(
      'keeps the %s log review running until its verdict',
      (fixture) => {
        const events = readFileSync(
          join(import.meta.dirname, `../../../testing/fixtures/session-log/${fixture}.jsonl`),
          'utf8',
        )
          .split('\n')
          .filter((line) => line.trim() !== '')
          .map((line) => SessionLogEntrySchema.parse(JSON.parse(line)))
          .flatMap((entry) => {
            const event = entry.kind === 'event' ? engineEventFromLogEntry(entry) : null;
            return event === null ? [] : [event];
          });
        const started = events.findIndex((event) => event.type === 'review_started');
        const verdict = events.findIndex((event) => event.type === 'review_completed');
        expect(events.slice(0, started).some((event) => event.type === 'turn_interrupted')).toBe(
          true,
        );
        for (let count = started + 1; count <= verdict; count++) {
          expect(lastSection(events.slice(0, count))).toMatchObject({
            type: 'active-review',
            review: { scope: 'final' },
          });
        }
        expect(lastSection(events.slice(0, verdict + 1))).toMatchObject({
          type: 'settled-stage',
          summary: { stage: 'review', outcome: 'passed' },
        });
      },
    );
  });
});
