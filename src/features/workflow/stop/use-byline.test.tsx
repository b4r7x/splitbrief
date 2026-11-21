import { Text } from 'ink';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import { makeSummary } from '#testing/helpers/factories/summary.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores, seedBriefs } from '#testing/helpers/stores.js';
import type { StepRef } from '../../../core/schemas/run-step.js';
import { taskId } from '../../../core/schemas/task.js';
import { routerStore } from '../../../stores/navigation/router.js';
import { addEvent } from '../../../stores/workflow/actions/event.js';
import { hydrateFromState } from '../../../stores/workflow/actions/hydrate.js';
import { lifecycleStore } from '../../../stores/workflow/lifecycle/state.js';
import { runViewStore } from '../../../stores/workflow/run-view.js';
import { stopStore } from '../../../stores/workflow/stop.js';
import {
  requestBoundaryPause,
  requestSeatChangeAtBoundary,
  spendSeatChange,
} from '../run-requests/boundary.js';
import { useStopByline } from './use-byline.js';

function Lead() {
  return (
    <Text>
      {useStopByline()
        ?.parts.map((part) => part.text)
        .join('') ?? 'none'}
    </Text>
  );
}

function LeadAndHint() {
  const byline = useStopByline();
  return (
    <Text>
      {byline === null
        ? 'none'
        : `${byline.parts.map((part) => part.text).join('')}|${byline.hint}`}
    </Text>
  );
}

/** Where a stopped run settles: at rest on its re-read record, parked with no brief named. */
function leadAfterStopAt(resumeAt: StepRef, kept: readonly string[] = []): string {
  routerStore.init({
    screen: 'workflow',
    run: makeRunRecord({
      status: {
        kind: 'open',
        stop: { kind: 'stopped', on: { kind: 'paused', at: 'mid-step' } },
        resumeAt,
      },
    }),
    execution: { kind: 'at-rest' },
  });
  runViewStore.__testReset({ stopKept: kept });
  stopStore.request('stop-now');
  stopStore.park('mid-brief', null, null);
  const ui = renderFeature(<Lead />);
  const lead = ui.lastFrame().trim();
  ui.unmount();
  return lead;
}

