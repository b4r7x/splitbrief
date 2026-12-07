import { afterEach, describe, expect, it } from 'vitest';
import { execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplStateWithMetadata as implementingState } from '#testing/helpers/factories/workflow-state.js';
import {
  cleanupTaskProjects,
  setupTaskProject as setupProject,
} from '#testing/helpers/orchestrator-task-context.js';
import { getChangedFilesSnapshot } from './approval/file-snapshots/capture.js';
import { captureWorkspaceSnapshot } from './isolation/entry-snapshot.js';
import { changedDeclaredFiles, keptAtAttemptStart, keptBriefFiles } from './kept-work.js';
import { withAttemptRestoreScope } from './task/restore-scope.js';
import { briefKeptOutsideARun } from '#testing/helpers/brief-kept.js';
import { childProcessArgs } from '#testing/helpers/child-processes.js';
import type { SessionRef } from '../../core/types/session-ref.js';

afterEach(cleanupTaskProjects);

/** A start of the brief in `ref`'s checkout that records a write of `file`, then the write. */
async function startThatWrote(ref: SessionRef, file: string) {
  const start = await captureWorkspaceSnapshot(ref.projectDir, ref);
  start.restoreFiles = [file];
  writeFileSync(join(ref.projectDir, file), `export const changed = '${file}';\n`);
  return start;
}

describe('keptAtAttemptStart', () => {
  it('reads git status once for a brief with two replaced starts', async () => {
    const ref = setupProject({ 'src/a.ts': '', 'src/b.ts': '', 'src/c.ts': '' });
    const replacedStarts = [
      await startThatWrote(ref, 'src/a.ts'),
      await startThatWrote(ref, 'src/b.ts'),
    ];
    const taskStartSnapshot = await startThatWrote(ref, 'src/c.ts');
    const brief = { task: makeTask(), taskStartSnapshot, replacedStarts };

    const { result, args } = await childProcessArgs(() =>
      keptAtAttemptStart(ref.projectDir, brief, undefined, ref),
    );

    expect(result).toEqual({ kept: 3, afterPutBack: 3 });
    expect(args.filter((command) => command.includes('status'))).toHaveLength(1);
  });

  it('reads git status once for the replaced starts and the attempt together', async () => {
    const ref = setupProject({ 'src/a.ts': '', 'src/b.ts': '', 'src/c.ts': '' });
    const replacedStarts = [
      await startThatWrote(ref, 'src/a.ts'),
      await startThatWrote(ref, 'src/b.ts'),
    ];
    const taskStartSnapshot = await startThatWrote(ref, 'src/c.ts');
    const attempt = await startThatWrote(ref, 'src/d.ts');
    const brief = { task: makeTask(), taskStartSnapshot, replacedStarts };

    const { result, args } = await childProcessArgs(() =>
      keptAtAttemptStart(ref.projectDir, brief, attempt, ref),
    );

    expect(result).toEqual({ kept: 4, afterPutBack: 3 });
    expect(args.filter((command) => command.includes('status'))).toHaveLength(1);
  });

  it('reads the committed files once for starts on the head that HEAD moved from', async () => {
    const ref = setupProject({ 'src/a.ts': '', 'src/b.ts': '', 'src/c.ts': '' });
    const replacedStarts = [
      await startThatWrote(ref, 'src/a.ts'),
      await startThatWrote(ref, 'src/b.ts'),
    ];
    const taskStartSnapshot = await startThatWrote(ref, 'src/c.ts');
    execSync('git commit -qam briefs', { cwd: ref.projectDir, stdio: 'pipe' });
    const brief = { task: makeTask(), taskStartSnapshot, replacedStarts };

    const { result, args } = await childProcessArgs(() =>
      keptAtAttemptStart(ref.projectDir, brief, undefined, ref),
    );

    expect(result).toEqual({ kept: 3, afterPutBack: 3 });
    expect(args.filter((command) => command.includes('diff'))).toHaveLength(1);
  });
});

describe('keptBriefFiles', () => {
  it('keeps every file the brief wrote, its own files first, and no change it did not write', async () => {
    const { projectDir, sessionId } = setupProject({
      'src/main.ts': 'export const main = 0;\n',
      'src/extra.ts': 'export const extra = 0;\n',
    });
    const ref = { projectDir, sessionId };
    const task = makeTask({
      id: 'T001',
      action: 'modify',
      suggestedFiles: ['src/main.ts', 'src/extra.ts'],
      scope: { inBounds: ['src/main.ts', 'src/extra.ts'] },
    });
    const taskStart = await captureWorkspaceSnapshot(projectDir, ref);
    await withAttemptRestoreScope({
      ref,
      dir: projectDir,
      taskStartSnapshot: taskStart,
      kept: briefKeptOutsideARun(taskStart),
      run: async () => {
        writeFileSync(join(projectDir, 'src/helper.ts'), 'export const helper = 1;\n');
        writeFileSync(join(projectDir, 'src/main.ts'), 'export const main = 1;\n');
      },
    });
    writeFileSync(join(projectDir, 'src/extra.ts'), 'export const extra = 2;\n');
    const state = implementingState([task], {
      currentTaskIndex: 0,
      changedFilesBaseline: {
        head: taskStart.head,
        fingerprints: {},
        activeTaskSnapshot: taskStart,
      },
    });

    expect(
      await keptBriefFiles(projectDir, state, { kind: 'brief', taskId: task.id, attempt: 0 }, ref),
    ).toEqual(['src/main.ts', 'src/helper.ts']);
  });
});

describe('changedDeclaredFiles', () => {
  it('gives no list when the brief start cannot be compared with the code', async () => {
    const { projectDir } = setupProject({ 'src/main.ts': 'export const main = 0;\n' });
    const task = makeTask({ suggestedFiles: ['src/main.ts'] });
    const snapshot = {
      ...(await getChangedFilesSnapshot(projectDir)),
      head: '0123456789abcdef0123456789abcdef01234567',
    };
    writeFileSync(join(projectDir, 'src/main.ts'), 'export const main = 1;\n');
    expect(
      await changedDeclaredFiles(projectDir, task, snapshot, new Set<string>()),
    ).toBeUndefined();
  });
});
