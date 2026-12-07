import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type ApplyRun, withApplyRun } from '#testing/helpers/apply-run.js';
import { enableDebugLog, loggedDiagnostics } from '#testing/helpers/debug-log.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { makeWorkflowState, RUN_CREW } from '#testing/helpers/factories/workflow-state.js';
import { makeBusRecorder } from '#testing/helpers/orchestrator-factories.js';
import { SESSION_LOG_FILE, sessionDir } from '../../../core/paths.js';
import { readRunRecord } from '../../../core/sessions/run/record-io.js';
import { saveState } from '#testing/helpers/state-ops.js';
import * as stagedProject from '../approval/staged-project/promote.js';
import { activeApply, awaitActiveWorkflowShutdown } from '../session-lifecycle/shutdown.js';
import { runApplyAtRest } from './at-rest.js';
import { undoApply } from './restore.js';
import * as backup from './backup.js';
import * as lockfile from '../../../core/sessions/lock/file.js';
import { resetLoggerForTests } from '../../../lib/logger.js';

vi.mock('../approval/staged-project/promote.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../approval/staged-project/promote.js')>();
  return { ...actual, promoteStagedChanges: vi.fn(actual.promoteStagedChanges) };
});
vi.mock('../../../core/sessions/lock/file.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../core/sessions/lock/file.js')>();
  return { ...actual, markExited: vi.fn(actual.markExited) };
});
vi.mock('./backup.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./backup.js')>();
  return { ...actual, writeApplyBackup: vi.fn(actual.writeApplyBackup) };
});

const SESSION_ID = '2026-10-18-apply-at-rest-test';

/** Holds one Apply step at its entry until released, then runs the real step. */
function holdStep<A extends unknown[], R>(
  mocked: { mockImplementation: (fn: (...args: A) => Promise<R>) => unknown },
  actual: (...args: A) => Promise<R>,
) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  mocked.mockImplementation(async (...args: A) => {
    entered.resolve();
    await release.promise;
    return actual(...args);
  });
  return { entered: entered.promise, release: () => release.resolve() };
}

function applyAtRest(run: ApplyRun) {
  const state = makeWorkflowState({
    ...RUN_CREW,
    phase: 'complete',
    reviewStatus: 'passed',
    workspace: run.workspace,
  });
  saveState({ projectDir: run.dir, sessionId: run.sessionId }, state);
  return () =>
    runApplyAtRest({
      wctx: { projectDir: run.dir, sessionId: run.sessionId, bus: makeBusRecorder().bus },
      state,
      reviewNone: false,
    });
}

const actualStaged = await vi.importActual<typeof import('../approval/staged-project/promote.js')>(
  '../approval/staged-project/promote.js',
);
const actualBackup = await vi.importActual<typeof import('./backup.js')>('./backup.js');
const actualLockfile = await vi.importActual<typeof import('../../../core/sessions/lock/file.js')>(
  '../../../core/sessions/lock/file.js',
);

beforeEach(() => {
  vi.mocked(stagedProject.promoteStagedChanges)
    .mockReset()
    .mockImplementation(actualStaged.promoteStagedChanges);
  vi.mocked(backup.writeApplyBackup).mockReset().mockImplementation(actualBackup.writeApplyBackup);
  vi.mocked(lockfile.markExited).mockReset().mockImplementation(actualLockfile.markExited);
});

