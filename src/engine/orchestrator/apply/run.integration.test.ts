import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type ApplyRun, openApplyRun, withApplyRun } from '#testing/helpers/apply-run.js';
import { makeNoValidationConfig } from '#testing/helpers/factories/config.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeWorkflowState, RUN_CREW } from '#testing/helpers/factories/workflow-state.js';
import {
  makeBusRecorder,
  makeWctx,
  makeWorktreeIsolation,
} from '#testing/helpers/orchestrator-factories.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { fixCyclesOf } from '../../../core/state/selectors.js';
import { taskId } from '../../../core/schemas/task.js';
import { groupEventsIntoSections } from '../../../core/sections/group.js';
import type { Config } from '../../../core/schemas/config.js';
import type { EngineEvent, EventBus } from '../../events/types.js';
import { createEventBus } from '../../events/bus.js';
import { makeTaskComplete, makeTaskStart } from '#testing/helpers/events/task.js';
import { plainUserMessage } from '../../../core/types/user-input.js';
import { deriveRunStatus } from '../../../core/sessions/run/status.js';
import { applyRecoveryAction } from '../recovery/actions/apply.js';
import { buildReviewInputTooLargeRecoveryIssue } from '../recovery/builders/review-input.js';
import { buildReviewFailedRecoveryIssue } from '../recovery/builders/review-failed.js';
import { transition } from '../../../core/state/machine.js';
import { loadState } from '../../../core/state/persistence.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { error } from '../../../utils/error.js';
import { sha256Hex } from '../../../utils/sha256.js';
import * as entry from '../approval/file-snapshots/entry/write.js';
import * as stagedProject from '../approval/staged-project/promote.js';
import * as backup from './backup.js';
import { applyBackupDir, readApplyBackup, writeApplyBackup } from './backup.js';
import * as merge from './merge.js';
import { restoreApplyBackup, undoApply } from './restore.js';
import { runApply } from './run.js';
import { runApplyAtRest } from './at-rest.js';
import { bindApplyHandOffs } from './hand-off.js';
import { acquireLiveness } from '../run/liveness.js';
import { runTasksAndReview } from '../run/task-execution.js';
import { activeApply } from '../session-lifecycle/shutdown.js';
import { readWorkspaceRecord } from '../isolation/retention.js';
import { captureReviewedCandidate } from './states.js';
import { readApplyEntry } from './entry-read.js';
import { toErrorMessage } from '../../../utils/format/errors.js';

vi.mock('../approval/staged-project/promote.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../approval/staged-project/promote.js')>();
  return { ...actual, promoteStagedChanges: vi.fn(actual.promoteStagedChanges) };
});
vi.mock('../approval/file-snapshots/entry/write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../approval/file-snapshots/entry/write.js')>();
  return {
    ...actual,
    writeConfinedEntry: vi.fn(actual.writeConfinedEntry),
    writeConfinedEntryOrLink: vi.fn(actual.writeConfinedEntryOrLink),
  };
});
vi.mock('./backup.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./backup.js')>();
  return { ...actual, writeApplyBackup: vi.fn(actual.writeApplyBackup) };
});
// A temporary file the disk refuses to open, the way a full disk refuses one: the error names it.
const refusedOpen = vi.hoisted(() => ({ pattern: undefined as RegExp | undefined }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const open: typeof actual.open = (path, ...rest) => {
    if (refusedOpen.pattern?.test(String(path))) {
      return Promise.reject(
        Object.assign(new Error(`ENOSPC: no space left on device, open '${String(path)}'`), {
          code: 'ENOSPC',
          syscall: 'open',
          path: String(path),
        }),
      );
    }
    return actual.open(path, ...rest);
  };
  return { ...actual, open, default: { ...actual, open } };
});
vi.mock('./merge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./merge.js')>();
  return { ...actual, mergeApplyStates: vi.fn(actual.mergeApplyStates) };
});

const SESSION_ID = '2026-10-04-apply-run-test';
const lines = (...values: string[]): string => `${values.join('\n')}\n`;
const FIVE = lines('one', 'two', 'three', 'four', 'five');
const read = (root: string, file: string): string => readFileSync(join(root, file), 'utf8');

function readyState(run: ApplyRun): WorkflowState {
  const state = makeWorkflowState({
    phase: 'complete',
    reviewStatus: 'passed',
    workspace: run.workspace,
  });
  saveState({ projectDir: run.dir, sessionId: run.sessionId }, state);
  return state;
}

async function apply(run: ApplyRun, state: WorkflowState = readyState(run)) {
  const { bus } = makeBusRecorder();
  return runApply({
    wctx: { projectDir: run.dir, sessionId: run.sessionId, bus },
    state,
    reviewNone: false,
  });
}

function applyAtRest(run: ApplyRun) {
  const ref = { projectDir: run.dir, sessionId: run.sessionId };
  const state = makeWorkflowState({
    ...RUN_CREW,
    phase: 'complete',
    reviewStatus: 'passed',
    workspace: run.workspace,
  });
  saveState(ref, state);
  return runApplyAtRest({
    wctx: { ...ref, bus: makeBusRecorder().bus },
    state,
    reviewNone: true,
  });
}

function savedState(run: ApplyRun): WorkflowState {
  const state = loadState({ projectDir: run.dir, sessionId: run.sessionId });
  if (state === null) throw new Error('state.json missing');
  return state;
}

/** A ready run whose review judged the workspace as it stands now. */
async function reviewedReadyState(run: ApplyRun): Promise<WorkflowState> {
  const state = makeWorkflowState({
    phase: 'complete',
    reviewStatus: 'passed',
    workspace: run.workspace,
    reviewedCandidate: await captureReviewedCandidate({
      projectDir: run.dir,
      sessionId: run.sessionId,
      workspace: run.workspace,
    }),
  });
  saveState({ projectDir: run.dir, sessionId: run.sessionId }, state);
  return state;
}

/** The integration review Apply started passes on the merged workspace. */
async function passIntegrationReview(run: ApplyRun): Promise<WorkflowState> {
  const state = transition(savedState(run), {
    type: 'REVIEW_DONE',
    reviewStatus: 'passed',
    candidate: await captureReviewedCandidate({
      projectDir: run.dir,
      sessionId: run.sessionId,
      workspace: run.workspace,
    }),
  });
  saveState({ projectDir: run.dir, sessionId: run.sessionId }, state);
  return state;
}

async function choose(run: ApplyRun, action: 'retry-same-worker' | 'restore-backup') {
  const { bus } = makeBusRecorder();
  const chosen = await applyRecoveryAction({
    projectDir: run.dir,
    sessionId: run.sessionId,
    state: savedState(run),
    action,
    bus,
  });
  if (!chosen.ok) throw new Error(chosen.message);
  return chosen.state;
}

beforeEach(async () => {
  const actualStaged = await vi.importActual<
    typeof import('../approval/staged-project/promote.js')
  >('../approval/staged-project/promote.js');
  const actualEntry = await vi.importActual<
    typeof import('../approval/file-snapshots/entry/write.js')
  >('../approval/file-snapshots/entry/write.js');
  const actualMerge = await vi.importActual<typeof import('./merge.js')>('./merge.js');
  vi.mocked(stagedProject.promoteStagedChanges)
    .mockReset()
    .mockImplementation(actualStaged.promoteStagedChanges);
  vi.mocked(entry.writeConfinedEntryOrLink)
    .mockReset()
    .mockImplementation(actualEntry.writeConfinedEntryOrLink);
  vi.mocked(entry.writeConfinedEntry)
    .mockReset()
    .mockImplementation(actualEntry.writeConfinedEntry);
  vi.mocked(merge.mergeApplyStates).mockReset().mockImplementation(actualMerge.mergeApplyStates);
  const actualBackup = await vi.importActual<typeof import('./backup.js')>('./backup.js');
  vi.mocked(backup.writeApplyBackup).mockReset().mockImplementation(actualBackup.writeApplyBackup);
  refusedOpen.pattern = undefined;
});

