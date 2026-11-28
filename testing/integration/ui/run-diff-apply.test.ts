import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { makeNoValidationConfig } from '#testing/helpers/factories/config.js';
import { makeWorkflowState, RUN_CREW } from '#testing/helpers/factories/workflow-state.js';
import { transition } from '../../../src/core/state/machine.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import {
  captureWorkspaceSnapshot,
  restoreWorkspaceFiles,
} from '../../../src/engine/orchestrator/isolation/entry-snapshot.js';
import { lineageAnchorAction } from '../../../src/engine/orchestrator/task/refresh-code.js';
import { withAttemptRestoreScope } from '../../../src/engine/orchestrator/task/restore-scope.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { makeBusRecorder } from '#testing/helpers/orchestrator-factories.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { readRunRecord } from '../../../src/core/sessions/run/record-io.js';
import { beginCheckoutWriter } from '../../../src/engine/checkout-writers.js';
import { runApplyAtRest } from '../../../src/engine/orchestrator/apply/at-rest.js';
import { createRunIsolation } from '../../../src/engine/orchestrator/isolation/create.js';
import { reserveWorkspaceSeed } from '../../../src/engine/orchestrator/isolation/seed.js';
import { ensureRunWorkspace } from '../../../src/engine/orchestrator/run/workspace.js';
import { showRunDiff } from '../../../src/features/workflow/result/show-diff.js';
import { feedbackStore } from '../../../src/stores/ui/feedback.js';
import { briefKeptOutsideARun } from '#testing/helpers/brief-kept.js';

afterEach(() => {
  vi.unstubAllEnvs();
  feedbackStore.reset();
});

it.each(['worktree', 'staged-copy'] as const)(
  'shows the files Apply writes after a %s run removes an ignore rule in its workspace',
  async (strategy) => {
    await withTempDir('run-diff-apply', async (dir) => {
      const projectDir = realpathSync(dir);
      const ref = { projectDir, sessionId: 'run-diff-apply' };
      createTestGitRepo(projectDir, {
        '.gitignore': '.splitbrief/\nnew.txt\n',
        'base.txt': 'before\n',
      });
      if (strategy === 'staged-copy') {
        const writer = beginCheckoutWriter({ projectDir, sessionId: 'checkout-build' });
        try {
          await reserveWorkspaceSeed(ref, strategy);
        } finally {
          writer.finish();
        }
      }
      const config = makeNoValidationConfig();
      const { bus } = makeBusRecorder();
      const isolation = createRunIsolation({ ...ref, strategy, onFallback: () => {} });
      try {
        const state = await ensureRunWorkspace(
          ref,
          { config, isolation, bus },
          makeWorkflowState({ ...RUN_CREW, phase: 'complete', reviewStatus: 'passed' }),
          true,
        );
        const { workspace } = state;
        expect(workspace).toMatchObject({
          kind: strategy,
          base: { head: expect.stringMatching(/^[0-9a-f]{40}$/) },
        });
        if (workspace === undefined) throw new Error('Missing run workspace');
        writeFileSync(join(workspace.path, '.gitignore'), '.splitbrief/\n');
        writeFileSync(join(workspace.path, 'base.txt'), 'after\n');
        writeFileSync(join(workspace.path, 'new.txt'), 'new from BUILD\n');

        const record = readRunRecord(ref, true);
        expect(record.status).toMatchObject({ kind: 'ready-to-apply' });
        vi.stubEnv('VISUAL', 'cursor');
        let patch = '';
        await showRunDiff(record, (_command, args) => {
          const patchPath = args.at(-1);
          if (patchPath === undefined) throw new Error('Missing patch path');
          patch = readFileSync(patchPath, 'utf8');
          const editor = new EventEmitter();
          queueMicrotask(() => editor.emit('close', 0, null));
          return editor;
        });

        const applied = await runApplyAtRest({ wctx: { ...ref, bus }, state, reviewNone: true });
        expect(applied).toMatchObject({
          outcome: 'applied',
          files: ['.gitignore', 'base.txt', 'new.txt'],
        });
        expect(readFileSync(join(projectDir, 'new.txt'), 'utf8')).toBe('new from BUILD\n');
        expect(patch.match(/^diff --git .+$/gm)).toEqual([
          'diff --git a/.gitignore b/.gitignore',
          'diff --git a/base.txt b/base.txt',
          'diff --git a/new.txt b/new.txt',
        ]);
      } finally {
        await isolation.dispose();
      }
    });
  },
);

