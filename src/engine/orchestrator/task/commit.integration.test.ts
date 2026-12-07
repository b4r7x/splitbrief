import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { childProcessArgs } from '#testing/helpers/child-processes.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeCommitState } from '#testing/helpers/orchestrator-commit.js';
import { makeBusRecorder } from '#testing/helpers/orchestrator-factories.js';
import {
  cleanupTaskProjects,
  setupTaskProject,
} from '#testing/helpers/orchestrator-task-context.js';
import { messageReader } from '../../../core/queue/state.js';
import { resumeStep } from '../../../core/sessions/run/status.js';
import { loadState } from '../../../core/state/persistence.js';
import { followCommittedState } from '../state-ops/commit.js';
import { withLineage } from '../../../core/state/lineage.js';
import { captureWorkspaceSnapshot } from '../isolation/entry-snapshot.js';
import { validateCommitAndAdvance } from './commit.js';

afterEach(cleanupTaskProjects);

describe('validateCommitAndAdvance', () => {
  it.each(['task', 'end', 'none'] as const)(
    'a process exit at the first saved pass preserves the next step under %s review',
    async (cadence) => {
      const ref = setupTaskProject({});
      const task = makeTask({ id: 'T001' });
      const next = makeTask({ id: 'T002' });
      const exit = new Error('Process exited after the saved pass');
      onTestFinished(
        followCommittedState(ref, (head) => {
          if (head.tasks[0]?.status === 'done') throw exit;
        }),
      );

      await expect(
        validateCommitAndAdvance({
          ...ref,
          workspaceDir: ref.projectDir,
          task,
          state: makeCommitState({ tasks: [task, next] }),
          config: makeConfig({
            workflow: { review: cadence === 'end' ? 'end' : 'task' },
            ...(cadence === 'none' && { reviewer: 'none' }),
          }),
          bus: makeBusRecorder().bus,
          taskStartSnapshot: null,
          method: 'local',
          transitionType: 'VALIDATION_PASS',
          acceptance: { accepted: true },
        }),
      ).rejects.toBe(exit);

      const saved = loadState(ref);
      if (saved === null) throw new Error('Missing saved pass');
      const due = cadence === 'task';
      expect.soft(saved.pendingScheduledReview).toEqual(due ? { afterTaskId: task.id } : undefined);
      expect
        .soft(resumeStep(saved, cadence === 'none'))
        .toEqual(
          due ? { kind: 'review', cycle: 0 } : { kind: 'brief', taskId: next.id, attempt: 0 },
        );
      expect(messageReader(saved, cadence === 'none').seat).toBe(due ? 'review' : 'build');
    },
  );

  it('reads git status once for the lineage start and the brief start together', async () => {
    const ref = setupTaskProject({ 'src/a.ts': '', 'src/b.ts': '' });
    const task = makeTask({ id: 'T001', suggestedFiles: ['src/a.ts', 'src/b.ts'] });
    const lineageStart = await captureWorkspaceSnapshot(ref.projectDir, ref);
    writeFileSync(join(ref.projectDir, 'src/a.ts'), 'export const a = 1;\n');
    const taskStartSnapshot = await captureWorkspaceSnapshot(ref.projectDir, ref);
    writeFileSync(join(ref.projectDir, 'src/b.ts'), 'export const b = 1;\n');
    const state = withLineage(makeCommitState({ tasks: [task] }), task.id, (lineage) => ({
      ...lineage,
      startSnapshot: lineageStart,
    }));

    const { result, args } = await childProcessArgs(() =>
      validateCommitAndAdvance({
        task,
        acceptance: { accepted: true },
        projectDir: ref.projectDir,
        workspaceDir: ref.projectDir,
        sessionId: ref.sessionId,
        taskStartSnapshot,
        config: makeConfig(),
        state,
        bus: makeBusRecorder().bus,
        method: 'local',
        transitionType: 'VALIDATION_PASS',
      }),
    );

    expect(result).toMatchObject({ completed: true, bookedFiles: ['src/b.ts', 'src/a.ts'] });
    expect(args.filter((command) => command.includes('status'))).toHaveLength(1);
  });
});