describe('runApply', { timeout: 60_000 }, () => {
  it('review F3: applies remaining changes when both sides replaced the same folder', async () => {
    await withApplyRun({ 'src/old.ts': 'old\n' }, { sessionId: SESSION_ID }, async (run) => {
      for (const root of [run.ws, run.dir]) {
        rmSync(join(root, 'src'), { recursive: true });
        writeFileSync(join(root, 'src'), 'same replacement\n');
      }
      writeFileSync(join(run.ws, 'other.txt'), 'ready\n');
      const result = await apply(run, await reviewedReadyState(run));
      expect(result).toMatchObject({ outcome: 'applied', files: ['other.txt'] });
      expect(read(run.dir, 'other.txt')).toBe('ready\n');
    });
  });

  it('undoes unaffected files when a circular symlink blocks a nested Apply directory', async () => {
    await withApplyRun({ 'keep.txt': 'before\n' }, { sessionId: SESSION_ID }, async (run) => {
      mkdirSync(join(run.ws, 'src/nested'), { recursive: true });
      writeFileSync(join(run.ws, 'src/nested/added.ts'), 'added\n');
      writeFileSync(join(run.ws, 'keep.txt'), 'after\n');
      const applied = await applyAtRest(run);
      expect(applied.outcome).toBe('applied');

      const src = join(run.dir, 'src');
      rmSync(src, { recursive: true });
      symlinkSync('src', src);
      const undone = await undoApply(
        { projectDir: run.dir, sessionId: run.sessionId },
        applied.state,
      );

      expect(undone).toMatchObject({ restored: ['keep.txt'], conflicts: ['src/nested/added.ts'] });
      expect(read(run.dir, 'keep.txt')).toBe('before\n');
      expect(readlinkSync(src)).toBe('src');
    });
  });

  it('applies disjoint files when a second run writes during the first merge', async () => {
    await withApplyRun({ 'a.txt': FIVE, 'b.txt': FIVE }, { sessionId: SESSION_ID }, async (a) => {
      const b = await openApplyRun(a.dir, { sessionId: 'parallel-apply-b' });
      writeFileSync(join(a.ws, 'a.txt'), 'change from A\n');
      writeFileSync(join(b.ws, 'b.txt'), 'change from B\n');
      const captured = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const actualMerge = await vi.importActual<typeof import('./merge.js')>('./merge.js');
      vi.mocked(merge.mergeApplyStates).mockImplementationOnce(async (...args) => {
        captured.resolve();
        await resume.promise;
        return actualMerge.mergeApplyStates(...args);
      });

      const merging = applyAtRest(a);
      try {
        await captured.promise;
        expect((await applyAtRest(b)).outcome).toBe('applied');
      } finally {
        resume.resolve();
        await merging;
      }

      expect((await merging).outcome).toBe('applied');
      expect(read(a.dir, 'a.txt')).toBe('change from A\n');
      expect(read(a.dir, 'b.txt')).toBe('change from B\n');
    });
  });

  it('re-merges after another Apply writes the same hunk while its backup is prepared', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (a) => {
      const b = await openApplyRun(a.dir, { sessionId: 'parallel-apply-b' });
      const changeA = lines('ONE from A', 'two', 'three', 'four', 'five');
      writeFileSync(join(a.ws, 'a.txt'), changeA);
      writeFileSync(join(b.ws, 'a.txt'), lines('ONE from B', 'two', 'three', 'four', 'five'));
      const prepared = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const actualBackup = await vi.importActual<typeof import('./backup.js')>('./backup.js');
      vi.mocked(backup.writeApplyBackup).mockImplementationOnce(async (input) => {
        const backup = await actualBackup.writeApplyBackup(input);
        prepared.resolve();
        await resume.promise;
        return backup;
      });

      const applying = applyAtRest(b);
      try {
        await prepared.promise;
        expect((await applyAtRest(a)).outcome).toBe('applied');
      } finally {
        resume.resolve();
        await applying;
      }

      const result = await applying;
      expect(result.outcome).toBe('halted');
      expect(result.state.applying).toBeUndefined();
      expect(result.state.pendingRecovery).toMatchObject({
        reason: 'apply-conflict',
        details: expect.arrayContaining(['a.txt · both sides changed the same lines']),
      });
      expect(read(a.dir, 'a.txt')).toBe(changeA);
    });
  });

  it('writes its result when a sibling undoes an identical candidate after the merge', async () => {
    await withApplyRun({ 'base.txt': 'base\n' }, { sessionId: SESSION_ID }, async (a) => {
      const b = await openApplyRun(a.dir, { sessionId: 'parallel-apply-b' });
      const contents = 'identical result\n';
      writeFileSync(join(a.ws, 'new.txt'), contents);
      writeFileSync(join(b.ws, 'new.txt'), contents);
      const appliedB = await applyAtRest(b);
      expect(appliedB.outcome).toBe('applied');

      const prepared = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const actualBackup = await vi.importActual<typeof import('./backup.js')>('./backup.js');
      vi.mocked(backup.writeApplyBackup).mockImplementationOnce(async (input) => {
        const result = await actualBackup.writeApplyBackup(input);
        prepared.resolve();
        await resume.promise;
        return result;
      });

      const applying = applyAtRest(a);
      try {
        await prepared.promise;
        const undone = await undoApply(
          { projectDir: b.dir, sessionId: b.sessionId },
          appliedB.state,
        );
        expect(undone.removed).toEqual(['new.txt']);
      } finally {
        resume.resolve();
        await applying;
      }

      expect(await applying).toMatchObject({ outcome: 'applied', files: ['new.txt'] });
      expect(read(a.dir, 'new.txt')).toBe(contents);
    });
  });

  it('restores a partial Apply without undoing a sibling that wrote its remaining candidate', async () => {
    await withApplyRun(
      { 'a.txt': 'base a\n', 'b.txt': 'base b\n' },
      { sessionId: SESSION_ID },
      async (a) => {
        const b = await openApplyRun(a.dir, { sessionId: 'parallel-apply-b' });
        const shared = 'identical result\n';
        writeFileSync(join(a.ws, 'a.txt'), 'change from A\n');
        writeFileSync(join(a.ws, 'b.txt'), shared);
        writeFileSync(join(b.ws, 'b.txt'), shared);
        const actualEntry = await vi.importActual<
          typeof import('../approval/file-snapshots/entry/write.js')
        >('../approval/file-snapshots/entry/write.js');
        const writer = vi.mocked(entry.writeConfinedEntryOrLink);
        writer.mockImplementation(async (root, path, ...args) => {
          if (root === a.dir && path === 'b.txt') throw new Error('disk full');
          return actualEntry.writeConfinedEntryOrLink(root, path, ...args);
        });
        expect(await applyAtRest(a)).toMatchObject({
          outcome: 'halted',
          state: { pendingRecovery: { reason: 'apply-partial' } },
        });
        writer.mockImplementation(actualEntry.writeConfinedEntryOrLink);
        expect(await applyAtRest(b)).toMatchObject({ outcome: 'applied', files: ['b.txt'] });

        const result = await apply(a, await choose(a, 'restore-backup'));

        expect(result).toMatchObject({ outcome: 'restored', files: ['a.txt'] });
        expect(read(a.dir, 'a.txt')).toBe('base a\n');
        expect(read(a.dir, 'b.txt')).toBe(shared);
      },
    );
  });

  it('leaves identical bytes in place when a sibling wrote them after the Apply being undone', async () => {
    await withApplyRun({ 'a.txt': 'base\n' }, { sessionId: SESSION_ID }, async (a) => {
      const b = await openApplyRun(a.dir, { sessionId: 'parallel-apply-b' });
      const contents = 'identical result\n';
      writeFileSync(join(a.ws, 'a.txt'), contents);
      writeFileSync(join(b.ws, 'a.txt'), contents);
      const appliedA = await applyAtRest(a);
      expect(appliedA.outcome).toBe('applied');
      writeFileSync(join(a.dir, 'a.txt'), 'base\n');
      expect(await applyAtRest(b)).toMatchObject({ outcome: 'applied', files: ['a.txt'] });

      const undone = await undoApply({ projectDir: a.dir, sessionId: a.sessionId }, appliedA.state);

      expect(undone).toMatchObject({ restored: [], conflicts: ['a.txt'] });
      expect(read(a.dir, 'a.txt')).toBe(contents);
    });
  });

  it.each(['worktree', 'staged-copy'] as const)(
    '%s: applies the merged candidate through one promote call and closes the run applied',
    async (strategy) => {
      await withApplyRun(
        { 'a.txt': FIVE, 'gone.txt': 'old\n' },
        { sessionId: SESSION_ID, strategy },
        async (run) => {
          writeFileSync(join(run.ws, 'a.txt'), lines('ONE', 'two', 'three', 'four', 'five'));
          writeFileSync(join(run.ws, 'new.txt'), 'created\n');
          unlinkSync(join(run.ws, 'gone.txt'));
          writeFileSync(join(run.dir, 'a.txt'), lines('one', 'two', 'three', 'four', 'FIVE'));

          expect((await apply(run)).outcome).toBe('review');
          expect(read(run.dir, 'a.txt')).toBe(lines('one', 'two', 'three', 'four', 'FIVE'));
          const result = await apply(run, await passIntegrationReview(run));

          expect(result.outcome).toBe('applied');
          expect(read(run.dir, 'a.txt')).toBe(lines('ONE', 'two', 'three', 'four', 'FIVE'));
          expect(read(run.dir, 'new.txt')).toBe('created\n');
          expect(existsSync(join(run.dir, 'gone.txt'))).toBe(false);
          const promote = vi.mocked(stagedProject.promoteStagedChanges);
          expect(promote).toHaveBeenCalledTimes(1);
          const [call] = promote.mock.calls[0] ?? [];
          expect(call?.targetProjectDir).toBe(run.dir);
          const appliedBackupId = savedState(run).applied?.backupId ?? '';
          expect(call?.stagedProjectDir).toBe(
            join(applyBackupDir(run.dir, run.sessionId, appliedBackupId), 'candidate'),
          );
          expect([...(call?.files ?? [])].sort()).toEqual(['a.txt', 'gone.txt', 'new.txt']);
          expect(call?.targetBaseline?.get('a.txt')?.sha256).toBe(
            sha256Hex(lines('one', 'two', 'three', 'four', 'FIVE')),
          );

          const state = savedState(run);
          expect(state.applying).toBeUndefined();
          expect(state.applied?.files.sort()).toEqual(['a.txt', 'gone.txt', 'new.txt']);
          expect(deriveRunStatus({ reviewNone: false, state, liveness: 'not-alive' })).toEqual({
            kind: 'closed',
            as: 'applied',
          });

          const backupId = state.applied?.backupId ?? '';
          const backup = await readApplyBackup(run.dir, run.sessionId, backupId);
          expect(backup.created).toEqual(['new.txt']);
          expect(backup.replaced.map((e) => e.path).sort()).toEqual(['a.txt', 'gone.txt']);
          const replacedA = sha256Hex(lines('one', 'two', 'three', 'four', 'FIVE'));
          expect(backup.replaced).toContainEqual(
            expect.objectContaining({ path: 'a.txt', sha256: replacedA }),
          );
          expect(
            readFileSync(
              join(applyBackupDir(run.dir, run.sessionId, backupId), 'blobs', replacedA),
              'utf8',
            ),
          ).toBe(lines('one', 'two', 'three', 'four', 'FIVE'));
          expect(backup.expected).toContainEqual({ path: 'gone.txt', sha256: null, mode: null });
          expect(backup.expected).toContainEqual(
            expect.objectContaining({ path: 'new.txt', sha256: sha256Hex('created\n') }),
          );
        },
      );
    },
  );

  it.each(['worktree', 'staged-copy'] as const)(
    '%s: an applied run removes its workspace',
    async (strategy) => {
      await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID, strategy }, async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), lines('ONE', 'two', 'three', 'four', 'five'));
        const git = (...args: string[]) =>
          execFileSync('git', args, { cwd: run.dir, encoding: 'utf8' });
        if (strategy === 'worktree') {
          expect(git('worktree', 'list', '--porcelain')).toContain(realpathSync(run.ws));
        }

        const state = await reviewedReadyState(run);
        const { bus, events } = makeBusRecorder();

        const result = await runApply({
          wctx: { projectDir: run.dir, sessionId: run.sessionId, bus },
          state,
          reviewNone: false,
        });

        expect(result.outcome).toBe('applied');
        expect(read(run.dir, 'a.txt')).toBe(lines('ONE', 'two', 'three', 'four', 'five'));
        expect(existsSync(run.ws)).toBe(false);
        expect(events[0]?.type).toBe('apply_started');
        expect(events.slice(-2).map((event) => event.type)).toEqual([
          'workspace_closed',
          'apply_finished',
        ]);
        expect(git('worktree', 'list', '--porcelain')).not.toContain(basename(run.ws));
        expect(
          await readWorkspaceRecord({ projectDir: run.dir, sessionId: run.sessionId }),
        ).toBeNull();
        expect(
          deriveRunStatus({ reviewNone: false, state: savedState(run), liveness: 'not-alive' }),
        ).toEqual({
          kind: 'closed',
          as: 'applied',
        });
      });
    },
  );

  it('worktree: a seat commit in the run worktree moves no branch, and Apply still brings the change', async () => {
    const refs = (dir: string): string =>
      execFileSync('git', ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'], {
        cwd: dir,
        encoding: 'utf8',
      });
    let userBranches = '';
    await withApplyRun(
      { 'a.txt': FIVE },
      {
        sessionId: SESSION_ID,
        strategy: 'worktree',
        atBase: (dir) => {
          userBranches = refs(dir);
        },
      },
      async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), lines('ONE', 'two', 'three', 'four', 'five'));
        execFileSync('git', ['add', 'a.txt'], { cwd: run.ws });
        execFileSync('git', ['commit', '-q', '-m', 'seat commit'], { cwd: run.ws });

        expect.soft(refs(run.dir)).toBe(userBranches);

        const result = await apply(run, await reviewedReadyState(run));

        expect(result.outcome).toBe('applied');
        expect(read(run.dir, 'a.txt')).toBe(lines('ONE', 'two', 'three', 'four', 'five'));
        expect(refs(run.dir)).toBe(userBranches);
      },
    );
  });

  it('a workspace Apply cannot remove stays named in a warning, and the run stays applied', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), lines('ONE', 'two', 'three', 'four', 'five'));
      // A locked worktree refuses a single --force removal.
      execFileSync('git', ['worktree', 'lock', run.ws], { cwd: run.dir });
      const state = await reviewedReadyState(run);
      const { bus, events } = makeBusRecorder();

      const result = await runApply({
        wctx: { projectDir: run.dir, sessionId: run.sessionId, bus },
        state,
        reviewNone: false,
      });

      expect(result.outcome).toBe('applied');
      expect(read(run.dir, 'a.txt')).toBe(lines('ONE', 'two', 'three', 'four', 'five'));
      expect(
        events.filter(
          (event) =>
            event.type === 'warning' &&
            event.message.startsWith(`Could not remove the run workspace at ${run.ws}:`),
        ),
      ).toHaveLength(1);
      expect(events[0]?.type).toBe('apply_started');
      expect(events.slice(-2).map((event) => event.type)).toEqual([
        'workspace_closed',
        'apply_finished',
      ]);
      expect(
        deriveRunStatus({ reviewNone: false, state: savedState(run), liveness: 'not-alive' }),
      ).toEqual({
        kind: 'closed',
        as: 'applied',
      });
      execFileSync('git', ['worktree', 'unlock', run.ws], { cwd: run.dir });
    });
  });

  it('apply-conflict halt lists files with kinds and writes nothing to the checkout', async () => {
    await withApplyRun(
      { 'a.txt': FIVE, 'gone.txt': 'old\n', 'clean.txt': 'base\n' },
      { sessionId: SESSION_ID },
      async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), lines('one', 'two', 'OURS', 'four', 'five'));
        writeFileSync(join(run.dir, 'a.txt'), lines('one', 'two', 'THEIRS', 'four', 'five'));
        unlinkSync(join(run.ws, 'gone.txt'));
        writeFileSync(join(run.dir, 'gone.txt'), 'edited\n');
        writeFileSync(join(run.ws, 'clean.txt'), 'ours\n');

        const result = await apply(run);

        expect(result.outcome).toBe('halted');
        expect(vi.mocked(stagedProject.promoteStagedChanges)).not.toHaveBeenCalled();
        expect(read(run.dir, 'a.txt')).toBe(lines('one', 'two', 'THEIRS', 'four', 'five'));
        expect(read(run.dir, 'clean.txt')).toBe('base\n');
        expect(read(run.dir, 'gone.txt')).toBe('edited\n');

        const state = savedState(run);
        expect(state.applying).toBeUndefined();
        const issue = state.pendingRecovery;
        expect(issue?.reason).toBe('apply-conflict');
        expect(issue?.phase).toBe('complete');
        expect(issue?.files).toEqual(['a.txt', 'gone.txt']);
        expect(issue?.details).toEqual(
          expect.arrayContaining([
            'a.txt · both sides changed the same lines',
            'gone.txt · deleted on one side, changed on the other',
          ]),
        );
        expect(issue?.details.some((line) => line.includes(run.ws))).toBe(true);
        expect(issue?.availableActions).toEqual(['retry-same-worker', 'end-run']);
        expect(issue?.recommendedAction).toBe('retry-same-worker');
        const status = deriveRunStatus({ reviewNone: false, state, liveness: 'not-alive' });
        expect(status).toMatchObject({
          kind: 'open',
          stop: { kind: 'waiting-for-you', on: { kind: 'halt' } },
          resumeAt: { kind: 'apply' },
        });
      },
    );
  });

  it('concurrent checkout change during merge is detected by the hash guard', async () => {
    await withApplyRun(
      { 'a.txt': 'base a\n', 'b.txt': 'base b\n' },
      { sessionId: SESSION_ID },
      async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
        writeFileSync(join(run.ws, 'b.txt'), 'ours b\n');
        const actualMerge = await vi.importActual<typeof import('./merge.js')>('./merge.js');
        vi.mocked(merge.mergeApplyStates).mockImplementationOnce(async (states) => {
          const merged = await actualMerge.mergeApplyStates(states);
          writeFileSync(join(run.dir, 'a.txt'), 'user during apply\n');
          return merged;
        });

        const result = await apply(run);

        expect(result.outcome).toBe('halted');
        expect(read(run.dir, 'a.txt')).toBe('user during apply\n');
        expect(read(run.dir, 'b.txt')).toBe('base b\n');
        const state = savedState(run);
        expect(state.applying).toBeUndefined();
        expect(state.pendingRecovery?.reason).toBe('apply-conflict');
        expect(state.pendingRecovery?.files).toEqual(['a.txt']);
        expect(state.pendingRecovery?.details).toContain(
          'a.txt · changed in your checkout during Apply',
        );
      },
    );
  });

  it('partial apply leaves a durable record and the run waits for you on the halt (not ready)', async () => {
    await withApplyRun(
      { 'a.txt': 'base a\n', 'b.txt': 'base b\n' },
      { sessionId: SESSION_ID },
      async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
        writeFileSync(join(run.ws, 'b.txt'), 'ours b\n');
        const actualEntry = await vi.importActual<
          typeof import('../approval/file-snapshots/entry/write.js')
        >('../approval/file-snapshots/entry/write.js');
        vi.mocked(entry.writeConfinedEntryOrLink).mockImplementation(
          async (root, path, ...rest) => {
            if (root === run.dir && path === 'b.txt') throw new Error('disk full');
            return actualEntry.writeConfinedEntryOrLink(root, path, ...rest);
          },
        );

        const result = await apply(run);

        expect(result.outcome).toBe('halted');
        expect(read(run.dir, 'a.txt')).toBe('ours a\n');
        expect(read(run.dir, 'b.txt')).toBe('base b\n');

        const state = savedState(run);
        expect(state.applying).toBeDefined();
        expect(state.applied).toBeUndefined();
        expect(state.closed).toBeUndefined();
        expect(state.pendingRecovery?.reason).toBe('apply-partial');
        expect(state.pendingRecovery?.details.join('\n')).toContain('disk full');
        const status = deriveRunStatus({ reviewNone: false, state, liveness: 'not-alive' });
        expect(status).toMatchObject({
          kind: 'open',
          stop: { kind: 'waiting-for-you', on: { kind: 'halt' } },
          resumeAt: { kind: 'apply' },
        });

        const backup = await readApplyBackup(
          run.dir,
          run.sessionId,
          state.applying?.backupId ?? '',
        );
        expect(backup.replaced.map((e) => e.path).sort()).toEqual(['a.txt', 'b.txt']);
        expect(backup.expected).toContainEqual(
          expect.objectContaining({ path: 'b.txt', sha256: sha256Hex('ours b\n') }),
        );
      },
    );
  });

  it.each(['Cargo.lock', 'yarn.lock', 'flake.lock'])(
    'a %s the checkout folder refuses names that file in the halt',
    async (name) => {
      await withApplyRun({ [`pkg/${name}`]: 'base\n' }, { sessionId: SESSION_ID }, async (run) => {
        writeFileSync(join(run.ws, 'pkg', name), 'ours\n');
        const folder = join(run.dir, 'pkg');
        chmodSync(folder, 0o555);
        try {
          expect((await apply(run)).outcome).toBe('halted');
        } finally {
          chmodSync(folder, 0o755);
        }

        const detail = savedState(run).pendingRecovery?.details.find((line) =>
          line.includes(' failed: '),
        );
        expect(detail).toMatch(new RegExp(`failed: permission denied · \\S*/pkg/${name}$`));
      });
    },
  );

  describe('a backup write the disk refuses names the backup file, never its temporary copy', () => {
    const backupOf = async (run: ApplyRun) => {
      const checkout = await readApplyEntry(run.dir, 'a.txt');
      if (checkout === null) throw new Error('a.txt is missing');
      return writeApplyBackup({
        projectDir: run.dir,
        sessionId: run.sessionId,
        backupId: 'backup-1',
        workspaceDir: run.ws,
        files: ['a.txt'],
        theirs: new Map([['a.txt', checkout]]),
        workspaceDeletions: new Set<string>(),
      });
    };
    const blobOf = (run: ApplyRun) =>
      join(applyBackupDir(run.dir, run.sessionId, 'backup-1'), 'blobs', sha256Hex('base a\n'));

    it('a blobs folder that takes no new file', async () => {
      await withApplyRun({ 'a.txt': 'base a\n' }, { sessionId: SESSION_ID }, async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
        const blobs = join(applyBackupDir(run.dir, run.sessionId, 'backup-1'), 'blobs');
        mkdirSync(blobs, { recursive: true });
        chmodSync(blobs, 0o555);
        let thrown: unknown;
        try {
          await backupOf(run).catch((err: unknown) => {
            thrown = err;
          });
        } finally {
          chmodSync(blobs, 0o755);
        }

        expect(thrown).toMatchObject({ code: 'EACCES', path: blobOf(run) });
        expect(toErrorMessage(thrown)).not.toMatch(/\.blob\.|\.tmp/);
      });
    });

    it.each([
      ['blob', /\.blob\.[0-9a-f]{16}\.tmp$/],
      ['manifest', /\.manifest\.[0-9a-f]{16}\.tmp$/],
    ] as const)('a full disk on the %s', async (kind, pattern) => {
      await withApplyRun({ 'a.txt': 'base a\n' }, { sessionId: SESSION_ID }, async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
        refusedOpen.pattern = pattern;
        const thrown = await backupOf(run).then(
          () => undefined,
          (err: unknown) => err,
        );
        const target =
          kind === 'blob'
            ? blobOf(run)
            : join(applyBackupDir(run.dir, run.sessionId, 'backup-1'), 'manifest.json');

        expect(thrown).toMatchObject({ code: 'ENOSPC', path: target });
        expect(toErrorMessage(thrown)).not.toMatch(/\.(blob|manifest)\.|\.tmp/);
      });
    });
  });

  it('a pending recovery stops Apply before it reads or writes anything', async () => {
    await withApplyRun({ 'a.txt': 'base a\n' }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
      writeFileSync(join(run.dir, 'a.txt'), 'user\n');

      const halted = makeWorkflowState({
        phase: 'complete',
        reviewStatus: 'passed',
        workspace: run.workspace,
        pendingRecovery: {
          id: 'rec_apply',
          reason: 'apply-conflict',
          phase: 'complete',
          status: 'awaiting-user',
          files: ['a.txt'],
          affectedTaskIds: [],
          message: 'Apply found 1 conflicting file',
          details: [],
          availableActions: ['retry-same-worker', 'end-run'],
          recommendedAction: 'retry-same-worker',
          createdAt: '2026-10-04T09:00:00.000Z',
        },
      });
      saveState({ projectDir: run.dir, sessionId: run.sessionId }, halted);
      const result = await apply(run, halted);

      expect(result.outcome).toBe('halted');
      expect(vi.mocked(merge.mergeApplyStates)).not.toHaveBeenCalled();
      expect(read(run.dir, 'a.txt')).toBe('user\n');
    });
  });

  it('commits the backup and APPLY_START before the first checkout write', async () => {
    await withApplyRun(
      { 'a.txt': 'base a\n', 'b.txt': 'base b\n' },
      { sessionId: SESSION_ID },
      async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
        writeFileSync(join(run.ws, 'b.txt'), 'ours b\n');
        const actualEntry = await vi.importActual<
          typeof import('../approval/file-snapshots/entry/write.js')
        >('../approval/file-snapshots/entry/write.js');
        const probe = await open(join(run.dir, 'a.txt'), 'r');
        const handlePrototype: { sync: () => Promise<void> } = Object.getPrototypeOf(probe);
        await probe.close();
        const sync = vi.spyOn(handlePrototype, 'sync');
        const atFirstWrite: { applying: boolean; manifest: boolean; synced: boolean }[] = [];
        vi.mocked(entry.writeConfinedEntryOrLink).mockImplementation(
          async (root, path, ...rest) => {
            if (root === run.dir && atFirstWrite.length === 0) {
              const state = savedState(run);
              const backupId = state.applying?.backupId;
              atFirstWrite.push({
                applying: backupId !== undefined,
                synced: sync.mock.calls.length >= 3,
                manifest:
                  backupId !== undefined &&
                  existsSync(
                    join(applyBackupDir(run.dir, run.sessionId, backupId), 'manifest.json'),
                  ),
              });
            }
            return actualEntry.writeConfinedEntryOrLink(root, path, ...rest);
          },
        );

        try {
          expect((await apply(run)).outcome).toBe('applied');
        } finally {
          sync.mockRestore();
        }
        expect(atFirstWrite).toEqual([{ applying: true, manifest: true, synced: true }]);
      },
    );
  });

  it.each([
    ['apply-checkout-changed', 'changed in your checkout during Apply'],
    ['apply-workspace-changed', 'changed in the run workspace during Apply'],
  ] as const)(
    '%s during the merge becomes an apply-conflict halt without a promote',
    async (code, words) => {
      await withApplyRun({ 'a.txt': 'base a\n' }, { sessionId: SESSION_ID }, async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
        vi.mocked(merge.mergeApplyStates).mockRejectedValueOnce(
          error(code, `moved: a.txt`, { path: 'a.txt' }),
        );

        const result = await apply(run);

        expect(result.outcome).toBe('halted');
        expect(vi.mocked(stagedProject.promoteStagedChanges)).not.toHaveBeenCalled();
        const state = savedState(run);
        expect(state.applying).toBeUndefined();
        expect(state.pendingRecovery?.reason).toBe('apply-conflict');
        expect(state.pendingRecovery?.files).toEqual(['a.txt']);
        expect(state.pendingRecovery?.details).toContain(`a.txt · ${words}`);
      });
    },
  );

  it('a checkout change after the backup is caught by the promote hash guard', async () => {
    await withApplyRun(
      { 'a.txt': 'base a\n', 'b.txt': 'base b\n' },
      { sessionId: SESSION_ID },
      async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
        writeFileSync(join(run.ws, 'b.txt'), 'ours b\n');
        const actualBackup = await vi.importActual<typeof import('./backup.js')>('./backup.js');
        vi.mocked(backup.writeApplyBackup).mockImplementationOnce(async (input) => {
          const written = await actualBackup.writeApplyBackup(input);
          writeFileSync(join(run.dir, 'b.txt'), 'user during apply\n');
          return written;
        });

        const result = await apply(run);

        expect(result.outcome).toBe('halted');
        expect(read(run.dir, 'a.txt')).toBe('base a\n');
        expect(read(run.dir, 'b.txt')).toBe('user during apply\n');
        const state = savedState(run);
        expect(state.applying).toBeDefined();
        expect(state.pendingRecovery?.reason).toBe('apply-partial');
        expect(state.pendingRecovery?.details.join('\n')).toContain('b.txt');
      },
    );
  });

  it('writes the frozen candidate the backup recorded, not later workspace bytes', async () => {
    await withApplyRun({ 'a.txt': 'base a\n' }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
      const actualBackup = await vi.importActual<typeof import('./backup.js')>('./backup.js');
      vi.mocked(backup.writeApplyBackup).mockImplementationOnce(async (input) => {
        const written = await actualBackup.writeApplyBackup(input);
        writeFileSync(join(run.ws, 'a.txt'), 'late workspace edit\n');
        return written;
      });

      expect((await apply(run)).outcome).toBe('applied');

      expect(read(run.dir, 'a.txt')).toBe('ours a\n');
      const state = savedState(run);
      const manifest = await readApplyBackup(run.dir, run.sessionId, state.applied?.backupId ?? '');
      expect(manifest.expected).toContainEqual(
        expect.objectContaining({ path: 'a.txt', sha256: sha256Hex(read(run.dir, 'a.txt')) }),
      );
    });
  });

  it('a backup retry never reopens a blob it already holds', async () => {
    await withApplyRun(
      { 'a.txt': 'same\n', 'c.txt': 'same\n' },
      { sessionId: SESSION_ID },
      async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
        writeFileSync(join(run.ws, 'c.txt'), 'ours c\n');
        const states = await (await import('./states.js')).captureApplyStates({
          projectDir: run.dir,
          sessionId: run.sessionId,
          workspace: run.workspace,
        });
        const input = {
          projectDir: run.dir,
          sessionId: run.sessionId,
          backupId: 'apply-retry',
          workspaceDir: run.ws,
          theirs: states.theirs,
          workspaceDeletions: new Set<string>(),
        };
        expect((await writeApplyBackup({ ...input, files: ['a.txt'] })).kind).toBe('written');
        const blob = join(
          applyBackupDir(run.dir, run.sessionId, 'apply-retry'),
          'blobs',
          sha256Hex('same\n'),
        );
        chmodSync(blob, 0o400);

        const second = await writeApplyBackup({ ...input, files: ['a.txt', 'c.txt'] });

        expect(second.kind).toBe('written');
        expect(readFileSync(blob, 'utf8')).toBe('same\n');
        const manifest = await readApplyBackup(run.dir, run.sessionId, 'apply-retry');
        expect(manifest.replaced.map((e) => e.path)).toEqual(['a.txt', 'c.txt']);
      },
    );
  });

  it('reads a backup written before Apply recorded symlinks', async () => {
    await withApplyRun({ 'a.txt': 'base a\n' }, { sessionId: SESSION_ID }, async (run) => {
      const old = {
        id: 'apply-old',
        replaced: [{ path: 'a.txt', sha256: sha256Hex('base a\n'), mode: 0o644 }],
        created: ['new.txt'],
        expected: [
          { path: 'a.txt', sha256: sha256Hex('ours a\n'), mode: 0o644 },
          { path: 'new.txt', sha256: null, mode: null },
        ],
      };
      const dir = applyBackupDir(run.dir, run.sessionId, 'apply-old');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify(old));

      expect(await readApplyBackup(run.dir, run.sessionId, 'apply-old')).toEqual({
        ...old,
        createdDirs: [],
      });
    });
  });

  it('dirty start, an edit during the run and the run edit merge into one applied file', async () => {
    await withApplyRun(
      { 'a.txt': FIVE },
      {
        sessionId: SESSION_ID,
        atBase: (dir) =>
          writeFileSync(join(dir, 'a.txt'), lines('one', 'TWO', 'three', 'four', 'five')),
      },
      async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), lines('ONE', 'TWO', 'three', 'four', 'five'));
        writeFileSync(join(run.dir, 'a.txt'), lines('one', 'TWO', 'three', 'four', 'FIVE'));

        expect((await apply(run)).outcome).toBe('review');
        expect((await apply(run, await passIntegrationReview(run))).outcome).toBe('applied');

        expect(read(run.dir, 'a.txt')).toBe(lines('ONE', 'TWO', 'three', 'four', 'FIVE'));
      },
    );
  });

  describe('partial-apply recovery', () => {
    const failOn = async (run: ApplyRun, file: string) => {
      const actualEntry = await vi.importActual<
        typeof import('../approval/file-snapshots/entry/write.js')
      >('../approval/file-snapshots/entry/write.js');
      vi.mocked(entry.writeConfinedEntryOrLink).mockImplementation(async (root, path, ...rest) => {
        if (root === run.dir && path === file) throw new Error('disk full');
        return actualEntry.writeConfinedEntryOrLink(root, path, ...rest);
      });
      return () =>
        vi
          .mocked(entry.writeConfinedEntryOrLink)
          .mockImplementation(actualEntry.writeConfinedEntryOrLink);
    };

    it('partial apply: failure after the first file, restart, restore brings exact bytes back, a later user edit is a reported conflict', async () => {
      await withApplyRun(
        { 'a.txt': FIVE, 'b.txt': 'base b\n', 'c.txt': 'base c\n' },
        { sessionId: SESSION_ID },
        async (run) => {
          writeFileSync(join(run.ws, 'a.txt'), lines('ONE', 'two', 'three', 'four', 'five'));
          writeFileSync(join(run.ws, 'b.txt'), 'ours b\n');
          writeFileSync(join(run.ws, 'c.txt'), 'ours c\n');
          writeFileSync(join(run.dir, 'a.txt'), lines('one', 'two', 'three', 'four', 'FIVE'));
          expect((await apply(run)).outcome).toBe('review');
          const reviewed = await passIntegrationReview(run);
          const healed = await failOn(run, 'c.txt');
          expect((await apply(run, reviewed)).outcome).toBe('halted');
          healed();
          writeFileSync(join(run.dir, 'b.txt'), 'user after apply\n');

          const restart = await choose(run, 'restore-backup');
          const { bus, events } = makeBusRecorder();
          const result = await runApply({
            wctx: { projectDir: run.dir, sessionId: run.sessionId, bus },
            state: restart,
            reviewNone: false,
          });

          expect(result.outcome).not.toBe('applied');
          expect(read(run.dir, 'a.txt')).toBe(lines('one', 'two', 'three', 'four', 'FIVE'));
          expect(read(run.dir, 'b.txt')).toBe('user after apply\n');
          expect(read(run.dir, 'c.txt')).toBe('base c\n');
          expect(JSON.stringify(events)).toContain('b.txt');
          const state = savedState(run);
          expect(state.applying).toBeUndefined();
          expect(state.pendingRecovery).toBeUndefined();
          expect(state.applied).toBeUndefined();
          expect(
            deriveRunStatus({ reviewNone: false, state, liveness: 'not-alive' }),
          ).toMatchObject({
            kind: 'ready-to-apply',
          });
        },
      );
    });

    it('a restart that finds applying with no halt reconciles the backup and offers restore or retry, writing nothing', async () => {
      await withApplyRun(
        { 'a.txt': 'base a\n', 'b.txt': 'base b\n', 'c.txt': 'base c\n' },
        { sessionId: SESSION_ID },
        async (run) => {
          writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
          writeFileSync(join(run.ws, 'b.txt'), 'ours b\n');
          writeFileSync(join(run.ws, 'c.txt'), 'ours c\n');
          const healed = await failOn(run, 'c.txt');
          await apply(run);
          healed();
          const cut = { ...savedState(run), pendingRecovery: undefined };
          saveState({ projectDir: run.dir, sessionId: run.sessionId }, cut);
          writeFileSync(join(run.dir, 'b.txt'), 'user after apply\n');
          vi.mocked(stagedProject.promoteStagedChanges).mockClear();

          const result = await apply(run, cut);

          expect(result.outcome).toBe('halted');
          expect(vi.mocked(stagedProject.promoteStagedChanges)).not.toHaveBeenCalled();
          expect(read(run.dir, 'b.txt')).toBe('user after apply\n');
          expect(read(run.dir, 'c.txt')).toBe('base c\n');
          const state = savedState(run);
          expect(state.applying?.backupId).toBe(cut.applying?.backupId);
          const issue = state.pendingRecovery;
          expect(issue?.reason).toBe('apply-partial');
          expect(issue?.availableActions).toEqual(
            expect.arrayContaining(['restore-backup', 'retry-same-worker']),
          );
          const details = issue?.details.join('\n') ?? '';
          expect(details).toContain('a.txt');
          expect(details).toContain('a.txt · written');
          expect(details).toContain('b.txt · matches neither the backup nor what Apply wrote');
          expect(details).toContain('c.txt · not written');
          expect(details).toContain('c.txt');
        },
      );
    });

    it.each([
      ['after the files were put back', false],
      ['after APPLY_RESTORED, before the halt was resolved', true],
    ])(
      'a restore cut %s finishes on the next entry and the run reads ready',
      async (_, recorded) => {
        await withApplyRun(
          { 'a.txt': 'base a\n', 'b.txt': 'base b\n' },
          { sessionId: SESSION_ID },
          async (run) => {
            writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
            writeFileSync(join(run.ws, 'b.txt'), 'ours b\n');
            const healed = await failOn(run, 'b.txt');
            await apply(run);
            healed();
            let cut = await choose(run, 'restore-backup');
            await restoreApplyBackup({
              projectDir: run.dir,
              sessionId: run.sessionId,
              backupId: cut.applying?.backupId ?? '',
            });
            if (recorded) {
              cut = transition(cut, { type: 'APPLY_RESTORED' });
              saveState({ projectDir: run.dir, sessionId: run.sessionId }, cut);
            }

            const result = await apply(run, await choose(run, 'restore-backup'));

            expect(result).toMatchObject({ outcome: 'restored', files: [] });
            expect(read(run.dir, 'a.txt')).toBe('base a\n');
            expect(read(run.dir, 'b.txt')).toBe('base b\n');
            const state = savedState(run);
            expect(state.applying).toBeUndefined();
            expect(state.pendingRecovery).toBeUndefined();
            expect(
              deriveRunStatus({ reviewNone: false, state, liveness: 'not-alive' }),
            ).toMatchObject({
              kind: 'ready-to-apply',
            });
          },
        );
      },
    );

    it('a restore cut after its first file puts back the rest on the next entry', async () => {
      await withApplyRun(
        { 'a.txt': 'base a\n', 'b.txt': 'base b\n', 'c.txt': 'base c\n' },
        { sessionId: SESSION_ID },
        async (run) => {
          writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
          writeFileSync(join(run.ws, 'b.txt'), 'ours b\n');
          writeFileSync(join(run.ws, 'c.txt'), 'ours c\n');
          const healed = await failOn(run, 'c.txt');
          await apply(run);
          healed();
          expect(read(run.dir, 'b.txt')).toBe('ours b\n');
          await choose(run, 'restore-backup');
          writeFileSync(join(run.dir, 'a.txt'), 'base a\n');

          const result = await apply(run, await choose(run, 'restore-backup'));

          expect(result).toMatchObject({ outcome: 'restored', files: ['b.txt'] });
          expect(read(run.dir, 'a.txt')).toBe('base a\n');
          expect(read(run.dir, 'b.txt')).toBe('base b\n');
          expect(read(run.dir, 'c.txt')).toBe('base c\n');
          const state = savedState(run);
          expect(state.applying).toBeUndefined();
          expect(state.pendingRecovery).toBeUndefined();
          expect(
            deriveRunStatus({ reviewNone: false, state, liveness: 'not-alive' }),
          ).toMatchObject({
            kind: 'ready-to-apply',
          });
        },
      );
    });

    it('retry after a partial apply completes the remaining files only and keeps the first backup', async () => {
      await withApplyRun(
        { 'a.txt': 'base a\n', 'b.txt': 'base b\n' },
        { sessionId: SESSION_ID },
        async (run) => {
          writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
          writeFileSync(join(run.ws, 'b.txt'), 'ours b\n');
          const healed = await failOn(run, 'b.txt');
          await apply(run);
          healed();
          const backupId = savedState(run).applying?.backupId ?? '';
          vi.mocked(stagedProject.promoteStagedChanges).mockClear();

          const result = await apply(run, await choose(run, 'retry-same-worker'));

          expect(result.outcome).toBe('applied');
          const promote = vi.mocked(stagedProject.promoteStagedChanges);
          expect(promote).toHaveBeenCalledTimes(1);
          expect(promote.mock.calls[0]?.[0].files).toEqual(['b.txt']);
          expect(read(run.dir, 'a.txt')).toBe('ours a\n');
          expect(read(run.dir, 'b.txt')).toBe('ours b\n');
          const state = savedState(run);
          expect(state.applied?.backupId).toBe(backupId);
          expect(state.pendingRecovery).toBeUndefined();
          const backup = await readApplyBackup(run.dir, run.sessionId, backupId);
          expect(backup.replaced).toContainEqual(
            expect.objectContaining({ path: 'a.txt', sha256: sha256Hex('base a\n') }),
          );
          expect(backup.expected.map((e) => e.path).sort()).toEqual(['a.txt', 'b.txt']);
        },
      );
    });

    it('a re-run removes the temporary a cut write left beside a file it had already written', async () => {
      await withApplyRun({ 'b.txt': 'base b\n' }, { sessionId: SESSION_ID }, async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
        writeFileSync(join(run.ws, 'b.txt'), 'ours b\n');
        const healed = await failOn(run, 'b.txt');
        await apply(run);
        healed();
        expect(read(run.dir, 'a.txt')).toBe('ours a\n');
        // A kill between the link of a created file and the removal of its temporary.
        const temporary = '.a.txt.tmp.0123456789abcdef';
        writeFileSync(join(run.dir, temporary), 'ours a\n');

        const result = await apply(run, await choose(run, 'retry-same-worker'));

        expect(result.outcome).toBe('applied');
        expect(existsSync(join(run.dir, temporary))).toBe(false);
        expect(read(run.dir, 'a.txt')).toBe('ours a\n');
        expect(read(run.dir, 'b.txt')).toBe('ours b\n');
      });
    });

    it('a re-run that ends partial again leaves no cut temporary in the workspace, and the next re-run applies', async () => {
      await withApplyRun({ 'b.txt': 'base b\n' }, { sessionId: SESSION_ID }, async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
        writeFileSync(join(run.ws, 'b.txt'), 'ours b\n');
        const reviewed = await reviewedReadyState(run);
        const healed = await failOn(run, 'b.txt');
        expect((await apply(run, reviewed)).outcome).toBe('halted');
        const temporary = '.a.txt.tmp.0123456789abcdef';
        writeFileSync(join(run.dir, temporary), 'ours a\n');

        expect((await apply(run, await choose(run, 'retry-same-worker'))).outcome).toBe('halted');
        expect(existsSync(join(run.ws, temporary))).toBe(false);
        healed();

        const result = await apply(run, await choose(run, 'retry-same-worker'));

        expect(result.outcome).toBe('applied');
        expect(existsSync(join(run.dir, temporary))).toBe(false);
        expect(read(run.dir, 'a.txt')).toBe('ours a\n');
        expect(read(run.dir, 'b.txt')).toBe('ours b\n');
      });
    });

    it('a restore says how many replaced files it put back and created files it removed', async () => {
      await withApplyRun(
        { 'a.txt': 'base a\n', 'c.txt': 'base c\n' },
        { sessionId: SESSION_ID },
        async (run) => {
          writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
          writeFileSync(join(run.ws, 'b.txt'), 'created b\n');
          writeFileSync(join(run.ws, 'c.txt'), 'ours c\n');
          const healed = await failOn(run, 'c.txt');
          await apply(run);
          healed();
          const { bus, events } = makeBusRecorder();

          await runApply({
            wctx: { projectDir: run.dir, sessionId: run.sessionId, bus },
            state: await choose(run, 'restore-backup'),
            reviewNone: false,
          });

          expect(read(run.dir, 'a.txt')).toBe('base a\n');
          expect(existsSync(join(run.dir, 'b.txt'))).toBe(false);
          const said = JSON.stringify(events);
          expect(said).toContain(
            'Restored Apply backup: put back 1 replaced file, removed 1 created file',
          );
          expect(said).not.toContain('put back 2');
        },
      );
    });
  });

  it('is the active Apply while it writes, and until the run it applies releases its liveness', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), lines('ONE', 'two', 'three', 'four', 'five'));
      const actualStaged = await vi.importActual<
        typeof import('../approval/staged-project/promote.js')
      >('../approval/staged-project/promote.js');
      const writing = Promise.withResolvers<void>();
      const hold = Promise.withResolvers<void>();
      vi.mocked(stagedProject.promoteStagedChanges).mockImplementationOnce(async (input) => {
        writing.resolve();
        await hold.promise;
        return actualStaged.promoteStagedChanges(input);
      });
      const releaseLiveness = await acquireLiveness({
        projectDir: run.dir,
        sessionId: run.sessionId,
        feature: 'apply',
      });

      const applying = apply(run);
      await writing.promise;
      const active = activeApply();
      expect(active).toBeInstanceOf(Promise);
      hold.resolve();
      expect((await applying).outcome).toBe('applied');
      expect(activeApply()).toBe(active);

      await releaseLiveness();
      await active;
      expect(activeApply()).toBeUndefined();
    });
  });

  it('stops being the active Apply once it sends the run back to review, while the run goes on', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), lines('ONE', 'two', 'three', 'four', 'five'));
      writeFileSync(join(run.dir, 'a.txt'), lines('one', 'two', 'three', 'four', 'FIVE'));
      const releaseLiveness = await acquireLiveness({
        projectDir: run.dir,
        sessionId: run.sessionId,
        feature: 'apply',
      });

      expect((await apply(run)).outcome).toBe('review');
      await new Promise(setImmediate);

      expect(activeApply()).toBeUndefined();
      await releaseLiveness();
    });
  });
});