describe('runApplyAtRest', () => {
  it('holds the run while its Apply writes: running, awaited by shutdown, refused a second time', async () => {
    await withApplyRun(
      { 'a.txt': 'one\n' },
      { sessionId: SESSION_ID, strategy: 'staged-copy' },
      async (run) => {
        writeFileSync(join(run.ws, 'new.txt'), 'created\n');
        const ref = { projectDir: run.dir, sessionId: run.sessionId };
        const backupStep = holdStep(
          vi.mocked(backup.writeApplyBackup),
          actualBackup.writeApplyBackup,
        );
        const promoteStep = holdStep(
          vi.mocked(stagedProject.promoteStagedChanges),
          actualStaged.promoteStagedChanges,
        );
        const start = applyAtRest(run);

        const applying = start();
        await backupStep.entered;
        expect(readRunRecord(ref, false).status).toEqual({ kind: 'running' });

        backupStep.release();
        await promoteStep.entered;
        expect(readRunRecord(ref, false).status).toEqual({ kind: 'running' });

        let shutDown = false;
        const shutdown = awaitActiveWorkflowShutdown().then(() => {
          shutDown = true;
        });
        await expect(start()).rejects.toMatchObject({
          kind: 'workflow-session-already-live',
          message: `Run ${SESSION_ID} is still running. Stop it in the window that runs it, then run 'splitbrief continue ${SESSION_ID} --project ${ref.projectDir}'.`,
        });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(shutDown).toBe(false);
        expect(activeApply()).toBeDefined();

        promoteStep.release();
        expect((await applying).outcome).toBe('applied');
        await shutdown;
        expect(activeApply()).toBeUndefined();
        expect(readRunRecord(ref, false).status).toEqual({ kind: 'closed', as: 'applied' });
      },
    );
  });

  it('rejects a stale Apply selection once the same run has already applied', async () => {
    await withApplyRun({ 'a.txt': 'base\n' }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), 'run result\n');
      const start = applyAtRest(run);
      expect((await start()).outcome).toBe('applied');

      await expect(start()).rejects.toMatchObject({ kind: 'apply-not-ready' });
      expect(readFileSync(join(run.dir, 'a.txt'), 'utf8')).toBe('run result\n');
    });
  });

  it('asks again when a stale Apply confirmation was for earlier review findings', async () => {
    await withApplyRun({ 'a.txt': 'base\n' }, { sessionId: SESSION_ID }, async (run) => {
      const ref = { projectDir: run.dir, sessionId: run.sessionId };
      writeFileSync(join(run.ws, 'a.txt'), 'run result\n');
      const selected = makeWorkflowState({
        ...RUN_CREW,
        phase: 'complete',
        reviewStatus: 'failed',
        workspace: run.workspace,
        acceptedAsIs: { at: '2026-11-18T12:00:00Z', findings: ['F1'] },
      });
      saveState(ref, selected);
      const acceptedAsIs = { at: '2026-11-18T12:01:00Z', findings: ['F2'] };
      saveState(ref, { ...selected, acceptedAsIs });

      const result = await runApplyAtRest({
        wctx: { ...ref, bus: makeBusRecorder().bus },
        state: selected,
        reviewNone: false,
        overrideConfirmed: true,
      });

      expect(result).toMatchObject({ outcome: 'needs-confirmation', state: { acceptedAsIs } });
      expect(readFileSync(join(run.dir, 'a.txt'), 'utf8')).toBe('base\n');
    });
  });

  it('rejects a stale Undo selection without undoing a later edit in the checkout', async () => {
    await withApplyRun({ 'a.txt': 'base\n' }, { sessionId: SESSION_ID }, async (run) => {
      const target = join(run.dir, 'a.txt');
      const ref = { projectDir: run.dir, sessionId: run.sessionId };
      writeFileSync(join(run.ws, 'a.txt'), 'run result\n');
      const applied = await applyAtRest(run)();
      expect(applied.outcome).toBe('applied');
      expect((await undoApply(ref, applied.state)).restored).toEqual(['a.txt']);
      writeFileSync(target, 'run result\n');

      const rejected = await undoApply(ref, applied.state).catch((cause: unknown) => cause);

      expect(readFileSync(target, 'utf8')).toBe('run result\n');
      expect(rejected).toMatchObject({
        kind: 'apply-not-undoable',
        message: 'Apply already undone.',
      });
    });
  });

  it('closes the applied run with the time it ran and the time of each stage', async () => {
    await withApplyRun(
      { 'a.txt': 'one\n' },
      { sessionId: SESSION_ID, strategy: 'staged-copy' },
      async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), 'two\n');
        const start = applyAtRest(run);
        const log = [
          ['workflow_started', '2026-10-19T10:00:00.000Z', 'planning'],
          ['task_started', '2026-10-19T10:01:00.000Z', 'implementing'],
          ['review_started', '2026-10-19T10:03:00.000Z', 'final-review'],
          ['workflow_complete', '2026-10-19T10:03:30.000Z', 'complete'],
        ].map(([type, ts, phase]) => JSON.stringify({ kind: 'event', ts, type, phase, data: {} }));
        writeFileSync(join(sessionDir(run.dir, run.sessionId), SESSION_LOG_FILE), log.join('\n'));

        expect((await start()).outcome).toBe('applied');

        const record = readRunRecord({ projectDir: run.dir, sessionId: run.sessionId }, false);
        expect(record.status).toEqual({ kind: 'closed', as: 'applied' });
        expect(record.summary).toMatchObject({
          activeTime: 210_000,
          phaseTimings: { planning: 60_000, implementing: 120_000, review: 30_000 },
        });
      },
    );
  });

  it('names the run lock once when the closed run cannot release it', async () => {
    await withApplyRun(
      { 'a.txt': 'one\n' },
      { sessionId: SESSION_ID, strategy: 'staged-copy' },
      async (run) => {
        writeFileSync(join(run.ws, 'a.txt'), 'two\n');
        vi.mocked(lockfile.markExited).mockRejectedValueOnce(
          Object.assign(new Error("EACCES: permission denied, open '/x/lockfile.json'"), {
            code: 'EACCES',
          }),
        );
        const logDir = createTempDir('apply-at-rest-log');
        enableDebugLog(logDir);

        try {
          expect((await applyAtRest(run)()).outcome).toBe('applied');
          expect(loggedDiagnostics(logDir)).toEqual([
            `Could not release the run lock: permission denied · .splitbrief/sessions/${SESSION_ID}/lockfile.json · other SPLITBRIEF processes may have to wait for this process to exit`,
          ]);
        } finally {
          resetLoggerForTests();
          cleanupTempDir(logDir);
        }
        expect(
          readRunRecord({ projectDir: run.dir, sessionId: run.sessionId }, false).status,
        ).toEqual({
          kind: 'closed',
          as: 'applied',
        });
      },
    );
  });
});
