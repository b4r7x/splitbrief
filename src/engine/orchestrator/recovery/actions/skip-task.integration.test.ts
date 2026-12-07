import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeAttemptBrief } from '#testing/helpers/factories/attempt-brief.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { makeBusRecorder } from '#testing/helpers/orchestrator-factories.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { evidenceLedgerPath } from '../../../../core/evidence/ledger-storage.js';
import { sessionDir, STATE_FILE } from '../../../../core/paths.js';
import type { IsolationStrategy } from '../../../../core/schemas/enums.js';
import type { WorkflowState } from '../../../../core/schemas/workflow/state.js';
import { transition } from '../../../../core/state/machine.js';
import { loadState } from '../../../../core/state/persistence.js';
import type { SessionRef } from '../../../../core/types/session-ref.js';
import { createRunIsolation } from '../../isolation/create.js';
import { captureWorkspaceSnapshot } from '../../isolation/entry-snapshot.js';
import { ensureRunWorkspace } from '../../run/workspace.js';
import { withAttemptRestoreScope } from '../../task/restore-scope.js';
import { applyRecoveryAction } from './apply.js';
import { briefKeptOutsideARun } from '#testing/helpers/brief-kept.js';

const SESSION_ID = '2026-11-16-skip-moved-project';
const PARTIAL = 'partial.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanupTempDir(dir);
});

/**
 * The BUILD seat of T001 went down after a partial file, as in a real run: the brief started and
 * dispatched, the run kept its attempt, and the halt that it saved offers Skip.
 */
async function seatDownHalt(strategy: IsolationStrategy) {
  const root = createTempDir('skip-moved-project');
  dirs.push(root);
  const projectDir = join(realpathSync(root), 'project');
  mkdirSync(projectDir);
  createTestGitRepo(projectDir, { 'README.md': '# test\n', '.gitignore': 'node_modules/\n' });
  const ref = { projectDir, sessionId: SESSION_ID };
  const config = makeConfig();
  const task = makeTask({ id: 'T001', status: 'in_progress' });
  const isolation = createRunIsolation({ ...ref, strategy, onFallback: () => {} });
  const started = await ensureRunWorkspace(
    ref,
    { config, isolation, bus: makeBusRecorder().bus },
    makeImplState([task]),
    true,
  );
  const opened = await isolation.open({ config });
  const taskStart = await captureWorkspaceSnapshot(opened.projectDir, ref);
  const attempt = await isolation.acquire({
    role: 'implementer',
    config,
    brief: { ...makeAttemptBrief(), task },
  });
  await withAttemptRestoreScope({
    ref,
    dir: opened.projectDir,
    taskStartSnapshot: taskStart,
    kept: briefKeptOutsideARun(taskStart),
    attemptSnapshot: attempt.snapshot,
    run: async () =>
      writeFileSync(join(opened.projectDir, PARTIAL), 'export const partial = true;\n'),
  });
  await attempt.retain?.();
  await isolation.dispose();
  const dispatched = transition(
    {
      ...started,
      changedFilesBaseline: {
        head: null,
        fingerprints: {},
        activeTaskSnapshot: { ...taskStart, restoreFiles: [] },
      },
      pendingRecovery: makeRecoveryIssue({ reason: 'runner-usage-limit', phase: 'implementing' }),
    },
    { type: 'RECORD_DISPATCH', taskId: task.id },
  );
  // The brief's start names the attempt's write, as the restore scope of an attempt records it.
  const state = {
    ...dispatched,
    changedFilesBaseline: {
      head: null,
      fingerprints: {},
      activeTaskSnapshot: { ...taskStart, restoreFiles: [PARTIAL] },
    },
  };
  saveState(ref, state);
  return { ref, root, state, workspace: opened.projectDir };
}

/** The bytes of the state, the evidence ledger and the workspace record, by their project path. */
function runFiles(ref: SessionRef): Record<string, string | null> {
  const dir = sessionDir(ref.projectDir, ref.sessionId);
  return Object.fromEntries(
    [join(dir, STATE_FILE), evidenceLedgerPath(ref), join(dir, 'retained-workspace.json')].map(
      (path) => [
        relative(ref.projectDir, path),
        existsSync(path) ? readFileSync(path, 'utf8') : null,
      ],
    ),
  );
}