describe('runApply integration review', { timeout: 60_000 }, () => {
  it('user commits merge cleanly; a merge that changes the reviewed candidate reruns checks and the integration review', async () => {
    await withApplyRun(
      { 'a.txt': FIVE, 'b.txt': 'base b\n' },
      { sessionId: SESSION_ID },
      async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), lines('ONE', 'two', 'three', 'four', 'five'));
        const state = await reviewedReadyState(run);
        writeFileSync(join(run.dir, 'b.txt'), 'user b\n');
        execFileSync('git', ['commit', '-qam', 'user commit'], { cwd: run.dir });

        const result = await apply(run, state);

        expect(result.outcome).toBe('applied');
        expect(read(run.dir, 'a.txt')).toBe(lines('ONE', 'two', 'three', 'four', 'five'));
        expect(read(run.dir, 'b.txt')).toBe('user b\n');
        expect(savedState(run).applyReview).toBeUndefined();
      },
    );

    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      vi.mocked(stagedProject.promoteStagedChanges).mockClear();
      writeFileSync(join(run.ws, 'a.txt'), lines('ONE', 'two', 'three', 'four', 'five'));
      const state = await reviewedReadyState(run);
      writeFileSync(join(run.dir, 'a.txt'), lines('one', 'two', 'three', 'four', 'FIVE'));

      const result = await apply(run, state);

      expect(result.outcome).toBe('review');
      expect(read(run.dir, 'a.txt')).toBe(lines('one', 'two', 'three', 'four', 'FIVE'));
      expect(read(run.ws, 'a.txt')).toBe(lines('ONE', 'two', 'three', 'four', 'FIVE'));
      expect(stagedProject.promoteStagedChanges).not.toHaveBeenCalled();
      const saved = savedState(run);
      expect(saved.phase).toBe('final-review');
      expect(saved.applyReview?.merged).toEqual([
        { path: 'a.txt', checkoutHunks: expect.stringContaining('+FIVE') },
      ]);
      expect(saved.fixCycles?.used).toBe(1);
      expect(deriveRunStatus({ reviewNone: false, state: saved, liveness: 'not-alive' }).kind).toBe(
        'open',
      );
    });
  });

  // The run's first internal fix cycle spent T002 on a fix brief; the integration review spends the
  // second internal round, while the displayed count stays at the fix cycles that ran a fix brief.
  it('names the integration re-review a re-run after the fix cycles that ran a fix brief', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), lines('ONE', 'two', 'three', 'four', 'five'));
      const state = {
        ...(await reviewedReadyState(run)),
        fixCycles: { used: 1, notes: [] },
      };
      saveState({ projectDir: run.dir, sessionId: run.sessionId }, state);
      writeFileSync(join(run.dir, 'a.txt'), lines('one', 'two', 'three', 'four', 'FIVE'));
      const { bus, events } = makeBusRecorder();

      const result = await runApply({
        wctx: { projectDir: run.dir, sessionId: run.sessionId, bus },
        state,
        reviewNone: false,
      });

      expect(result.outcome).toBe('review');
      const spent = fixCyclesOf(savedState(run));
      expect(spent).toMatchObject({ used: 2, briefed: 1 });
      expect(events.filter((event) => event.type === 'review_fix_started')).toMatchObject([
        { phase: 'final-review', cycle: 1, taskIds: [] },
      ]);
      const final = (ts: number, verdict: 'pass' | 'fail'): EngineEvent[] => [
        { type: 'review_started', ts, phase: 'final-review', scope: 'final', tool: 'codex' },
        {
          type: 'review_completed',
          ts: ts + 1,
          phase: 'final-review',
          scope: 'final',
          tool: 'codex',
          verdict,
          duration: 1,
        },
      ];
      const transcript: EngineEvent[] = [
        ...final(1_000, 'fail'),
        {
          type: 'review_fix_started',
          ts: 1_002,
          phase: 'implementing',
          cycle: 1,
          taskIds: [taskId('T002')],
        },
        makeTaskStart({ ts: 2_000, taskId: taskId('T002'), index: 1 }),
        makeTaskComplete({ ts: 2_001, taskId: taskId('T002') }),
        ...final(3_000, 'pass'),
        ...events,
        { type: 'workflow_resumed', ts: Date.now(), phase: 'final-review' },
        ...final(Date.now() + 1, 'fail'),
      ];
      const finals = groupEventsIntoSections(transcript).flatMap((section) =>
        section.type === 'settled-stage' &&
        section.summary.stage === 'review' &&
        section.summary.scope === 'final'
          ? [section.summary]
          : [],
      );
      expect(finals).toMatchObject([
        { outcome: 'failed', fixCyclesBefore: 0, rerunsBefore: 0 },
        { outcome: 'passed', fixCyclesBefore: 1, rerunsBefore: 0 },
        { outcome: 'failed', fixCyclesBefore: 1, rerunsBefore: 1 },
      ]);
    });
  });

  it('a text conflict writes markers, queues the triage and leaves the checkout untouched', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      const theirs = lines('one', 'two', 'THEIRS', 'four', 'five');
      writeFileSync(join(run.ws, 'a.txt'), lines('one', 'two', 'OURS', 'four', 'five'));
      const state = await reviewedReadyState(run);
      writeFileSync(join(run.dir, 'a.txt'), theirs);
      vi.mocked(stagedProject.promoteStagedChanges).mockClear();

      const result = await apply(run, state);

      expect(result.outcome).toBe('review');
      expect(vi.mocked(stagedProject.promoteStagedChanges)).not.toHaveBeenCalled();
      expect(read(run.dir, 'a.txt')).toBe(theirs);
      const written = read(run.ws, 'a.txt');
      expect(written).toContain('<<<<<<< ours');
      expect(written).toContain('OURS');
      expect(written).toContain('||||||| base');
      expect(written).toContain('=======');
      expect(written).toContain('THEIRS');
      expect(written).toContain('>>>>>>> theirs');

      const saved = savedState(run);
      expect(saved.phase).toBe('final-review');
      expect(saved.applyReview?.merged).toEqual([
        { path: 'a.txt', checkoutHunks: expect.stringContaining('+THEIRS') },
      ]);
      expect(saved.applyIntegrated).toEqual([
        { path: 'a.txt', checkout: `file:${sha256Hex(theirs)}:644`, workspace: null },
      ]);
      expect(saved.pendingTriage).toEqual({
        inputs: [
          {
            id: 'A1',
            kind: 'defect',
            source: 'apply',
            text: "Apply merge conflict in a.txt: resolve the conflict markers, keeping both the run's change and the checkout's change unless they compete",
            file: 'a.txt',
          },
        ],
      });
      expect(saved.fixCycles).toBeUndefined();
    });
  });

  it('a binary conflict keeps the apply-conflict halt with no triage and no marker write', async () => {
    await withApplyRun({ 'bin.dat': 'a\0base\n' }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'bin.dat'), 'a\0ours\n');
      const state = await reviewedReadyState(run);
      writeFileSync(join(run.dir, 'bin.dat'), 'a\0theirs\n');

      const result = await apply(run, state);

      expect(result.outcome).toBe('halted');
      expect(vi.mocked(stagedProject.promoteStagedChanges)).not.toHaveBeenCalled();
      expect(read(run.ws, 'bin.dat')).toBe('a\0ours\n');
      expect(read(run.dir, 'bin.dat')).toBe('a\0theirs\n');
      const saved = savedState(run);
      expect(saved.phase).toBe('complete');
      expect(saved.pendingRecovery?.reason).toBe('apply-conflict');
      expect(saved.pendingRecovery?.files).toEqual(['bin.dat']);
      expect(saved.pendingRecovery?.details).toContain(
        'bin.dat · both sides changed a binary file',
      );
      expect(saved.pendingTriage).toBeUndefined();
      expect(saved.applyIntegrated).toEqual([
        { path: 'bin.dat', checkout: `file:${sha256Hex('a\0theirs\n')}:644`, workspace: null },
      ]);
      expect(saved.applyReview).toBeUndefined();
    });
  });

  it('a later Apply promotes the integrated path once the markers are resolved', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), lines('one', 'two', 'OURS', 'four', 'five'));
      const state = await reviewedReadyState(run);
      writeFileSync(join(run.dir, 'a.txt'), lines('one', 'two', 'THEIRS', 'four', 'five'));

      expect((await apply(run, state)).outcome).toBe('review');
      const resolved = lines('one', 'two', 'OURS+THEIRS', 'four', 'five');
      writeFileSync(join(run.ws, 'a.txt'), resolved);

      const queued = savedState(run);
      const fixed = transition(queued, { type: 'START_FIX_CYCLE' });
      const finished = transition(transition(fixed, { type: 'ALL_DONE' }), {
        type: 'REVIEW_DONE',
        reviewStatus: 'passed',
        candidate: await captureReviewedCandidate({
          projectDir: run.dir,
          sessionId: run.sessionId,
          workspace: run.workspace,
        }),
      });
      saveState({ projectDir: run.dir, sessionId: run.sessionId }, finished);
      vi.mocked(stagedProject.promoteStagedChanges).mockClear();
      expect(read(run.ws, 'a.txt')).toBe(resolved);

      const result = await apply(run, finished);

      expect(result.outcome).toBe('applied');
      expect(read(run.dir, 'a.txt')).toBe(resolved);
      const promote = vi.mocked(stagedProject.promoteStagedChanges);
      expect(promote).toHaveBeenCalledTimes(1);
      expect([...(promote.mock.calls[0]?.[0].files ?? [])]).toEqual(['a.txt']);
    });
  });

  it('override names the open findings and asks once', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), lines('ONE', 'two', 'three', 'four', 'five'));
      const ref = { projectDir: run.dir, sessionId: run.sessionId };
      const issue = buildReviewFailedRecoveryIssue({
        blocking: 1,
        phase: 'complete',
        createdAt: new Date().toISOString(),
        acceptAsIs: true,
      });
      expect(issue.availableActions).toContain('accept-as-is');
      const failed = makeWorkflowState({
        phase: 'complete',
        reviewStatus: 'failed',
        workspace: run.workspace,
        pendingRecovery: issue,
        review: {
          cycle: 0,
          at: new Date().toISOString(),
          outcome: 'fail',
          verification: [],
          verdict: {
            tasks: [],
            criteria: [],
            findings: [
              {
                id: 'F1',
                kind: 'defect',
                severity: 'blocking',
                taskId: null,
                file: 'a.txt',
                line: null,
                text: 'a.txt drops the error',
                acceptance: null,
                checkIds: [],
                criterionId: null,
              },
            ],
          },
        },
        reviewedCandidate: await captureReviewedCandidate({ ...ref, workspace: run.workspace }),
      });
      saveState(ref, failed);
      const { bus, events } = makeBusRecorder();

      const accepted = await applyRecoveryAction({
        ...ref,
        state: failed,
        action: 'accept-as-is',
        bus,
      });

      if (!accepted.ok) throw new Error(accepted.message);
      expect(accepted.state.acceptedAsIs?.findings).toEqual(['a.txt drops the error']);
      expect(accepted.state.pendingRecovery).toBeUndefined();
      expect(
        deriveRunStatus({ reviewNone: false, state: accepted.state, liveness: 'not-alive' }),
      ).toEqual({
        kind: 'ready-to-apply',
        override: true,
      });

      const asking = runApply({ wctx: { ...ref, bus }, state: accepted.state, reviewNone: false });
      expect(activeApply()).toBeUndefined();
      const asked = await asking;

      expect(asked.outcome).toBe('needs-confirmation');
      expect(read(run.dir, 'a.txt')).toBe(FIVE);
      expect(stagedProject.promoteStagedChanges).not.toHaveBeenCalled();
      expect(
        events.filter((event) => JSON.stringify(event).includes('a.txt drops the error')),
      ).toHaveLength(1);

      const confirmed = await runApply({
        wctx: { ...ref, bus },
        state: savedState(run),
        overrideConfirmed: true,
        reviewNone: false,
      });

      expect(confirmed.outcome).toBe('applied');
      expect(read(run.dir, 'a.txt')).toBe(lines('ONE', 'two', 'three', 'four', 'five'));
      expect(
        events.filter((event) => JSON.stringify(event).includes('a.txt drops the error')),
      ).toHaveLength(1);
      expect(JSON.stringify(events)).not.toMatch(/verified|verification passed|review passed/i);
    });
  });

  it.each([
    {
      acceptedAsIs: { findings: ['Review input is 9 characters'], note: 'Checked by hand.' },
      warning:
        'Run accepted as is with 1 open finding: Review input is 9 characters. Your note: Checked by hand. No review checked them;',
    },
    {
      acceptedAsIs: { findings: ['Missing test.'] },
      warning: 'Run accepted as is with 1 open finding: Missing test. No review checked them;',
    },
    {
      acceptedAsIs: {
        findings: ['Keep the old error'],
        note: 'The error type is public API',
        by: 'planner' as const,
      },
      warning:
        "Run accepted as is with 1 open finding: Keep the old error. Planner's note: The error type is public API. No review checked them;",
    },
    {
      acceptedAsIs: { findings: ['Is the cap right?'], note: 'Why review this?' },
      warning:
        'Run accepted as is with 1 open finding: Is the cap right? Your note: Why review this? No review checked them;',
    },
    {
      acceptedAsIs: {
        findings: ['Edge case missing\nUnicode input is not covered'],
        note: 'Checked\nby hand',
      },
      warning:
        'Run accepted as is with 1 open finding: Edge case missing Unicode input is not covered. Your note: Checked by hand. No review checked them;',
    },
    {
      acceptedAsIs: {
        findings: ['a'],
        redChecks: [{ id: 'V1', command: 'npm test', lastLine: 'Error: 2 specs failed' }],
      },
      warning:
        'Run accepted as is with 1 red check and 1 open finding: V1 failed · npm test · Error: 2 specs failed; a. The red checks still fail; Apply needs one confirmation (/run accept confirm).',
    },
    {
      acceptedAsIs: {
        findings: [],
        redChecks: [{ id: 'V1', command: 'npm test', lastLine: 'Error: 2 specs failed' }],
      },
      warning:
        'Run accepted as is with 1 red check: V1 failed · npm test · Error: 2 specs failed. The red checks still fail; Apply needs one confirmation (/run accept confirm).',
    },
    {
      acceptedAsIs: {
        findings: ['Missing test.'],
        redChecks: [
          { id: 'K004', lastLine: 'src/a.ts(3,1): TS2322.' },
          { id: 'V1', command: 'npm run lint &&\n  npm test' },
        ],
        note: 'Checked by hand',
      },
      warning:
        'Run accepted as is with 2 red checks and 1 open finding: K004 failed · src/a.ts(3,1): TS2322; V1 failed · npm run lint && npm test; Missing test. Your note: Checked by hand. The red checks still fail; Apply needs one confirmation (/run accept confirm).',
    },
  ])(
    'the override warning counts the red checks and the findings, and shows the note once: $warning',
    async ({ acceptedAsIs, warning }) => {
      await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), lines('ONE', 'two', 'three', 'four', 'five'));
        const ref = { projectDir: run.dir, sessionId: run.sessionId };
        const accepted = makeWorkflowState({
          phase: 'complete',
          reviewStatus: 'failed',
          workspace: run.workspace,
          acceptedAsIs: { at: new Date().toISOString(), ...acceptedAsIs },
          reviewedCandidate: await captureReviewedCandidate({ ...ref, workspace: run.workspace }),
        });
        saveState(ref, accepted);
        const { bus, events } = makeBusRecorder();

        const asked = await runApply({ wctx: { ...ref, bus }, state: accepted, reviewNone: false });

        expect(asked.outcome).toBe('needs-confirmation');
        const messages = events.flatMap((event) =>
          'message' in event && typeof event.message === 'string' ? [event.message] : [],
        );
        const warnings = messages.filter((message) => message.startsWith('Run accepted as is'));
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain(warning);
        expect(warnings[0]).not.toContain('..');
      });
    },
  );

  it('a task review skipped as is, then a passing final review: Apply asks nothing', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), lines('ONE', 'two', 'three', 'four', 'five'));
      const ref = { projectDir: run.dir, sessionId: run.sessionId };
      const halted = makeWorkflowState({
        phase: 'implementing',
        workspace: run.workspace,
        pendingRecovery: buildReviewInputTooLargeRecoveryIssue({
          phase: 'implementing',
          createdAt: new Date().toISOString(),
          failure: {
            kind: 'input-too-large',
            figures: { unit: 'characters', size: 9, limit: 5 },
            promptSize: { characters: 9 },
            changeFile: '.splitbrief/reviews/run-1.diff',
            workspaceDir: '/work',
          },
          tool: 'codex',
          acceptAsIs: true,
        }),
      });
      saveState(ref, halted);
      const { bus, events } = makeBusRecorder();
      const skipped = await applyRecoveryAction({
        ...ref,
        state: halted,
        action: 'accept-as-is',
        comment: plainUserMessage('Checked by hand.'),
        bus,
      });
      if (!skipped.ok) throw new Error(skipped.message);
      expect(skipped.state.phase).toBe('implementing');
      const passed = transition(transition(skipped.state, { type: 'ALL_DONE' }), {
        type: 'REVIEW_DONE',
        reviewStatus: 'passed',
        candidate: await captureReviewedCandidate({ ...ref, workspace: run.workspace }),
      });
      saveState(ref, passed);
      expect(deriveRunStatus({ reviewNone: false, state: passed, liveness: 'not-alive' })).toEqual({
        kind: 'ready-to-apply',
        override: false,
      });

      const result = await runApply({ wctx: { ...ref, bus }, state: passed, reviewNone: false });

      expect(result.outcome).toBe('applied');
      expect(JSON.stringify(events)).not.toContain('Run accepted as is');
    });
  });
});

