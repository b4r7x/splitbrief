import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplStateWithMetadata as implementingState } from '#testing/helpers/factories/workflow-state.js';
import { makeBusRecorder, makeWorktreeIsolation } from '#testing/helpers/orchestrator-factories.js';
import {
  cleanupTaskProjects,
  makeTaskWorkflowContext as makeWorkflowContext,
  setupTaskProject,
} from '#testing/helpers/orchestrator-task-context.js';
import { readStopMenuInput, resetAllStores } from '#testing/helpers/stores.js';
import { hashTaskBrief } from '../../../core/evidence/brief-hash.js';
import { taskId } from '../../../core/schemas/task.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { addEvent } from '../../../stores/workflow/actions/event.js';
import { stopMenuFooter, stopMenuRows } from '../../../features/workflow/stop/options.js';
import { EngineEventSchema } from '../../events/schema.js';
import { createContinuationHolder } from '../continuation/holder.js';
import { captureWorkspaceSnapshot } from '../isolation/entry-snapshot.js';
import { withAttemptRestoreScope } from './restore-scope.js';
import { runPreTaskHooksAndPublish } from './start.js';
import { briefKeptOutsideARun } from '#testing/helpers/brief-kept.js';

afterEach(() => {
  resetAllStores();
  cleanupTaskProjects();
});

describe('a brief resumed in the worktree after a stop cut its first BUILD call', () => {
  it('promises on Stop now and in the title the file that a second Stop now keeps', {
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
    const stopped = makeWorktreeIsolation(ref);
    const first = await stopped.open({ config });
    const taskStartSnapshot = {
      ...(await captureWorkspaceSnapshot(first.projectDir, ref)),
      restoreFiles: [],
    };
    const brief = { task, taskStartSnapshot };
    const cut = await stopped.acquire({ role: 'implementer', config, brief });
    await withAttemptRestoreScope({
      ref,
      dir: cut.projectDir,
      taskStartSnapshot,
      kept: briefKeptOutsideARun(taskStartSnapshot),
      attemptSnapshot: cut.snapshot,
      run: async () => writeFileSync(join(cut.projectDir, 'src/a.ts'), 'written\n'),
    });
    await cut.retain?.();
    await stopped.dispose();
    const state: WorkflowState = {
      ...implementingState([task]),
      changedFilesBaseline: {
        head: taskStartSnapshot.head,
        runStartChangedFiles: [],
        fingerprints: {},
        activeTaskSnapshot: taskStartSnapshot,
      },
    };
    const continued = makeWorktreeIsolation(ref);
    const opened = await continued.open({ config });
    const { bus, events } = makeBusRecorder();

    await runPreTaskHooksAndPublish({
      wctx: makeWorkflowContext({
        ...ref,
        bus,
        isolation: continued,
        workspaceDir: opened.projectDir,
        continuation: createContinuationHolder({
          step: { kind: 'brief', taskId: task.id, attempt: state.attempt },
          keepWorkspace: true,
          briefFingerprint: hashTaskBrief([task]),
        }),
      }),
      task,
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
        { id: taskId('T001'), title: task.title, index: 0, file: 'src/a.ts', action: 'modify' },
      ],
      total: 1,
    });
    addEvent(EngineEventSchema.parse(events.find((event) => event.type === 'task_started')));
    const input = readStopMenuInput();
    const shown = {
      stopNow: stopMenuRows(input).find((row) => row.id === 'stop-now')?.consequence,
      title: stopMenuFooter(input),
    };
    const resumed = await continued.acquire({ role: 'implementer', config, brief, resume: true });
    await resumed.retain?.();

    expect(readFileSync(join(opened.projectDir, 'src/a.ts'), 'utf8')).toBe('written\n');
    expect(shown).toEqual({
      stopNow: 'stop execution; keep partial changes',
      title: 'Changes stay.',
    });
    await continued.dispose();
  });
});