/**
 * A run of `strategy` (pinned: another run writes the checkout while it opens) whose BUILD edits
 * `base.txt` and then does `build` in its workspace. Returns the patch paths, Apply's result and the
 * checkout's `notes.txt`.
 */
async function diffThenApply(input: {
  strategy: 'worktree' | 'staged-copy';
  pinned: boolean;
  files: Record<string, string>;
  untracked?: Record<string, string>;
  build: (workspaceDir: string) => void;
  checkoutEdit?: string | undefined;
}) {
  return withTempDir('run-diff-apply-ignored', async (dir) => {
    const projectDir = realpathSync(dir);
    const ref = { projectDir, sessionId: 'run-diff-apply-ignored' };
    createTestGitRepo(projectDir, { 'base.txt': 'before\n', ...input.files });
    for (const [path, text] of Object.entries(input.untracked ?? {})) {
      mkdirSync(dirname(join(projectDir, path)), { recursive: true });
      writeFileSync(join(projectDir, path), text);
    }
    if (input.pinned) {
      const writer = beginCheckoutWriter({ projectDir, sessionId: 'checkout-build' });
      try {
        await reserveWorkspaceSeed(ref, input.strategy);
      } finally {
        writer.finish();
      }
    }
    const config = makeNoValidationConfig();
    const { bus } = makeBusRecorder();
    const isolation = createRunIsolation({
      ...ref,
      strategy: input.strategy,
      onFallback: () => {},
    });
    try {
      const state = await ensureRunWorkspace(
        ref,
        { config, isolation, bus },
        makeWorkflowState({ ...RUN_CREW, phase: 'complete', reviewStatus: 'passed' }),
        true,
      );
      const { workspace } = state;
      if (workspace === undefined) throw new Error('Missing run workspace');
      expect(workspace.base.head === null).toBe(input.strategy === 'staged-copy' && !input.pinned);
      writeFileSync(join(workspace.path, 'base.txt'), 'after\n');
      input.build(workspace.path);

      vi.stubEnv('VISUAL', 'cursor');
      let patch = '';
      await showRunDiff(readRunRecord(ref, true), (_command, args) => {
        const patchPath = args.at(-1);
        if (patchPath === undefined) throw new Error('Missing patch path');
        patch = readFileSync(patchPath, 'utf8');
        const editor = new EventEmitter();
        queueMicrotask(() => editor.emit('close', 0, null));
        return editor;
      });

      if (input.checkoutEdit !== undefined) {
        writeFileSync(join(projectDir, 'notes.txt'), input.checkoutEdit);
      }
      const result = await runApplyAtRest({ wctx: { ...ref, bus }, state, reviewNone: true });
      return {
        patched: [...patch.matchAll(/^diff --git a\/(.+) b\/\1$/gm)].map(([, path]) => path),
        result,
        applied: result.outcome === 'applied' ? result.files : [],
        notes: existsSync(join(projectDir, 'notes.txt'))
          ? readFileSync(join(projectDir, 'notes.txt'), 'utf8')
          : null,
      };
    } finally {
      await isolation.dispose();
    }
  });
}

it('shows the files Apply writes after a pinned staged-copy BUILD writes a file its ignore rule matches', async () => {
  const { patched, applied } = await diffThenApply({
    strategy: 'staged-copy',
    pinned: true,
    files: { '.gitignore': '.splitbrief/\n*.log\n' },
    build: (workspaceDir) => writeFileSync(join(workspaceDir, 'debug.log'), 'BUILD log\n'),
  });

  expect(applied).toContain('base.txt');
  expect(patched).toEqual(applied);
});