describe('runApply with REVIEW None', { timeout: 60_000 }, () => {
  const noneConfig = makeNoValidationConfig({ reviewer: 'none', workflow: {} });

  async function readyAt(run: ApplyRun, reviewStatus: 'passed' | 'none'): Promise<WorkflowState> {
    const state = makeWorkflowState({
      phase: 'complete',
      reviewStatus,
      workspace: run.workspace,
      plan: { summary: 'Plan', decisions: [], criteria: [], checks: [], validation: null },
      tasks: [
        makeTask({
          id: 'T001',
          status: 'done',
          suggestedFiles: ['a.txt'],
          checks: [{ id: 'K1', kind: 'cmd', value: 'node --version' }],
        }),
      ],
      currentTaskIndex: 1,
      reviewedCandidate: await captureReviewedCandidate({
        projectDir: run.dir,
        sessionId: run.sessionId,
        workspace: run.workspace,
      }),
    });
    saveState({ projectDir: run.dir, sessionId: run.sessionId }, state);
    return state;
  }

  /** The re-entry after Apply sent the run back: the run loop under the config of that moment. */
  async function reenter(run: ApplyRun, config: Config, bus: EventBus) {
    const state = savedState(run);
    const isolation = makeWorktreeIsolation({ projectDir: run.dir, sessionId: run.sessionId });
    try {
      return await runTasksAndReview({
        wctx: makeWctx({
          projectDir: run.dir,
          sessionId: run.sessionId,
          config,
          isolation,
          bus,
        }),
        state,
        planning: { disposition: 'ready-for-tasks' as const, state, tasks: state.tasks },
        summaryBase: {
          feature: 'apply',
          startTime: 0,
          plannerTool: 'claude-code',
          implementerTool: 'ollama',
          projectDir: run.dir,
          sessionId: run.sessionId,
        },
        setTrackedState: vi.fn(),
        setCurrentTask: vi.fn(),
      });
    } finally {
      await isolation.dispose();
    }
  }

  const applyTexts = (events: EngineEvent[]): string[] =>
    events.flatMap((event) => (event.type === 'planner_text' ? [event.text] : []));

  it('None text conflict halts', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      const ours = lines('one', 'two', 'OURS', 'four', 'five');
      const theirs = lines('one', 'two', 'THEIRS', 'four', 'five');
      writeFileSync(join(run.ws, 'a.txt'), ours);
      const state = await readyAt(run, 'none');
      writeFileSync(join(run.dir, 'a.txt'), theirs);
      const { bus } = makeBusRecorder();
      const wctx = { projectDir: run.dir, sessionId: run.sessionId, bus };

      const result = await runApply({ wctx, state, reviewNone: true });

      expect(result.outcome).toBe('halted');
      expect(read(run.ws, 'a.txt')).toBe(ours);
      expect(read(run.dir, 'a.txt')).toBe(theirs);
      const saved = savedState(run);
      expect(saved.pendingRecovery?.reason).toBe('apply-conflict');
      expect(saved.pendingTriage).toBeUndefined();
      expect(saved.fixCycles).toEqual(state.fixCycles);
    });
  });

  it('None changed merge rechecks', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), lines('ONE', 'two', 'three', 'four', 'five'));
      const ready = await readyAt(run, 'none');
      writeFileSync(join(run.dir, 'a.txt'), lines('one', 'two', 'three', 'four', 'FIVE'));
      const { bus, events } = makeBusRecorder();
      const applyWctx = { projectDir: run.dir, sessionId: run.sessionId, bus };

      const applied = await runApply({ wctx: applyWctx, state: ready, reviewNone: true });

      expect(applied.outcome).toBe('review');
      expect(read(run.dir, 'a.txt')).toBe(lines('one', 'two', 'three', 'four', 'FIVE'));
      expect(read(run.ws, 'a.txt')).toBe(lines('ONE', 'two', 'three', 'four', 'FIVE'));
      expect(savedState(run).fixCycles).toEqual(ready.fixCycles);

      const ended = await reenter(run, noneConfig, bus);

      expect(ended.completed).toBe(true);
      expect(ended.state.reviewStatus).toBe('none');
      expect(ended.state.fixCycles).toEqual(ready.fixCycles);
      expect(events.some((event) => event.type === 'review_fix_started')).toBe(false);
      expect(
        deriveRunStatus({ reviewNone: false, state: ended.state, liveness: 'not-alive' }),
      ).toEqual({
        kind: 'ready-to-apply',
        override: false,
      });
    });
  });

  it('a run a seat reviewed halts on a text conflict and writes no markers when REVIEW is None at Apply', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      const ours = lines('one', 'two', 'OURS', 'four', 'five');
      const theirs = lines('one', 'two', 'THEIRS', 'four', 'five');
      writeFileSync(join(run.ws, 'a.txt'), ours);
      const state = await readyAt(run, 'passed');
      writeFileSync(join(run.dir, 'a.txt'), theirs);
      const { bus } = makeBusRecorder();

      const result = await runApply({
        wctx: { projectDir: run.dir, sessionId: run.sessionId, bus },
        state,
        reviewNone: true,
      });

      expect(result.outcome).toBe('halted');
      expect(read(run.ws, 'a.txt')).toBe(ours);
      expect(read(run.dir, 'a.txt')).toBe(theirs);
      const saved = savedState(run);
      expect(saved.pendingRecovery?.reason).toBe('apply-conflict');
      expect(saved.pendingTriage).toBeUndefined();
    });
  });

  it('a run a seat reviewed rechecks a changed merge with no review and no fix cycle when REVIEW is None at Apply', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), lines('ONE', 'two', 'three', 'four', 'five'));
      const ready = await readyAt(run, 'passed');
      writeFileSync(join(run.dir, 'a.txt'), lines('one', 'two', 'three', 'four', 'FIVE'));
      const { bus, events } = makeBusRecorder();

      const result = await runApply({
        wctx: { projectDir: run.dir, sessionId: run.sessionId, bus },
        state: ready,
        reviewNone: true,
      });

      expect(result.outcome).toBe('review');
      expect(applyTexts(events)).toEqual([
        'Your checkout changed 1 file this run also changed (a.txt); the merged result goes through its checks again before Apply.',
      ]);
      expect(fixCyclesOf(savedState(run)).used).toBe(fixCyclesOf(ready).used);
      expect(events.some((event) => event.type === 'review_fix_started')).toBe(false);
    });
  });

  it('a run that ended with REVIEW None reviews a changed merge again when a seat holds REVIEW at Apply', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), lines('ONE', 'two', 'three', 'four', 'five'));
      const ready = await readyAt(run, 'none');
      writeFileSync(join(run.dir, 'a.txt'), lines('one', 'two', 'three', 'four', 'FIVE'));
      const { bus, events } = makeBusRecorder();

      const result = await runApply({
        wctx: { projectDir: run.dir, sessionId: run.sessionId, bus },
        state: ready,
        reviewNone: false,
      });

      expect(result.outcome).toBe('review');
      expect(applyTexts(events)).toEqual([
        'Your checkout changed 1 file this run also changed (a.txt); the merged result goes through its checks and the review again before Apply.',
      ]);
      expect(fixCyclesOf(savedState(run)).used).toBe(fixCyclesOf(ready).used + 1);
      expect(events.some((event) => event.type === 'review_fix_started')).toBe(true);
    });
  });

  it('a move to None after Apply wrote conflict markers halts Apply until the markers are resolved', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      const theirs = lines('one', 'two', 'THEIRS', 'four', 'five');
      const resolved = lines('one', 'two', 'RESOLVED', 'four', 'five');
      writeFileSync(join(run.ws, 'a.txt'), lines('one', 'two', 'OURS', 'four', 'five'));
      const ready = await readyAt(run, 'passed');
      writeFileSync(join(run.dir, 'a.txt'), theirs);
      const { bus } = makeBusRecorder();
      const wctx = { projectDir: run.dir, sessionId: run.sessionId, bus };

      expect((await runApply({ wctx, state: ready, reviewNone: false })).outcome).toBe('review');
      expect(read(run.ws, 'a.txt')).toContain('<<<<<<< ours');
      const marked = await reenter(run, noneConfig, bus);
      expect(marked.state.reviewStatus).toBe('none');

      const first = await runApply({ wctx, state: marked.state, reviewNone: true });

      expect(first.outcome).toBe('halted');
      expect(savedState(run).pendingRecovery?.reason).toBe('apply-conflict');
      expect(read(run.dir, 'a.txt')).toBe(theirs);

      const unedited = await runApply({
        wctx,
        state: await choose(run, 'retry-same-worker'),
        reviewNone: true,
      });

      expect(unedited.outcome).toBe('halted');
      expect(read(run.dir, 'a.txt')).toBe(theirs);

      writeFileSync(join(run.ws, 'a.txt'), resolved);
      const rerun = await runApply({
        wctx,
        state: await choose(run, 'retry-same-worker'),
        reviewNone: true,
      });
      expect(rerun.outcome).toBe('review');
      const rechecked = await reenter(run, noneConfig, bus);
      const applied = await runApply({ wctx, state: rechecked.state, reviewNone: true });

      expect(applied.outcome).toBe('applied');
      expect(read(run.dir, 'a.txt')).toBe(resolved);
    });
  });
});