function skip(ref: SessionRef, state: WorkflowState) {
  return applyRecoveryAction({
    ...ref,
    state,
    action: 'skip-current-task',
    bus: makeBusRecorder().bus,
  });
}

it('removes a skipped staged-copy brief’s new file beside an ignored checkout log', async () => {
  const projectDir = realpathSync(createTempDir('skip-staged-copy-ignored-log'));
  dirs.push(projectDir);
  createTestGitRepo(projectDir, { '.gitignore': '*.log\n', 'README.md': '# Before BUILD\n' });
  mkdirSync(join(projectDir, 'cache'));
  writeFileSync(join(projectDir, 'cache/local.log'), 'checkout log\n');
  const ref = { projectDir, sessionId: 'skip-staged-copy-ignored-log' };
  const config = makeConfig();
  const task = makeTask({
    id: 'T001',
    status: 'in_progress',
    suggestedFiles: ['cache/feature.ts', 'README.md'],
  });
  const isolation = createRunIsolation({ ...ref, strategy: 'staged-copy', onFallback: () => {} });
  try {
    const started = await ensureRunWorkspace(
      ref,
      { config, isolation, bus: makeBusRecorder().bus },
      makeImplState([task, makeTask({ id: 'T002' })]),
      true,
    );
    const { projectDir: workspaceDir } = await isolation.open({ config });
    const taskStartSnapshot = await captureWorkspaceSnapshot(workspaceDir, ref);
    saveState(
      ref,
      transition(
        {
          ...started,
          changedFilesBaseline: {
            head: null,
            fingerprints: {},
            activeTaskSnapshot: taskStartSnapshot,
          },
        },
        { type: 'RECORD_DISPATCH', taskId: task.id },
      ),
    );
    const feature = join(workspaceDir, 'cache/feature.ts');
    await withAttemptRestoreScope({
      ref,
      dir: workspaceDir,
      taskStartSnapshot,
      kept: briefKeptOutsideARun(taskStartSnapshot),
      run: async () => {
        mkdirSync(join(workspaceDir, 'cache'), { recursive: true });
        writeFileSync(feature, 'export const partial = true;\n');
        writeFileSync(join(workspaceDir, 'README.md'), '# Partial BUILD\n');
      },
    });
    const dispatched = loadState(ref);
    if (dispatched === null) throw new Error('Missing run state');
    const halted = {
      ...dispatched,
      pendingRecovery: makeRecoveryIssue({ reason: 'runner-usage-limit', phase: 'implementing' }),
    };
    saveState(ref, halted);

    expect(await skip(ref, halted)).toMatchObject({ ok: true, status: 'skipped-current-task' });
    expect(readFileSync(join(workspaceDir, 'README.md'), 'utf8')).toBe('# Before BUILD\n');
    expect(readFileSync(join(projectDir, 'cache/local.log'), 'utf8')).toBe('checkout log\n');
    expect(existsSync(feature), 'cache/feature.ts still exists after Skip').toBe(false);
  } finally {
    await isolation.dispose();
  }
});

