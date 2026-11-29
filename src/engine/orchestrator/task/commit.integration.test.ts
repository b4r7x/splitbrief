import { afterEach, describe, expect, it } from 'vitest';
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
import { withLineage } from '../../../core/state/lineage.js';
import { captureWorkspaceSnapshot } from '../isolation/entry-snapshot.js';
import { validateCommitAndAdvance } from './commit.js';

afterEach(cleanupTaskProjects);

describe('validateCommitAndAdvance', () => {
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