describe('runApply after a conflict halt', { timeout: 60_000 }, () => {
  const RUN_LOGO = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
  const CHECKOUT_LOGO = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xfe, 0xff]);

  /** The run adds `logo.bin`, the checkout adds its own, and the first Apply halts on it. */
  async function haltOnAddedLogo(run: ApplyRun): Promise<void> {
    writeFileSync(join(run.ws, 'logo.bin'), RUN_LOGO);
    const state = await reviewedReadyState(run);
    writeFileSync(join(run.dir, 'logo.bin'), CHECKOUT_LOGO);
    expect((await apply(run, state)).outcome).toBe('halted');
    expect(savedState(run).pendingRecovery?.details).toContain(
      'logo.bin · added on both sides with different content',
    );
  }

  it("Re-run Apply lands the run's version kept for a file added on both sides", async () => {
    await withApplyRun({ 'a.txt': 'base\n' }, { sessionId: SESSION_ID }, async (run) => {
      await haltOnAddedLogo(run);

      const result = await apply(run, await choose(run, 'retry-same-worker'));

      expect(result.outcome).toBe('applied');
      expect(readFileSync(join(run.dir, 'logo.bin'))).toEqual(RUN_LOGO);
      const backupId = savedState(run).applied?.backupId ?? '';
      expect((await readApplyBackup(run.dir, run.sessionId, backupId)).replaced).toContainEqual(
        expect.objectContaining({ path: 'logo.bin', sha256: sha256Hex(CHECKOUT_LOGO) }),
      );
    });
  });

  it("Re-run Apply lands the run's version kept for a binary file both sides changed", async () => {
    await withApplyRun({ 'bin.dat': 'a\0base\n' }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'bin.dat'), 'a\0ours\n');
      const state = await reviewedReadyState(run);
      writeFileSync(join(run.dir, 'bin.dat'), 'a\0theirs\n');
      expect((await apply(run, state)).outcome).toBe('halted');

      const result = await apply(run, await choose(run, 'retry-same-worker'));

      expect(result.outcome).toBe('applied');
      expect(read(run.dir, 'bin.dat')).toBe('a\0ours\n');
    });
  });

  it("Re-run Apply lands the run's side kept for a file deleted on one side and changed on the other", async () => {
    await withApplyRun(
      { 'gone.txt': 'base gone\n', 'kept.txt': 'base kept\n' },
      { sessionId: SESSION_ID },
      async (run) => {
        unlinkSync(join(run.ws, 'gone.txt'));
        writeFileSync(join(run.ws, 'kept.txt'), 'ours kept\n');
        const state = await reviewedReadyState(run);
        writeFileSync(join(run.dir, 'gone.txt'), 'theirs gone\n');
        unlinkSync(join(run.dir, 'kept.txt'));
        expect((await apply(run, state)).outcome).toBe('halted');
        expect(savedState(run).pendingRecovery?.files).toEqual(['gone.txt', 'kept.txt']);

        const result = await apply(run, await choose(run, 'retry-same-worker'));

        expect(result.outcome).toBe('applied');
        expect(existsSync(join(run.dir, 'gone.txt'))).toBe(false);
        expect(read(run.dir, 'kept.txt')).toBe('ours kept\n');
      },
    );
  });

  it('a combined version written in the workspace goes back to the review, then applies', async () => {
    await withApplyRun({ 'a.txt': 'base\n' }, { sessionId: SESSION_ID }, async (run) => {
      await haltOnAddedLogo(run);
      const combined = Buffer.concat([RUN_LOGO, CHECKOUT_LOGO]);
      writeFileSync(join(run.ws, 'logo.bin'), combined);

      const result = await apply(run, await choose(run, 'retry-same-worker'));

      expect(result.outcome).toBe('review');
      expect(savedState(run).applyReview?.merged.map((entry) => entry.path)).toEqual(['logo.bin']);
      expect(readFileSync(join(run.dir, 'logo.bin'))).toEqual(CHECKOUT_LOGO);
      expect((await apply(run, await passIntegrationReview(run))).outcome).toBe('applied');
      expect(readFileSync(join(run.dir, 'logo.bin'))).toEqual(combined);
    });
  });

  it('a checkout file changed after the halt is still a conflict', async () => {
    await withApplyRun({ 'a.txt': 'base\n' }, { sessionId: SESSION_ID }, async (run) => {
      await haltOnAddedLogo(run);
      const later = Buffer.from([0x00, 0x09, 0x09]);
      writeFileSync(join(run.dir, 'logo.bin'), later);

      const result = await apply(run, await choose(run, 'retry-same-worker'));

      expect(result.outcome).toBe('halted');
      expect(savedState(run).pendingRecovery?.files).toEqual(['logo.bin']);
      expect(readFileSync(join(run.dir, 'logo.bin'))).toEqual(later);
      expect(readFileSync(join(run.ws, 'logo.bin'))).toEqual(RUN_LOGO);
    });
  });

  it("a text file kept beside a binary file resolved to the checkout's version gets no conflict markers", async () => {
    await withApplyRun(
      { 'a.txt': FIVE, 'bin.dat': 'a\0base\n' },
      { sessionId: SESSION_ID },
      async (run) => {
        const ours = lines('one', 'two', 'OURS', 'four', 'five');
        writeFileSync(join(run.ws, 'a.txt'), ours);
        writeFileSync(join(run.ws, 'bin.dat'), 'a\0ours\n');
        const state = await reviewedReadyState(run);
        writeFileSync(join(run.dir, 'a.txt'), lines('one', 'two', 'THEIRS', 'four', 'five'));
        writeFileSync(join(run.dir, 'bin.dat'), 'a\0theirs\n');
        expect((await apply(run, state)).outcome).toBe('halted');
        expect(savedState(run).pendingRecovery?.files).toEqual(['a.txt', 'bin.dat']);
        writeFileSync(join(run.ws, 'bin.dat'), 'a\0theirs\n');

        const result = await apply(run, await choose(run, 'retry-same-worker'));

        expect(result.outcome).toBe('review');
        expect(read(run.ws, 'a.txt')).toBe(ours);
        const saved = savedState(run);
        expect(saved.pendingTriage).toBeUndefined();
        expect(saved.applyReview?.merged.map((entry) => entry.path)).toEqual(['bin.dat']);
        expect((await apply(run, await passIntegrationReview(run))).outcome).toBe('applied');
        expect(read(run.dir, 'a.txt')).toBe(ours);
        expect(read(run.dir, 'bin.dat')).toBe('a\0theirs\n');
      },
    );
  });

  it("deleting the run's added file in the workspace keeps the checkout's file", async () => {
    await withApplyRun({ 'a.txt': 'base\n' }, { sessionId: SESSION_ID }, async (run) => {
      await haltOnAddedLogo(run);
      unlinkSync(join(run.ws, 'logo.bin'));

      expect((await apply(run, await choose(run, 'retry-same-worker'))).outcome).toBe('review');
      expect((await apply(run, await passIntegrationReview(run))).outcome).toBe('applied');
      expect(readFileSync(join(run.dir, 'logo.bin'))).toEqual(CHECKOUT_LOGO);
    });
  });

  it("a binary file reverted to the base in the workspace keeps the checkout's version", async () => {
    await withApplyRun({ 'bin.dat': 'a\0base\n' }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'bin.dat'), 'a\0ours\n');
      const state = await reviewedReadyState(run);
      writeFileSync(join(run.dir, 'bin.dat'), 'a\0theirs\n');
      expect((await apply(run, state)).outcome).toBe('halted');
      writeFileSync(join(run.ws, 'bin.dat'), 'a\0base\n');

      expect((await apply(run, await choose(run, 'retry-same-worker'))).outcome).toBe('review');
      expect((await apply(run, await passIntegrationReview(run))).outcome).toBe('applied');
      expect(read(run.dir, 'bin.dat')).toBe('a\0theirs\n');
    });
  });

  it("conflict markers resolved back to the base keep the checkout's change", async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), lines('one', 'two', 'OURS', 'four', 'five'));
      const state = await reviewedReadyState(run);
      const theirs = lines('one', 'two', 'THEIRS', 'four', 'five');
      writeFileSync(join(run.dir, 'a.txt'), theirs);
      expect((await apply(run, state)).outcome).toBe('review');
      writeFileSync(join(run.ws, 'a.txt'), FIVE);
      const fixed = transition(savedState(run), { type: 'START_FIX_CYCLE' });
      const finished = transition(transition(fixed, { type: 'ALL_DONE' }), {
        type: 'REVIEW_DONE',
        reviewStatus: 'passed',
        candidate: await captureReviewedCandidate({
          projectDir: run.dir,
          sessionId: run.sessionId,
          workspace: run.workspace,
        }),
      });
      saveState({ projectDir: run.dir, sessionId: run.sessionId }, finished);

      const result = await apply(run, finished);

      expect(result.outcome).toBe('applied');
      expect(read(run.dir, 'a.txt')).toBe(theirs);
    });
  });

  it('a checkout file whose mode changed after the halt is still a conflict', async () => {
    await withApplyRun({ 'bin.dat': 'a\0base\n' }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'bin.dat'), 'a\0ours\n');
      const state = await reviewedReadyState(run);
      writeFileSync(join(run.dir, 'bin.dat'), 'a\0theirs\n');
      expect((await apply(run, state)).outcome).toBe('halted');
      chmodSync(join(run.dir, 'bin.dat'), 0o755);

      const result = await apply(run, await choose(run, 'retry-same-worker'));

      expect(result.outcome).toBe('halted');
      expect(read(run.dir, 'bin.dat')).toBe('a\0theirs\n');
      expect(statSync(join(run.dir, 'bin.dat')).mode & 0o777).toBe(0o755);
    });
  });

  /** The review fails, a fix brief makes `write()`, and the next review passes. */
  async function fixBriefThenPass(run: ApplyRun, write: () => void): Promise<WorkflowState> {
    write();
    const fixed = transition(savedState(run), { type: 'START_FIX_CYCLE' });
    saveState(
      { projectDir: run.dir, sessionId: run.sessionId },
      transition(fixed, { type: 'ALL_DONE' }),
    );
    return passIntegrationReview(run);
  }

  /** A fix brief resolves the conflict markers to `resolution`, and the next review judges it. */
  async function fixMarkers(run: ApplyRun, resolution: string): Promise<void> {
    writeFileSync(join(run.ws, 'a.txt'), resolution);
    const fixed = transition(transition(savedState(run), { type: 'START_FIX_CYCLE' }), {
      type: 'ALL_DONE',
    });
    saveState({ projectDir: run.dir, sessionId: run.sessionId }, fixed);
    bindApplyHandOffs(
      { projectDir: run.dir, sessionId: run.sessionId },
      fixed,
      await captureReviewedCandidate({
        projectDir: run.dir,
        sessionId: run.sessionId,
        workspace: run.workspace,
      }),
    );
  }

  it("a file resolved to the checkout's version stops Apply again when a later brief writes the run's version", async () => {
    await withApplyRun({ 'a.txt': 'base\n' }, { sessionId: SESSION_ID }, async (run) => {
      await haltOnAddedLogo(run);
      writeFileSync(join(run.ws, 'logo.bin'), CHECKOUT_LOGO);
      expect((await apply(run, await choose(run, 'retry-same-worker'))).outcome).toBe('review');
      const passed = await fixBriefThenPass(run, () =>
        writeFileSync(join(run.ws, 'logo.bin'), RUN_LOGO),
      );

      const result = await apply(run, passed);

      expect(result.outcome).toBe('halted');
      expect(savedState(run).pendingRecovery?.files).toEqual(['logo.bin']);
      expect(readFileSync(join(run.dir, 'logo.bin'))).toEqual(CHECKOUT_LOGO);
    });
  });

  it("a binary file set back to the base stops Apply again when a later brief writes the run's version", async () => {
    await withApplyRun({ 'bin.dat': 'a\0base\n' }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'bin.dat'), 'a\0ours\n');
      const state = await reviewedReadyState(run);
      writeFileSync(join(run.dir, 'bin.dat'), 'a\0theirs\n');
      expect((await apply(run, state)).outcome).toBe('halted');
      writeFileSync(join(run.ws, 'bin.dat'), 'a\0base\n');
      expect((await apply(run, await choose(run, 'retry-same-worker'))).outcome).toBe('review');
      const passed = await fixBriefThenPass(run, () =>
        writeFileSync(join(run.ws, 'bin.dat'), 'a\0ours\n'),
      );

      const result = await apply(run, passed);

      expect(result.outcome).toBe('halted');
      expect(read(run.dir, 'bin.dat')).toBe('a\0theirs\n');
    });
  });

  it('a combined version the review passed stops Apply again when a later brief changes it', async () => {
    await withApplyRun({ 'a.txt': 'base\n' }, { sessionId: SESSION_ID }, async (run) => {
      await haltOnAddedLogo(run);
      writeFileSync(join(run.ws, 'logo.bin'), Buffer.concat([RUN_LOGO, CHECKOUT_LOGO]));
      expect((await apply(run, await choose(run, 'retry-same-worker'))).outcome).toBe('review');
      const passed = await fixBriefThenPass(run, () =>
        writeFileSync(join(run.ws, 'logo.bin'), RUN_LOGO),
      );

      const result = await apply(run, passed);

      expect(result.outcome).toBe('halted');
      expect(readFileSync(join(run.dir, 'logo.bin'))).toEqual(CHECKOUT_LOGO);
    });
  });

  it("conflict markers resolved to keep both sides go back to the review when a later brief drops the checkout's change", async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      const ours = lines('one', 'two', 'OURS', 'four', 'five');
      writeFileSync(join(run.ws, 'a.txt'), ours);
      const state = await reviewedReadyState(run);
      const theirs = lines('one', 'two', 'THEIRS', 'four', 'five');
      writeFileSync(join(run.dir, 'a.txt'), theirs);
      expect((await apply(run, state)).outcome).toBe('review');
      await fixMarkers(run, lines('one', 'two', 'OURS', 'THEIRS', 'four', 'five'));
      const passed = await fixBriefThenPass(run, () => writeFileSync(join(run.ws, 'a.txt'), ours));

      const result = await apply(run, passed);

      expect(result.outcome).toBe('review');
      expect(read(run.dir, 'a.txt')).toBe(theirs);
      expect(read(run.ws, 'a.txt')).toContain('<<<<<<< ours');
    });
  });

  it('a marker resolution Apply sent back to the review gets conflict markers again when a later brief changes it', async () => {
    await withApplyRun(
      { 'a.txt': FIVE, 'b.txt': lines('x', 'y', 'z') },
      { sessionId: SESSION_ID },
      async (run) => {
        const ours = lines('one', 'two', 'OURS', 'four', 'five');
        writeFileSync(join(run.ws, 'a.txt'), ours);
        writeFileSync(join(run.ws, 'b.txt'), lines('X', 'y', 'z'));
        const state = await reviewedReadyState(run);
        const theirs = lines('one', 'two', 'THEIRS', 'four', 'five');
        writeFileSync(join(run.dir, 'a.txt'), theirs);
        expect((await apply(run, state)).outcome).toBe('review');
        await fixMarkers(run, lines('one', 'two', 'OURS', 'THEIRS', 'four', 'five'));
        const resolved = await passIntegrationReview(run);
        writeFileSync(join(run.dir, 'b.txt'), lines('x', 'y', 'Z'));
        expect((await apply(run, resolved)).outcome).toBe('review');
        const passed = await fixBriefThenPass(run, () =>
          writeFileSync(join(run.ws, 'a.txt'), ours),
        );

        const result = await apply(run, passed);

        expect(result.outcome).toBe('review');
        expect(read(run.dir, 'a.txt')).toBe(theirs);
        expect(read(run.ws, 'a.txt')).toContain('<<<<<<< ours');
      },
    );
  });
});

