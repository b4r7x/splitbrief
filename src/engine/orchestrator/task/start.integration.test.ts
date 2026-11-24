import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeCommandHookEntry } from '#testing/helpers/factories/hook-entry.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import {
  makeImplState,
  makeImplStateWithMetadata as implementingState,
} from '#testing/helpers/factories/workflow-state.js';
import { makeBusRecorder } from '#testing/helpers/orchestrator-factories.js';
import {
  cleanupTaskProjects,
  makeTaskWorkflowContext as makeWorkflowContext,
} from '#testing/helpers/orchestrator-task-context.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { hashTaskBrief } from '../../../core/evidence/brief-hash.js';
import { markHooksConfigTrusted } from '../../../core/hooks/trust.js';
import { ensureSessionDir } from '../../../core/sessions/spec-files.js';
import { EngineEventSchema } from '../../events/schema.js';
import { createContinuationHolder } from '../continuation/holder.js';
import { runPreTaskHooksAndPublish } from './start.js';

const capture = vi.hoisted(() => ({
  snapshotFails: false,
  held: undefined as
    | { embeddedRepo: string; entered: () => void; release: Promise<void> }
    | undefined,
}));
vi.mock('../approval/file-snapshots/capture.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../approval/file-snapshots/capture.js')>();
  return {
    ...actual,
    getChangedFilesSnapshot: async (...args: Parameters<typeof actual.getChangedFilesSnapshot>) => {
      if (capture.snapshotFails) throw new Error('git status exited 128');
      if (capture.held !== undefined) {
        args[1]?.(capture.held.embeddedRepo);
        capture.held.entered();
        await capture.held.release;
      }
      return actual.getChangedFilesSnapshot(...args);
    },
  };
});

afterEach(() => {
  capture.snapshotFails = false;
  capture.held = undefined;
  cleanupTaskProjects();
});