it.each(['worktree', 'staged-copy'] as const)(
  'keeps your untracked file that a %s BUILD adds an ignore rule for',
  async (strategy) => {
    const { patched, applied, notes } = await diffThenApply({
      strategy,
      pinned: false,
      files: { '.gitignore': '.splitbrief/\n' },
      untracked: { 'notes.txt': 'my notes\n' },
      build: (workspaceDir) =>
        writeFileSync(join(workspaceDir, '.gitignore'), '.splitbrief/\nnotes.txt\n'),
    });

    expect(notes).toBe('my notes\n');
    expect(applied).toContain('base.txt');
    expect(applied).not.toContain('notes.txt');
    expect(patched).toEqual(applied);
  },
);

it('stops Apply on your file that a staged-copy BUILD turns into a folder it ignores', async () => {
  const { result } = await diffThenApply({
    strategy: 'staged-copy',
    pinned: false,
    files: { '.gitignore': '.splitbrief/\n' },
    untracked: { 'notes/draft.txt': 'my notes\n' },
    build: (workspaceDir) => {
      writeFileSync(join(workspaceDir, '.gitignore'), '.splitbrief/\nnotes/\n');
      rmSync(join(workspaceDir, 'notes/draft.txt'));
      mkdirSync(join(workspaceDir, 'notes/draft.txt'));
      writeFileSync(join(workspaceDir, 'notes/draft.txt/part.md'), 'BUILD notes\n');
    },
  });

  expect(result).toMatchObject({
    outcome: 'halted',
    state: { pendingRecovery: { reason: 'apply-conflict', files: ['notes/draft.txt'] } },
  });
});

it('review F1: Apply preserves the checkout copy of an untracked file BUILD edits and ignores', async () => {
  const { patched, applied, notes } = await diffThenApply({
    strategy: 'staged-copy',
    pinned: false,
    files: { '.gitignore': '.splitbrief/\n' },
    untracked: { 'notes.txt': 'my notes\n' },
    build: (workspaceDir) => {
      writeFileSync(join(workspaceDir, 'notes.txt'), 'generated notes\n');
      writeFileSync(join(workspaceDir, '.gitignore'), '.splitbrief/\nnotes.txt\n');
    },
  });

  expect(applied).toContain('.gitignore');
  expect.soft(notes).toBe('my notes\n');
  expect.soft(applied).not.toContain('notes.txt');
  expect(patched).not.toContain('notes.txt');
});

const BASE_NOTES = 'original notes\n';
const BUILD_NOTES = 'BUILD notes\n';
const LOCAL_NOTES = 'local edit\n';
const NOTES = 'notes.txt';
const VISIBLE = '.splitbrief/\n';
const IGNORED = VISIBLE + NOTES + '\n';

const pathCases = [
  {
    name: 'tracked',
    tracked: true,
    before: IGNORED,
    after: IGNORED,
    apply: 'write',
    changed: 'conflict',
    label: 'modify',
  },
  {
    name: 'untracked',
    tracked: false,
    before: VISIBLE,
    after: VISIBLE,
    apply: 'write',
    changed: 'conflict',
    label: 'modify',
  },
  {
    name: 'ignored at start',
    tracked: false,
    before: IGNORED,
    after: IGNORED,
    apply: 'keep',
    changed: 'keep',
    label: 'modify',
  },
  {
    name: 'ignored by BUILD',
    tracked: false,
    before: VISIBLE,
    after: IGNORED,
    apply: 'keep',
    changed: 'keep',
    label: 'modify',
  },
  {
    name: 'un-ignored by BUILD',
    tracked: false,
    before: IGNORED,
    after: VISIBLE,
    apply: 'write',
    changed: 'conflict',
    label: 'modify',
  },
] as const;