describe('the order of the steps of one Apply', { timeout: 60_000 }, () => {
  /** The parts of a state that Apply changes, with no time and no backup id. */
  function describeState(state: WorkflowState): string {
    return [
      state.phase,
      `r${state.stateRevision}`,
      state.applying !== undefined && 'applying',
      state.applied !== undefined && `applied ${state.applied.files.join(',')}`,
      state.pendingRecovery !== undefined &&
        `halt ${state.pendingRecovery.reason} ${state.pendingRecovery.status}`,
      state.applyReview !== undefined &&
        `review ${state.applyReview.merged.map((entry) => entry.path).join(',')}`,
      state.pendingTriage !== undefined && `triage ${state.pendingTriage.inputs.length}`,
      state.applyIntegrated !== undefined &&
        `handed ${state.applyIntegrated.map((record) => record.path).join(',')}`,
    ]
      .filter((part) => part !== false)
      .join(' ');
  }

  /**
   * Runs Apply and records each step that a user or a later run can see, in order: each event,
   * each tracked state, the backup and each entry written into the checkout or the workspace.
   * Each line ends with the state that state.json holds at that moment.
   */
  async function recordApply(run: ApplyRun, options: { refuse?: string } = {}) {
    const log: string[] = [];
    const step = (line: string) => log.push(`${line} | ${describeState(savedState(run))}`);
    const sideOf = (root: string) =>
      root === run.dir ? 'checkout' : root === run.ws ? 'workspace' : undefined;
    const actualEntry = await vi.importActual<
      typeof import('../approval/file-snapshots/entry/write.js')
    >('../approval/file-snapshots/entry/write.js');
    const actualBackup = await vi.importActual<typeof import('./backup.js')>('./backup.js');
    vi.mocked(entry.writeConfinedEntryOrLink).mockImplementation(async (root, path, ...rest) => {
      if (root === run.dir && path === options.refuse) throw new Error('disk full');
      await actualEntry.writeConfinedEntryOrLink(root, path, ...rest);
      const side = sideOf(root);
      if (side !== undefined) step(`write ${side} ${path}`);
    });
    vi.mocked(entry.writeConfinedEntry).mockImplementation(async (root, path, ...rest) => {
      await actualEntry.writeConfinedEntry(root, path, ...rest);
      const side = sideOf(root);
      if (side !== undefined) step(`write ${side} ${path}`);
    });
    vi.mocked(backup.writeApplyBackup).mockImplementation(async (input) => {
      const written = await actualBackup.writeApplyBackup(input);
      step(`backup ${written.kind} ${input.files.join(',')}`);
      return written;
    });
    const bus = createEventBus();
    bus.subscribe((event) =>
      step(
        event.type === 'warning' || event.type === 'error'
          ? `${event.type} ${event.code}`
          : event.type,
      ),
    );
    return {
      log,
      apply: (
        state: WorkflowState,
        more: { reviewNone?: boolean; overrideConfirmed?: boolean } = {},
      ) =>
        runApply({
          wctx: { projectDir: run.dir, sessionId: run.sessionId, bus },
          state,
          reviewNone: more.reviewNone ?? false,
          overrideConfirmed: more.overrideConfirmed,
          setTrackedState: (tracked) => step(`tracked ${describeState(tracked)}`),
        }),
    };
  }

  /** A run whose Apply wrote `a.txt`, then the disk refused `b.txt`: the apply-partial halt. */
  async function partialRun(run: ApplyRun): Promise<void> {
    writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
    writeFileSync(join(run.ws, 'b.txt'), 'ours b\n');
    const first = await recordApply(run, { refuse: 'b.txt' });
    expect((await first.apply(readyState(run))).outcome).toBe('halted');
  }

  it('a clean Apply merges into the workspace, backs up, records the start, writes the checkout, records the end, then closes the workspace', async () => {
    await withApplyRun(
      { 'a.txt': 'base a\n', 'b.txt': 'base b\n' },
      { sessionId: SESSION_ID },
      async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
        const state = await reviewedReadyState(run);
        writeFileSync(join(run.dir, 'b.txt'), 'user b\n');
        const recorded = await recordApply(run);

        const result = await recorded.apply(state);

        expect(recorded.log).toEqual([
          'apply_started | complete r0',
          'tracked complete r0 | complete r0',
          'write workspace b.txt | complete r0',
          'backup written a.txt | complete r0',
          'tracked complete r1 applying | complete r1 applying',
          'write checkout a.txt | complete r1 applying',
          'tracked complete r2 applied a.txt | complete r2 applied a.txt',
          'workspace_closed | complete r2 applied a.txt',
          'apply_finished | complete r2 applied a.txt',
        ]);
        expect(result.outcome).toBe('applied');
        expect(describeState(result.state)).toBe(describeState(savedState(run)));
        expect(read(run.dir, 'a.txt')).toBe('ours a\n');
        expect(read(run.dir, 'b.txt')).toBe('user b\n');
      },
    );
  });

  it('a text conflict merges into the workspace, writes the markers there, then records the review and says so, and leaves the checkout untouched', async () => {
    await withApplyRun(
      { 'a.txt': FIVE, 'b.txt': 'base b\n' },
      { sessionId: SESSION_ID },
      async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), lines('one', 'two', 'OURS', 'four', 'five'));
        const state = await reviewedReadyState(run);
        writeFileSync(join(run.dir, 'a.txt'), lines('one', 'two', 'THEIRS', 'four', 'five'));
        writeFileSync(join(run.dir, 'b.txt'), 'user b\n');
        const recorded = await recordApply(run);

        const result = await recorded.apply(state);

        expect(recorded.log).toEqual([
          'apply_started | complete r0',
          'tracked complete r0 | complete r0',
          'write workspace b.txt | complete r0',
          'write workspace a.txt | complete r0',
          'tracked final-review r1 review a.txt triage 1 handed a.txt | final-review r1 review a.txt triage 1 handed a.txt',
          'planner_text | final-review r1 review a.txt triage 1 handed a.txt',
          'apply_finished | final-review r1 review a.txt triage 1 handed a.txt',
        ]);
        expect(result.outcome).toBe('review');
        expect(describeState(result.state)).toBe(describeState(savedState(run)));
        expect(read(run.dir, 'a.txt')).toBe(lines('one', 'two', 'THEIRS', 'four', 'five'));
        expect(read(run.ws, 'a.txt')).toContain('<<<<<<< ours');
      },
    );
  });

  it('a conflict the review cannot take hands off the files, then names the halt and records it, and writes nothing', async () => {
    await withApplyRun(
      { 'a.txt': 'base a\n', 'gone.txt': 'old\n' },
      { sessionId: SESSION_ID },
      async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
        unlinkSync(join(run.ws, 'gone.txt'));
        const state = await reviewedReadyState(run);
        writeFileSync(join(run.dir, 'gone.txt'), 'edited\n');
        const recorded = await recordApply(run);

        const result = await recorded.apply(state);

        expect(recorded.log).toEqual([
          'apply_started | complete r0',
          'tracked complete r0 | complete r0',
          'error apply_conflict | complete r0',
          'recovery_prompted | complete r1 halt apply-conflict awaiting-user handed gone.txt',
          'tracked complete r1 halt apply-conflict awaiting-user handed gone.txt | complete r1 halt apply-conflict awaiting-user handed gone.txt',
          'apply_finished | complete r1 halt apply-conflict awaiting-user handed gone.txt',
        ]);
        expect(result.outcome).toBe('halted');
        expect(describeState(result.state)).toBe(describeState(savedState(run)));
        expect(read(run.dir, 'a.txt')).toBe('base a\n');
        expect(read(run.dir, 'gone.txt')).toBe('edited\n');
      },
    );
  });

  it.each([
    ['a seat review', false, ['review_fix_started | final-review r1 review a.txt']],
    ['REVIEW None', true, []],
  ])(
    'a merge that changes the reviewed files under %s writes the workspace, then records the recheck and says so',
    async (_, reviewNone, fixCycle) => {
      await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), lines('ONE', 'two', 'three', 'four', 'five'));
        const state = await reviewedReadyState(run);
        writeFileSync(join(run.dir, 'a.txt'), lines('one', 'two', 'three', 'four', 'FIVE'));
        const recorded = await recordApply(run);

        const result = await recorded.apply(state, { reviewNone });

        expect(recorded.log).toEqual([
          'apply_started | complete r0',
          'tracked complete r0 | complete r0',
          'write workspace a.txt | complete r0',
          'tracked final-review r1 review a.txt | final-review r1 review a.txt',
          ...fixCycle,
          'planner_text | final-review r1 review a.txt',
          'apply_finished | final-review r1 review a.txt',
        ]);
        expect(result.outcome).toBe('review');
        expect(describeState(result.state)).toBe(describeState(savedState(run)));
        expect(read(run.dir, 'a.txt')).toBe(lines('one', 'two', 'three', 'four', 'FIVE'));
      });
    },
  );

  it('a write the disk refuses after the first file records the start before the first write, then names and records the partial halt', async () => {
    await withApplyRun(
      { 'a.txt': 'base a\n', 'b.txt': 'base b\n' },
      { sessionId: SESSION_ID },
      async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
        writeFileSync(join(run.ws, 'b.txt'), 'ours b\n');
        const recorded = await recordApply(run, { refuse: 'b.txt' });

        const result = await recorded.apply(readyState(run));

        expect(recorded.log).toEqual([
          'apply_started | complete r0',
          'tracked complete r0 | complete r0',
          'backup written a.txt,b.txt | complete r0',
          'tracked complete r1 applying | complete r1 applying',
          'write checkout a.txt | complete r1 applying',
          'error apply_partial | complete r1 applying',
          'recovery_prompted | complete r2 applying halt apply-partial awaiting-user',
          'tracked complete r2 applying halt apply-partial awaiting-user | complete r2 applying halt apply-partial awaiting-user',
          'apply_finished | complete r2 applying halt apply-partial awaiting-user',
        ]);
        expect(result.outcome).toBe('halted');
        expect(describeState(result.state)).toBe(describeState(savedState(run)));
        expect(read(run.dir, 'a.txt')).toBe('ours a\n');
        expect(read(run.dir, 'b.txt')).toBe('base b\n');
      },
    );
  });

  it('a backup the disk refuses throws before Apply records a start or writes the checkout, and Apply still ends', async () => {
    await withApplyRun({ 'a.txt': 'base a\n' }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
      const state = readyState(run);
      const recorded = await recordApply(run);
      refusedOpen.pattern = /\.blob\.[0-9a-f]{16}\.tmp$/;

      const thrown = await recorded.apply(state).then(
        () => undefined,
        (err: unknown) => err,
      );

      expect(thrown).toMatchObject({ code: 'ENOSPC' });
      expect(recorded.log).toEqual([
        'apply_started | complete r0',
        'tracked complete r0 | complete r0',
        'apply_finished | complete r0',
      ]);
      expect(read(run.dir, 'a.txt')).toBe('base a\n');
    });
  });

  it('an Apply a stop cut halts on what the checkout holds and writes nothing', async () => {
    await withApplyRun(
      { 'a.txt': 'base a\n', 'b.txt': 'base b\n' },
      { sessionId: SESSION_ID },
      async (run) => {
        await partialRun(run);
        const cut = { ...savedState(run), pendingRecovery: undefined };
        saveState({ projectDir: run.dir, sessionId: run.sessionId }, cut);
        const recorded = await recordApply(run);

        const result = await recorded.apply(cut);

        expect(recorded.log).toEqual([
          'apply_started | complete r2 applying',
          'error apply_partial | complete r2 applying',
          'recovery_prompted | complete r3 applying halt apply-partial awaiting-user',
          'tracked complete r3 applying halt apply-partial awaiting-user | complete r3 applying halt apply-partial awaiting-user',
          'apply_finished | complete r3 applying halt apply-partial awaiting-user',
        ]);
        expect(result.outcome).toBe('halted');
        expect(describeState(result.state)).toBe(describeState(savedState(run)));
        expect(read(run.dir, 'a.txt')).toBe('ours a\n');
        expect(read(run.dir, 'b.txt')).toBe('base b\n');
      },
    );
  });

  it('Restore puts back the checkout, then records the restore and the answer, says so, and goes no further', async () => {
    await withApplyRun(
      { 'a.txt': 'base a\n', 'b.txt': 'base b\n' },
      { sessionId: SESSION_ID },
      async (run) => {
        await partialRun(run);
        const answered = await choose(run, 'restore-backup');
        const recorded = await recordApply(run);

        const result = await recorded.apply(answered);

        expect(recorded.log).toEqual([
          'apply_started | complete r3 applying halt apply-partial applying',
          'write checkout a.txt | complete r3 applying halt apply-partial applying',
          'tracked complete r4 halt apply-partial applying | complete r4 halt apply-partial applying',
          'tracked complete r5 | complete r5',
          'recovery_resolved | complete r5',
          'planner_text | complete r5',
          'apply_finished | complete r5',
        ]);
        expect(result.outcome).toBe('restored');
        expect(describeState(result.state)).toBe(describeState(savedState(run)));
        expect(read(run.dir, 'a.txt')).toBe('base a\n');
        expect(read(run.dir, 'b.txt')).toBe('base b\n');
      },
    );
  });

  it('Retry records the answer, then writes the files that are left after the start record', async () => {
    await withApplyRun(
      { 'a.txt': 'base a\n', 'b.txt': 'base b\n' },
      { sessionId: SESSION_ID },
      async (run) => {
        await partialRun(run);
        const answered = await choose(run, 'retry-same-worker');
        const recorded = await recordApply(run);

        const result = await recorded.apply(answered);

        expect(recorded.log).toEqual([
          'apply_started | complete r3 applying halt apply-partial applying',
          'tracked complete r4 applying | complete r4 applying',
          'recovery_resolved | complete r4 applying',
          'tracked complete r4 applying | complete r4 applying',
          'backup written b.txt | complete r4 applying',
          'tracked complete r5 applying | complete r5 applying',
          'write checkout b.txt | complete r5 applying',
          'tracked complete r6 applied b.txt | complete r6 applied b.txt',
          'workspace_closed | complete r6 applied b.txt',
          'apply_finished | complete r6 applied b.txt',
        ]);
        expect(result.outcome).toBe('applied');
        expect(describeState(result.state)).toBe(describeState(savedState(run)));
        expect(read(run.dir, 'a.txt')).toBe('ours a\n');
        expect(read(run.dir, 'b.txt')).toBe('ours b\n');
      },
    );
  });

  it('a halt you have not answered stops Apply before it reads, records or writes anything', async () => {
    await withApplyRun(
      { 'a.txt': 'base a\n', 'b.txt': 'base b\n' },
      { sessionId: SESSION_ID },
      async (run) => {
        await partialRun(run);
        const halted = savedState(run);
        const recorded = await recordApply(run);

        const result = await recorded.apply(halted);

        expect(recorded.log).toEqual([
          'apply_started | complete r2 applying halt apply-partial awaiting-user',
          'warning recovery_pending_unresolved | complete r2 applying halt apply-partial awaiting-user',
          'apply_finished | complete r2 applying halt apply-partial awaiting-user',
        ]);
        expect(result.outcome).toBe('halted');
        expect(result.state).toBe(halted);
        expect(read(run.dir, 'b.txt')).toBe('base b\n');
      },
    );
  });

  it('a run accepted as is with no confirmation asks before Apply starts, and records and writes nothing', async () => {
    await withApplyRun({ 'a.txt': 'base a\n' }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
      const accepted = {
        ...readyState(run),
        acceptedAsIs: { at: '2026-11-15T10:00:00.000Z', findings: ['a.txt drops the error'] },
      };
      saveState({ projectDir: run.dir, sessionId: run.sessionId }, accepted);
      const recorded = await recordApply(run);

      const result = await recorded.apply(accepted);

      expect(recorded.log).toEqual(['warning apply_override_unconfirmed | complete r0']);
      expect(result.outcome).toBe('needs-confirmation');
      expect(result.state).toBe(accepted);
      expect(read(run.dir, 'a.txt')).toBe('base a\n');
    });
  });
});
