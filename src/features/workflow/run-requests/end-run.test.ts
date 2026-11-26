import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import { RUN_CREW } from '#testing/helpers/factories/workflow-state.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { readRunRecord } from '../../../core/sessions/run/record-io.js';
import type { RunStatus } from '../../../core/sessions/run/status.js';
import { createInitialState } from '../../../core/state/machine.js';
import { routerStore } from '../../../stores/navigation/router.js';
import { configStore } from '../../../stores/project/config.js';
import { feedbackStore } from '../../../stores/ui/feedback.js';
import { overlayStore } from '../../../stores/ui/overlay.js';
import { clearAllHandlers, setCancelHandler } from './registry.js';
import { requestEndRun, rereadRunAtRest } from './end-run.js';
import { lifecycleStore } from '../../../stores/workflow/lifecycle/state.js';
import { runViewStore } from '../../../stores/workflow/run-view.js';
import { eventsStore } from '../../../stores/workflow/events/state.js';
import { type StopPhase, stopStore } from '../../../stores/workflow/stop.js';

describe('requestEndRun', () => {
  beforeEach(() => {
    clearAllHandlers();
    stopStore.__testReset();
    lifecycleStore.reset();
    eventsStore.reset();
    runViewStore.__testReset({ phase: 'planning' });
    lifecycleStore.__testReset({ status: 'running' });
  });

  afterEach(() => {
    clearAllHandlers();
    stopStore.__testReset();
  });

  it('cancels the run and records the intent', () => {
    const cancel = vi.fn();
    setCancelHandler(cancel);

    expect(requestEndRun()).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(lifecycleStore.get().cancelled).toBe(true);
    expect(stopStore.get().intent).toBe('end-run');
  });

  it('ends nothing at rest when the project folder exists and holds no saved state', () => {
    const projectDir = createTempDir('end-run-no-state');
    onTestFinished(() => {
      routerStore.init({ screen: 'home' });
      cleanupTempDir(projectDir);
    });
    feedbackStore.reset();
    routerStore.init({
      screen: 'workflow',
      run: makeRunRecord({ ref: { projectDir, sessionId: '2026-09-14-no-state' } }),
      execution: { kind: 'at-rest' },
    });

    expect(requestEndRun()).toBe(false);
    expect(feedbackStore.get().message).toBeNull();
    expect(stopStore.get().intent).toBe('none');
  });
});

describe('rereadRunAtRest', () => {
  let projectDir = '';

  beforeEach(() => {
    resetAllStores();
    projectDir = createTempDir('reread-run-at-rest');
    configStore.__testReset({ config: makeConfig(), projectDir });
  });

  afterEach(() => {
    resetAllStores();
    routerStore.init({ screen: 'home' });
    cleanupTempDir(projectDir);
  });

  function saveOpenRun(sessionId: string) {
    const ref = { projectDir, sessionId };
    const state = {
      ...createInitialState('add a word counter'),
      ...RUN_CREW,
      phase: 'planning' as const,
    };
    saveState(ref, state);
    const save = (saved: Partial<WorkflowState>) => saveState(ref, { ...state, ...saved });
    return { ref, save };
  }

  // The run loop handed the screen the record it settled on, and the reread reads the same record.
  it.each([
    {
      run: 'a run the stop of this screen ended',
      saved: { closed: { at: '2026-11-26T10:00:00.000Z', as: 'ended' } },
      status: { kind: 'closed', as: 'ended' },
      stop: () => {
        stopStore.request('end-run');
        stopStore.end();
      },
      sheet: 'stop-sheet',
      phase: 'ended',
    },
    {
      run: 'a run that completed with the sheet left open',
      saved: { phase: 'complete', reviewStatus: 'passed' },
      status: { kind: 'closed', as: 'complete' },
      stop: () => {},
      sheet: 'none',
      phase: 'idle',
    },
    {
      run: 'a run that became ready after its stop stood down',
      saved: {
        phase: 'complete',
        reviewStatus: 'passed',
        workspace: { kind: 'worktree', path: '/tmp/wt', base: { snapshotId: 'b', head: null } },
      },
      status: { kind: 'ready-to-apply', override: false },
      stop: () => {
        stopStore.request('pause-after-brief');
        stopStore.reset();
      },
      sheet: 'none',
      phase: 'idle',
    },
  ] satisfies ReadonlyArray<{
    run: string;
    saved: Partial<WorkflowState>;
    status: RunStatus;
    stop: () => void;
    sheet: 'stop-sheet' | 'none';
    phase: StopPhase;
  }>)('leaves the sheet $sheet over $run', async ({ saved, status, stop, sheet, phase }) => {
    const { ref, save } = saveOpenRun('settled-here');
    save(saved);
    routerStore.init({
      screen: 'workflow',
      run: readRunRecord(ref, false),
      execution: { kind: 'at-rest' },
    });
    stop();
    overlayStore.open('stop-sheet');

    await rereadRunAtRest(ref);

    const route = routerStore.get();
    expect(route.screen === 'workflow' && route.run.status).toEqual(status);
    expect(overlayStore.get().active).toBe(sheet);
    expect(stopStore.get().phase).toBe(phase);
  });

  it('drops the park and the sheet of a run that closed under the screen', async () => {
    const { ref, save } = saveOpenRun('ended-elsewhere');
    routerStore.init({
      screen: 'workflow',
      run: readRunRecord(ref, false),
      execution: { kind: 'at-rest' },
    });
    stopStore.request('stop-now');
    stopStore.park('mid-brief', null, null);
    overlayStore.open('stop-sheet');
    save({ closed: { at: '2026-11-26T10:00:00.000Z', as: 'ended' } });

    await rereadRunAtRest(ref);

    const route = routerStore.get();
    expect(route.screen === 'workflow' && route.run.status).toEqual({
      kind: 'closed',
      as: 'ended',
    });
    expect(overlayStore.get().active).toBe('none');
    expect(stopStore.get().phase).toBe('idle');
  });
});