describe('useStopByline', () => {
  beforeEach(resetAllStores);
  afterEach(resetAllStores);

  it('names the gate a stop settled at from the run record, with no changes to keep', () => {
    expect(leadAfterStopAt({ kind: 'gate', gate: 'plan' })).toBe('Stopped at the plan');
  });

  it('names the brief the record says the stop cut, and the changes it kept', () => {
    expect(
      leadAfterStopAt({ kind: 'brief', taskId: taskId('T004'), attempt: 1 }, ['src/a.ts']),
    ).toBe('Stopped at T004 · Partial changes kept');
  });

  it('claims no kept changes for a cut brief the record says changed nothing', () => {
    expect(leadAfterStopAt({ kind: 'brief', taskId: taskId('T004'), attempt: 1 })).toBe(
      'Stopped at T004',
    );
  });

  it('names the step a boundary park after the last brief landed on', () => {
    runViewStore.__testReset({ phase: 'implementing', stopStep: { kind: 'apply' } });
    lifecycleStore.__testReset({ status: 'running' });
    seedBriefs({
      tasks: [{ id: 'T001', title: 'first', status: 'done' }],
      currentTask: 1,
      totalTasks: 1,
    });
    stopStore.request('pause-after-brief');
    stopStore.park('boundary', 'T001', null);
    const ui = renderFeature(<Lead />);

    expect(ui.lastFrame().trim()).toBe('Stopped at Apply · 1/1 briefs passed');
    ui.unmount();
  });

  it('says nothing once End run closed the run: the closed run speaks for itself', () => {
    routerStore.init({
      screen: 'workflow',
      run: makeRunRecord({
        status: { kind: 'closed', as: 'ended' },
        hydration: { kind: 'loaded', state: makeWorkflowState({ phase: 'reviewing-plan' }) },
        summary: makeSummary(),
      }),
      execution: { kind: 'at-rest' },
    });
    stopStore.request('end-run');
    stopStore.end();
    const ui = renderFeature(<Lead />);

    expect(ui.lastFrame().trim()).toBe('none');
    ui.unmount();
  });

  it('names the brief the pause outlived once the running brief has finished', () => {
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running' });
    seedBriefs({
      tasks: [
        { id: 'T001', title: 'first', status: 'done' },
        { id: 'T002', title: 'second', status: 'done' },
        { id: 'T003', title: 'third', status: 'done' },
      ],
      currentTask: 3,
      totalTasks: 3,
    });
    stopStore.request('pause-after-brief');
    const ui = renderFeature(<Lead />);

    expect(ui.lastFrame().trim()).toBe('Finishing T003');
    ui.unmount();
  });

  it('names the brief whose own check the pause waits on', () => {
    onTestFinished(() => {
      vi.useRealTimers();
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_783_958_460_000);
    runViewStore.__testReset({ phase: 'validating-task' });
    lifecycleStore.__testReset({ status: 'running' });
    seedBriefs({
      tasks: [{ id: 'T001', title: 'first', status: 'in_progress' }],
      currentTask: 1,
      totalTasks: 1,
    });
    stopStore.request('pause-after-brief');
    addEvent({
      type: 'task_validating',
      ts: Date.now(),
      phase: 'validating-task',
      taskId: taskId('T001'),
      check: { id: 'K2', command: 'npm test' },
    });
    const ui = renderFeature(<Lead />);

    expect(ui.lastFrame().trim()).toBe('T001 check K2 · npm test');
    ui.unmount();
  });

  it('a seat saved while the plan is made keeps the run status and names when it changes', () => {
    runViewStore.__testReset({ phase: 'planning' });
    lifecycleStore.__testReset({ status: 'running' });
    requestSeatChangeAtBoundary();
    const ui = renderFeature(<LeadAndHint />);

    expect(ui.lastFrame().trim()).toBe('|Seat changes after the next brief');
    ui.unmount();
  });

  it('a seat saved under a running brief names that brief and claims no finish', () => {
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running' });
    seedBriefs({
      tasks: [
        { id: 'T001', title: 'first', status: 'in_progress' },
        { id: 'T002', title: 'second', status: 'pending' },
      ],
      currentTask: 1,
      totalTasks: 2,
    });
    requestSeatChangeAtBoundary();
    const ui = renderFeature(<LeadAndHint />);

    expect(ui.lastFrame().trim()).toBe('|Seat changes after T001');
    ui.unmount();
  });

  it('drops the legend when the saved seats are the seats of the run again', async () => {
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running' });
    seedBriefs({
      tasks: [
        { id: 'T001', title: 'first', status: 'in_progress' },
        { id: 'T002', title: 'second', status: 'pending' },
      ],
      currentTask: 1,
      totalTasks: 2,
    });
    requestSeatChangeAtBoundary();
    const ui = renderFeature(<LeadAndHint />);
    expect(ui.lastFrame().trim()).toBe('|Seat changes after T001');

    spendSeatChange();

    await vi.waitFor(() => expect(ui.lastFrame().trim()).toBe('none'));
    ui.unmount();
  });

  it('a seat saved in the final review names the next review or fix brief, with no brief left', () => {
    runViewStore.__testReset({ phase: 'final-review' });
    lifecycleStore.__testReset({ status: 'running' });
    seedBriefs({
      tasks: [{ id: 'T001', title: 'first', status: 'done' }],
      currentTask: 1,
      totalTasks: 1,
    });
    requestSeatChangeAtBoundary();
    const ui = renderFeature(<LeadAndHint />);

    expect(ui.lastFrame().trim()).toBe('|Seat changes at the next review or fix brief');
    ui.unmount();
  });

  it.each([
    ['checkout', 'Stopping completion · Waiting for processes to exit'],
    ['worktree', 'Stopping Apply · Waiting for processes to exit'],
    ['staged-copy', 'Stopping Apply · Waiting for processes to exit'],
  ] as const)('a stop after the last brief of a REVIEW None run on a %s says %s', (kind, lead) => {
    hydrateFromState(
      makeWorkflowState({
        phase: 'final-review',
        workspace: { kind, path: '/tmp/run', base: { snapshotId: 'base', head: null } },
      }),
      true,
    );
    stopStore.__testReset({
      intent: 'stop-now',
      phase: 'terminating',
      requestedAt: Date.now(),
    });
    const ui = renderFeature(<Lead />);

    expect(ui.lastFrame().trim()).toBe(lead);
    ui.unmount();
  });

  it('the operator pause keeps its own words beside a seat change', () => {
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running' });
    seedBriefs({
      tasks: [{ id: 'T001', title: 'first', status: 'in_progress' }],
      currentTask: 1,
      totalTasks: 1,
    });
    requestBoundaryPause();
    requestSeatChangeAtBoundary();
    const ui = renderFeature(<LeadAndHint />);

    expect(ui.lastFrame().trim()).toBe('Finishing T001|Pause requested; no next brief will start');
    ui.unmount();
  });
});

it('uses the saved run byline after an in-process park hands the run to the at-rest screen', () => {
  resetAllStores();
  onTestFinished(resetAllStores);
  routerStore.init({
    screen: 'workflow',
    execution: { kind: 'at-rest' },
    run: makeRunRecord({
      status: {
        kind: 'open',
        stop: { kind: 'stopped', on: { kind: 'paused', at: 'boundary' } },
        resumeAt: { kind: 'brief', taskId: taskId('T002'), attempt: 0 },
      },
    }),
  });
  stopStore.request('pause-after-brief');
  stopStore.park('boundary', 'T001', null);
  const ui = renderFeature(<LeadAndHint />);
  onTestFinished(ui.unmount);
  expect(ui.lastFrame()).not.toContain('esc back to sessions');
});
