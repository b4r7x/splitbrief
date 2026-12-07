import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Check, Task } from '../../../core/schemas/task.js';
import type { ChangedFilesSnapshot } from '../../../core/schemas/workflow/changed-files.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { ensureSessionDir } from '../../../core/sessions/spec-files.js';
import { loadState } from '../../../core/state/persistence.js';
import { processError } from '../../../lib/process/errors.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import {
  makeBusRecorder,
  makeCallbacks,
  TEST_SINKS,
} from '#testing/helpers/orchestrator-factories.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { makeConfig } from '#testing/helpers/validation-fixtures.js';
import { getChangedFilesSnapshot } from '../approval/file-snapshots/capture.js';
import type { AttemptBrief } from '../isolation/types.js';
import { attemptBrief, keptAtAttemptStart, keptBriefFiles } from '../kept-work.js';
import { briefKeptCount, withAttemptRestoreScope } from '../task/restore-scope.js';
import { applyConsultAnswer } from './apply.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanupTempDir(dir);
});

const checks: Check[] = [{ id: 'K1', kind: 'cmd', value: 'node --version' }];

async function verifyAfterCheckWrite(attemptIsRetry: boolean) {
  const projectDir = createTempDir('verify-kept-count');
  dirs.push(projectDir);
  createTestGitRepo(projectDir, { 'src/greet.ts': 'export const greet = "base";\n' });
  const sessionId = 'sess-verify-kept-count';
  const ref = { projectDir, sessionId };
  ensureSessionDir(projectDir, sessionId);
  const task: Task = makeTask({ id: 'T001', status: 'in_progress', criteria: ['C1'], checks });
  const taskStartSnapshot: ChangedFilesSnapshot = {
    ...(await getChangedFilesSnapshot(projectDir)),
    restoreFiles: [],
  };
  const attempt: ChangedFilesSnapshot = attemptIsRetry
    ? { ...(await getChangedFilesSnapshot(projectDir)), restoreFiles: [] }
    : taskStartSnapshot;
  const state: WorkflowState = {
    ...makeImplState([task], {
      plan: {
        summary: 'Fix the greeting',
        decisions: [],
        criteria: [{ id: 'C1', text: 'The greeting is returned', checkIds: ['K1'] }],
        checks,
        validation: null,
      },
      currentTaskIndex: 0,
    }),
    phase: 'escalating',
    attempt: 1,
    changedFilesBaseline: {
      head: taskStartSnapshot.head,
      fingerprints: {},
      activeTaskSnapshot: taskStartSnapshot,
    },
  };
  saveState(ref, state);
  const { bus, events } = makeBusRecorder();
  const isolation = {
    keptAtBriefStart: async (brief: AttemptBrief) =>
      (await keptAtAttemptStart(projectDir, brief, undefined, ref))?.kept,
  };
  const countBefore = (
    await keptAtAttemptStart(
      projectDir,
      attemptBrief(state, task, taskStartSnapshot),
      undefined,
      ref,
    )
  )?.kept;
  await applyConsultAnswer(
    {
      projectDir,
      workspaceDir: projectDir,
      sessionId,
      bus,
      config: { ...makeConfig({}), workflow: { review: 'task', compactionFormat: 'auto' } },
      validator: { formatChangedFiles: vi.fn().mockResolvedValue(undefined) },
      callbacks: makeCallbacks().callbacks,
      sinks: TEST_SINKS,
      state,
      changedFiles: [],
      taskStartSnapshot,
      isolation,
      runCommand: async () => {
        writeFileSync(join(projectDir, 'src/greet.ts'), 'export const greet = "fixed";\n');
        throw processError.exitCode({ command: 'node', code: 1, stderr: 'check failed' });
      },
      onStateChange: () => {},
    },
    task,
    { answer: { diagnosis: 'May predate', action: 'verify', checkIds: ['K1'], reason: 'Run it' } },
    attempt,
  );
  const published = events.flatMap((event) =>
    event.type === 'task_writes_recorded' ? [event.briefKept] : [],
  );
  const saved = loadState(ref);
  const stays =
    saved === null
      ? []
      : await keptBriefFiles(
          projectDir,
          saved,
          { kind: 'brief', taskId: task.id, attempt: 2 },
          ref,
        );
  const laterScope = async (): Promise<number | undefined> => {
    if (saved === null) return undefined;
    await withAttemptRestoreScope({
      ref,
      dir: projectDir,
      taskStartSnapshot,
      kept: briefKeptCount({ bus, isolation }, saved, task, taskStartSnapshot),
      run: async () => {},
    });
    return events
      .flatMap((event) => (event.type === 'task_writes_recorded' ? [event.briefKept] : []))
      .at(-1);
  };
  return { countBefore, published, stays, laterScope };
}

describe('the kept count a consult verify publishes after its check rewrote a file', () => {
  it('counts the file the verify check rewrote when the verify runs on the brief start', async () => {
    const { countBefore, published, stays } = await verifyAfterCheckWrite(false);

    expect(countBefore).toBe(0);
    expect(stays).toEqual(['src/greet.ts']);
    expect(published.at(-1)).toBe(stays.length);
  });

  it('counts the file the verify check rewrote when the verify runs on a retry attempt', async () => {
    const { countBefore, published, stays } = await verifyAfterCheckWrite(true);

    expect(countBefore).toBe(0);
    expect(stays).toEqual(['src/greet.ts']);
    expect(published.at(-1)).toBe(stays.length);
  });

  it('counts the file the verify check rewrote in the next step of the brief after a verify on a retry attempt', async () => {
    const { stays, laterScope } = await verifyAfterCheckWrite(true);

    expect(stays).toEqual(['src/greet.ts']);
    expect(await laterScope()).toBe(stays.length);
  });
});