const actions = ['Apply unchanged', 'Apply changed', 'Skip', 'label'] as const;

it.each(pathCases.flatMap((path) => actions.map((action) => ({ ...path, action }))))(
  'ignore rules matrix | $name | $action',
  async ({ name, tracked, before, after, apply, changed, label, action }) => {
    const files = { '.gitignore': before, ...(tracked && { [NOTES]: BASE_NOTES }) };
    const localAtStart = name !== 'un-ignored by BUILD';
    const untracked = !tracked && localAtStart ? { [NOTES]: BASE_NOTES } : {};
    if (action === 'Apply unchanged' || action === 'Apply changed') {
      const checkoutEdit = action === 'Apply changed' ? LOCAL_NOTES : undefined;
      const expected = action === 'Apply changed' ? changed : apply;
      const { applied, notes, patched, result } = await diffThenApply({
        strategy: 'staged-copy',
        pinned: false,
        files,
        untracked,
        checkoutEdit,
        build: (dir) => {
          writeFileSync(join(dir, NOTES), BUILD_NOTES);
          writeFileSync(join(dir, '.gitignore'), after);
        },
      });
      expect.soft(patched.includes(NOTES)).toBe(apply === 'write');
      if (expected === 'conflict') {
        expect.soft(result).toMatchObject({
          outcome: 'halted',
          state: { pendingRecovery: { reason: 'apply-conflict', files: [NOTES] } },
        });
      } else {
        expect.soft(result.outcome).toBe('applied');
        expect.soft(applied.includes(NOTES)).toBe(expected === 'write');
      }
      expect(notes).toBe(expected === 'write' ? BUILD_NOTES : (checkoutEdit ?? BASE_NOTES));
      return;
    }

    await withTempDir('ignore-rules-matrix', async (dir) => {
      const projectDir = realpathSync(dir);
      const workspaceDir = join(projectDir, '.splitbrief', 'staged');
      const ref = { projectDir, sessionId: 'ignore-rules-matrix' };
      createTestGitRepo(projectDir, files);
      mkdirSync(workspaceDir, { recursive: true });
      writeFileSync(join(workspaceDir, '.gitignore'), before);
      writeFileSync(join(workspaceDir, NOTES), BASE_NOTES);
      const created = 'new.txt';
      const start = await captureWorkspaceSnapshot(workspaceDir, ref);
      const build = async () => {
        writeFileSync(join(workspaceDir, '.gitignore'), after);
        writeFileSync(join(workspaceDir, NOTES), BUILD_NOTES);
        writeFileSync(join(workspaceDir, created), BUILD_NOTES);
      };
      if (action === 'Skip') {
        await withAttemptRestoreScope({
          ref,
          dir: workspaceDir,
          taskStartSnapshot: start,
          kept: briefKeptOutsideARun(start),
          run: build,
        });
        await restoreWorkspaceFiles({ ref, dir: workspaceDir, snapshot: start, files: undefined });
        expect.soft(readFileSync(join(workspaceDir, NOTES), 'utf8')).toBe(BASE_NOTES);
        expect.soft(readFileSync(join(workspaceDir, '.gitignore'), 'utf8')).toBe(before);
        expect(existsSync(join(workspaceDir, created))).toBe(false);
        return;
      }

      const task = makeTask({
        id: 'T001',
        status: 'in_progress',
        suggestedFiles: [NOTES, created],
      });
      const state = transition(
        {
          ...makeImplState([task]),
          changedFilesBaseline: { head: null, fingerprints: {}, activeTaskSnapshot: start },
        },
        { type: 'RECORD_DISPATCH', taskId: task.id },
      );
      await build();
      expect.soft(await lineageAnchorAction(state, task.id, NOTES, workspaceDir)).toBe(label);
      expect(await lineageAnchorAction(state, task.id, created, workspaceDir)).toBe('create');
    });
  },
);
