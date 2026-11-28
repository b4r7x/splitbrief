import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplStateWithMetadata as implementingState } from '#testing/helpers/factories/workflow-state.js';
import { makeBusRecorder, makeCheckoutIsolation } from '#testing/helpers/orchestrator-factories.js';
import {
  cleanupTaskProjects,
  makeTaskWorkflowContext as makeWorkflowContext,
  setupTaskProject,
} from '#testing/helpers/orchestrator-task-context.js';
import { readStopMenuInput, resetAllStores } from '#testing/helpers/stores.js';
import { taskId } from '../../../core/schemas/task.js';
import { transition } from '../../../core/state/machine.js';
import { addEvent } from '../../../stores/workflow/actions/event.js';
import { stopMenuRows } from '../../../features/workflow/stop/options.js';
import { EngineEventSchema } from '../../events/schema.js';
import { captureWorkspaceSnapshot } from '../isolation/entry-snapshot.js';
import { withAttemptRestoreScope } from './restore-scope.js';
import { runPreTaskHooksAndPublish } from './start.js';
import { briefKeptOutsideARun } from '#testing/helpers/brief-kept.js';

afterEach(() => {
  resetAllStores();
  cleanupTaskProjects();
});

describe('a brief that a consult rewrote, between its start and its first BUILD call', () => {
  it('still promises the changes its replaced attempt left on disk', {
    timeout: 60_000,
  }, async () => {
    const task = makeTask({
      id: 'T001',
      action: 'modify',
      suggestedFiles: ['src/a.ts'],
      scope: { inBounds: ['src/a.ts'] },
    });
    const ref = setupTaskProject({
      'README.md': '# test\n',
      'package.json': '{}\n',
      'src/a.ts': 'one\n',
    });
    const config = makeConfig();
    const isolation = makeCheckoutIsolation(ref);
    const opened = await isolation.open({ config });
    const taskStartSnapshot = {
      ...(await captureWorkspaceSnapshot(opened.projectDir, ref)),
      restoreFiles: [],
    };
    let state = transition(
      {
        ...implementingState([task]),
        changedFilesBaseline: {
          head: taskStartSnapshot.head,
          runStartChangedFiles: [],
          fingerprints: {},
          activeTaskSnapshot: taskStartSnapshot,
        },
      },
      { type: 'RECORD_DISPATCH', taskId: task.id },
    );
    const failed = await isolation.acquire({
      role: 'implementer',
      config,
      brief: { task, taskStartSnapshot },
    });
    await withAttemptRestoreScope({
      ref,
      dir: failed.projectDir,
      taskStartSnapshot,
      kept: briefKeptOutsideARun(taskStartSnapshot),
      attemptSnapshot: failed.snapshot,
      run: async () => writeFileSync(join(failed.projectDir, 'src/a.ts'), 'written\n'),
    });
    state = transition(state, {
      type: 'REPLACE_TASK',
      taskId: task.id,
      task: { ...task, title: 'Rewritten brief' },
    });
    const rewritten = state.tasks[0] ?? task;
    const { bus, events } = makeBusRecorder();

    await runPreTaskHooksAndPublish({
      wctx: makeWorkflowContext({ ...ref, bus, isolation, workspaceDir: opened.projectDir }),
      task: rewritten,
      state,
      index: 0,
      totalTasks: 1,
      setTrackedState: vi.fn(),
    });
    addEvent({
      type: 'tasks_planned',
      ts: 1,
      phase: 'implementing',
      tasks: [
        {
          id: taskId('T001'),
          title: 'Rewritten brief',
          index: 0,
          file: 'src/a.ts',
          action: 'modify',
        },
      ],
      total: 1,
    });
    addEvent(EngineEventSchema.parse(events.find((event) => event.type === 'task_started')));
    const endRun = stopMenuRows(readStopMenuInput()).find((row) => row.id === 'end-run');

    expect(readFileSync(join(opened.projectDir, 'src/a.ts'), 'utf8')).toBe('written\n');
    expect(endRun?.consequence).toBe('stop execution; close this run; keep changes');
    await isolation.dispose();
  });
});