/** T001 starts in the run workspace with `before` written into it, then writes in `build`. */
async function skipAfterBuild(input: {
  strategy: IsolationStrategy;
  name: string;
  files: Record<string, string>;
  before: (workspaceDir: string) => void;
  build: (workspaceDir: string) => void;
}) {
  const projectDir = realpathSync(createTempDir(input.name));
  dirs.push(projectDir);
  createTestGitRepo(projectDir, input.files);
  const ref = { projectDir, sessionId: input.name };
  const config = makeConfig();
  const task = makeTask({ id: 'T001', status: 'in_progress', suggestedFiles: ['README.md'] });
  const isolation = createRunIsolation({ ...ref, strategy: input.strategy, onFallback: () => {} });
  try {
    const started = await ensureRunWorkspace(
      ref,
      { config, isolation, bus: makeBusRecorder().bus },
      makeImplState([task, makeTask({ id: 'T002' })]),
      true,
    );
    const { projectDir: workspaceDir } = await isolation.open({ config });
    input.before(workspaceDir);
    const taskStartSnapshot = await captureWorkspaceSnapshot(workspaceDir, ref);
    saveState(
      ref,
      transition(
        {
          ...started,
          changedFilesBaseline: {
            head: null,
            fingerprints: {},
            activeTaskSnapshot: taskStartSnapshot,
          },
        },
        { type: 'RECORD_DISPATCH', taskId: task.id },
      ),
    );
    await withAttemptRestoreScope({
      ref,
      dir: workspaceDir,
      taskStartSnapshot,
      kept: briefKeptOutsideARun(taskStartSnapshot),
      run: async () => input.build(workspaceDir),
    });
    const dispatched = loadState(ref);
    if (dispatched === null) throw new Error('Missing run state');
    const halted = {
      ...dispatched,
      pendingRecovery: makeRecoveryIssue({ reason: 'runner-usage-limit', phase: 'implementing' }),
    };
    saveState(ref, halted);
    expect(await skip(ref, halted)).toMatchObject({ ok: true, status: 'skipped-current-task' });
    return workspaceDir;
  } finally {
    await isolation.dispose();
  }
}

it.each([
  { strategy: 'worktree', run: 'a worktree' },
  { strategy: 'none', run: 'an in-place' },
] as const)('removes $run brief’s new file beside an ignored log on Skip', async ({ strategy }) => {
  const workspaceDir = await skipAfterBuild({
    strategy,
    name: `skip-${strategy}-ignored-log`,
    files: { '.gitignore': '*.log\n', 'README.md': '# Before BUILD\n' },
    before: (workspaceDir) => {
      mkdirSync(join(workspaceDir, 'cache'));
      writeFileSync(join(workspaceDir, 'cache/local.log'), 'earlier log\n');
    },
    build: (workspaceDir) => {
      writeFileSync(join(workspaceDir, 'cache/feature.ts'), 'export const partial = true;\n');
      writeFileSync(join(workspaceDir, 'README.md'), '# Partial BUILD\n');
    },
  });

  expect(readFileSync(join(workspaceDir, 'README.md'), 'utf8')).toBe('# Before BUILD\n');
  expect(readFileSync(join(workspaceDir, 'cache/local.log'), 'utf8')).toBe('earlier log\n');
  expect(
    existsSync(join(workspaceDir, 'cache/feature.ts')),
    'cache/feature.ts still exists after Skip',
  ).toBe(false);
});

it('keeps a staged-copy file that the skipped brief only revealed by dropping its ignore rule', async () => {
  let gitignore = '';
  const workspaceDir = await skipAfterBuild({
    strategy: 'staged-copy',
    name: 'skip-staged-copy-revealed-notes',
    files: { '.gitignore': 'notes/\n', 'README.md': '# Before BUILD\n' },
    before: (workspaceDir) => {
      gitignore = readFileSync(join(workspaceDir, '.gitignore'), 'utf8');
      mkdirSync(join(workspaceDir, 'notes'));
      writeFileSync(join(workspaceDir, 'notes/draft.txt'), 'earlier BUILD notes\n');
    },
    build: (workspaceDir) => {
      writeFileSync(join(workspaceDir, '.gitignore'), '');
      writeFileSync(join(workspaceDir, 'README.md'), '# Partial BUILD\n');
    },
  });

  expect(readFileSync(join(workspaceDir, 'README.md'), 'utf8')).toBe('# Before BUILD\n');
  expect(readFileSync(join(workspaceDir, '.gitignore'), 'utf8')).toBe(gitignore);
  expect(readFileSync(join(workspaceDir, 'notes/draft.txt'), 'utf8')).toBe('earlier BUILD notes\n');
});