describe('runPreTaskHooksAndPublish', () => {
  it('publishes the pre-task denial once on the brief that was skipped', async () => {
    const home = useTrustHome('pre-task-denial');
    try {
      await withTempDir('denied-brief', async (projectDir) => {
        const sessionId = 'denied';
        ensureSessionDir(projectDir, sessionId);
        const hooks = {
          pre_task: [
            makeCommandHookEntry({
              command: 'node',
              args: [
                '-e',
                'console.log(JSON.stringify({decision:"deny",message:"already covered"}))',
              ],
            }),
          ],
        };
        markHooksConfigTrusted(projectDir, hooks, 'loaded');
        const task = makeTask({ id: 'T002' });
        const { bus, events } = makeBusRecorder();
        const wctx = makeWorkflowContext({
          projectDir,
          sessionId,
          bus,
          config: makeConfig({ hooks }),
        });
        await runPreTaskHooksAndPublish({
          wctx,
          task,
          state: makeImplState([task]),
          index: 0,
          totalTasks: 1,
          setTrackedState: () => {},
        });
        expect(events.find((event) => event.type === 'task_skipped')).toMatchObject({
          taskId: task.id,
          reason: 'already covered',
        });
        expect(events.filter((event) => event.type === 'warning')).toEqual([]);
      });
    } finally {
      home.restore();
    }
  });

  it('records the identity of the implementer that starts the task and replays it', async () => {
    const task = makeTask({ id: 'T001' });
    const { bus, events } = makeBusRecorder();
    await runPreTaskHooksAndPublish({
      wctx: makeWorkflowContext({
        bus,
        config: makeConfig({
          implementer: { kind: 'cli', tool: 'codex', model: 'gpt-5', effort: 'high' },
        }),
      }),
      task,
      state: implementingState([task]),
      index: 0,
      totalTasks: 1,
      setTrackedState: vi.fn(),
    });
    const event = events.find((event) => event.type === 'task_started');
    expect(EngineEventSchema.parse(event)).toMatchObject({
      tool: 'codex',
      model: 'gpt-5',
      axes: ['high'],
      backendKind: 'cli',
    });
  });

  it('raises a snapshot-failed recovery when the task baseline cannot be captured', async () => {
    const task = makeTask({ id: 'T001' });
    const state = implementingState([task]);
    const { bus, events } = makeBusRecorder();
    const setTrackedState = vi.fn();
    capture.snapshotFails = true;

    const result = await runPreTaskHooksAndPublish({
      wctx: makeWorkflowContext({ bus }),
      task,
      state,
      index: 0,
      totalTasks: 1,
      setTrackedState,
    });

    expect(result.proceed).toBe(false);
    expect(result.state.pendingRecovery).toMatchObject({
      reason: 'snapshot-failed',
      taskId: 'T001',
      recommendedAction: 'retry-same-worker',
    });
    const failed = events.findIndex(
      (e) => e.type === 'error' && e.message.startsWith('Failed to capture task baseline'),
    );
    expect(failed).toBeGreaterThan(events.findIndex((e) => e.type === 'task_started'));
    expect(events.filter((e) => e.type === 'task_started')).toHaveLength(1);
  });

  // The run shows the brief as running when it dispatches the brief, after the capture.
  it('announces the brief after its task-start snapshot, then the embedded repositories it ignored', async () => {
    const task = makeTask({ id: 'T001' });
    const { bus, events } = makeBusRecorder();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    capture.held = {
      embeddedRepo: 'vendor/lib',
      entered: entered.resolve,
      release: release.promise,
    };

    const started = runPreTaskHooksAndPublish({
      wctx: makeWorkflowContext({ bus }),
      task,
      state: implementingState([task]),
      index: 0,
      totalTasks: 1,
      setTrackedState: vi.fn(),
    });
    await entered.promise;
    expect(events.map((e) => e.type)).not.toContain('task_started');
    expect(events.filter((e) => e.type === 'warning')).toEqual([]);

    release.resolve();
    expect((await started).proceed).toBe(true);
    const warned = events.findIndex(
      (e) => e.type === 'warning' && e.message === 'embedded repository vendor/lib ignored',
    );
    expect(warned).toBeGreaterThan(events.findIndex((e) => e.type === 'task_started'));
    expect(events.filter((e) => e.type === 'task_started')).toHaveLength(1);
  });

  it("announces the brief with its lineage's attempt number", async () => {
    const task = makeTask({ id: 'T001' });
    const state = {
      ...implementingState([task]),
      lineages: {
        T001: {
          attempts: 3,
          dispatchedRevision: {},
          consultRecords: [],
          replacedParents: [],
        },
      },
    };
    const { bus, events } = makeBusRecorder();

    await runPreTaskHooksAndPublish({
      wctx: makeWorkflowContext({ bus }),
      task,
      state,
      index: 0,
      totalTasks: 1,
      setTrackedState: vi.fn(),
    });

    const started = events.find((e) => e.type === 'task_started');
    expect(started).toMatchObject({ lineageAttempt: 4 });
    expect(started).not.toHaveProperty('attemptAllowance');
  });

  it('a resumed cut attempt keeps the task-start snapshot its brief began from', async () => {
    const task = makeTask({ id: 'T001' });
    const started = {
      head: 'abc123',
      files: ['src/before.ts'],
      dirtyFileContents: {},
      restoreFiles: ['src/written.ts'],
    };
    const state = {
      ...implementingState([task]),
      changedFilesBaseline: {
        head: 'abc123',
        runStartChangedFiles: [],
        fingerprints: {},
        activeTaskSnapshot: started,
      },
    };
    const continuation = createContinuationHolder({
      step: { kind: 'brief', taskId: task.id, attempt: state.attempt },
      keepWorkspace: true,
      briefFingerprint: hashTaskBrief([task]),
    });

    const result = await runPreTaskHooksAndPublish({
      wctx: makeWorkflowContext({ continuation }),
      task,
      state,
      index: 0,
      totalTasks: 1,
      setTrackedState: vi.fn(),
    });

    expect(result.proceed && result.taskStartSnapshot).toEqual(started);
  });
});