describe('a recovery Skip after the project folder moved', () => {
  it.each([
    { strategy: 'staged-copy', run: 'a staged-copy run' },
    { strategy: 'worktree', run: 'a worktree run' },
    { strategy: 'none', run: 'an in-place run' },
  ] as const)(
    'refuses $run with the folder that the run started in and writes no file, and the same Skip works after the move back',
    async ({ strategy }) => {
      const { ref, root, state, workspace } = await seatDownHalt(strategy);
      expect(state.lineages?.T001?.startSnapshot).toBeDefined();
      const moved = { ...ref, projectDir: join(root, 'moved') };
      renameSync(ref.projectDir, moved.projectDir);
      symlinkSync(moved.projectDir, ref.projectDir);
      const partial = readFileSync(join(workspace, PARTIAL));
      const before = runFiles(moved);

      const refused = await skip(moved, state);

      expect(refused).toMatchObject({
        ok: false,
        code: 'isolation-project-moved',
        message: `This run started in ${ref.projectDir}. Move the project back to that folder and start SPLITBRIEF there to continue the run, or end the run.`,
      });
      expect(runFiles(moved)).toEqual(before);

      expect(refused.state.pendingRecovery).toEqual(state.pendingRecovery);
      expect(readFileSync(join(workspace, PARTIAL))).toEqual(partial);

      unlinkSync(ref.projectDir);
      renameSync(moved.projectDir, ref.projectDir);
      const skipped = await skip(ref, state);

      expect(skipped).toMatchObject({
        ok: true,
        status: 'closed',
        state: { closed: { as: 'ended' } },
      });
      expect(skipped.state.tasks.map((task) => task.status)).toEqual(['skipped']);
      expect(existsSync(join(workspace, PARTIAL))).toBe(false);
    },
  );

  it('keeps recovery pending if the checkout moves after the last Skip was saved', async () => {
    const { ref, root, state } = await seatDownHalt('none');
    const task = state.tasks[0];
    if (!task) throw new Error('Expected the halted brief');
    const applying = transition(state, {
      type: 'MARK_RECOVERY_APPLYING',
      action: 'skip-current-task',
    });
    const saved = transition(applying, { type: 'SKIP_TASK', taskId: task.id });
    saveState(ref, saved);
    const moved = { ...ref, projectDir: join(root, 'moved') };
    renameSync(ref.projectDir, moved.projectDir);
    symlinkSync(moved.projectDir, ref.projectDir);
    const before = runFiles(moved);

    expect(await skip(moved, saved)).toMatchObject({ ok: false, code: 'isolation-project-moved' });
    expect(runFiles(moved)).toEqual(before);
  });

  it('stops on a workspace record that cannot be verified before it writes a file or takes a file back', async () => {
    const { ref, state, workspace } = await seatDownHalt('staged-copy');
    writeFileSync(join(sessionDir(ref.projectDir, ref.sessionId), 'retained-workspace.json'), '{');
    const before = runFiles(ref);

    await expect(skip(ref, state)).rejects.toMatchObject({
      kind: 'isolation-retention-unavailable',
    });

    expect(runFiles(ref)).toEqual(before);
    expect(existsSync(join(workspace, PARTIAL))).toBe(true);
  });
});

it('Skip removes a new file beside an existing file in a newly visible directory', async () => {
  const workspaceDir = await skipAfterBuild({
    strategy: 'staged-copy',
    name: 'skip-newly-visible-directory',
    files: { '.gitignore': 'node_modules/\n', 'README.md': '# Before BUILD\n' },
    before: (dir) => {
      writeFileSync(join(dir, '.gitignore'), 'notes/\n');
      mkdirSync(join(dir, 'notes'));
      writeFileSync(join(dir, 'notes/earlier.txt'), 'earlier notes\n');
    },
    build: (dir) => {
      writeFileSync(join(dir, '.gitignore'), '');
      writeFileSync(join(dir, 'notes/new.txt'), 'partial brief output\n');
    },
  });

  expect(readFileSync(join(workspaceDir, '.gitignore'), 'utf8')).toContain('notes/');
  expect(readFileSync(join(workspaceDir, 'notes/earlier.txt'), 'utf8')).toBe('earlier notes\n');
  expect(existsSync(join(workspaceDir, 'notes/new.txt'))).toBe(false);
});
