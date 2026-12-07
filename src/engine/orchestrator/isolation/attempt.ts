import { join, relative } from 'node:path';
import { z } from 'zod';
import { sessionDir } from '../../../core/paths.js';
import {
  ChangedFilesSnapshotSchema,
  type ChangedFilesSnapshot,
} from '../../../core/schemas/workflow/changed-files.js';
import { TaskIdSchema, type Task } from '../../../core/schemas/task.js';
import { readSessionFileConfined } from '../../../core/sessions/confinement.js';
import type { SessionRef } from '../../../core/types/session-ref.js';
import { assertPathConfined } from '../../../lib/fs/confinement.js';
import { writeConfinedSecureFileAsync } from '../../../lib/fs/secure.js';
import { readCheckoutFingerprint } from './checkout-entries.js';
import { sessionError } from '../../../core/sessions/errors.js';
import { protectedWriteClass } from '../approval/action-classifier.js';
import { getChangedFilesSinceSnapshot } from '../approval/file-snapshots/changed-since.js';
import { keptAtAttemptStart } from '../kept-work.js';
import { prepareWorktreeAcquisition } from './acquisition.js';
import { trackOperation } from './dispose.js';
import { captureWorkspaceSnapshot, restorableFiles } from './entry-snapshot.js';
import { open, saveRecord } from './open.js';
import { readWorkspaceRecord, retentionError } from './retention.js';
import {
  assertAttemptDir,
  queueCleanup,
  restoreAttempt,
  revertAttempt,
  settledCleanup,
} from './revert.js';
import type { AttemptBrief, AttemptWorkspace, RunIsolation, RunIsolationState } from './types.js';

const CHECKOUT_APPROVAL_FILE = 'checkout-approval.json';
const CheckoutApprovalSchema = z
  .object({
    taskId: TaskIdSchema,
    revision: z.number().int().positive(),
    snapshot: ChangedFilesSnapshotSchema.extend({ restoreFiles: z.array(z.string()) }),
  })
  .nullable();

export async function pendingCheckoutApproval(ref: SessionRef, task: Task) {
  const content = await readSessionFileConfined(
    sessionDir(ref.projectDir, ref.sessionId),
    CHECKOUT_APPROVAL_FILE,
  );
  if (content === null) return undefined;
  const record = CheckoutApprovalSchema.parse(JSON.parse(content));
  if (record?.taskId !== task.id || record.revision !== (task.revision ?? 1)) return undefined;
  for (const file of record.snapshot.restoreFiles) assertPathConfined(file, ref.projectDir);
  return record.snapshot;
}

function writeCheckoutApproval(ref: SessionRef, record: z.infer<typeof CheckoutApprovalSchema>) {
  const path = join(sessionDir(ref.projectDir, ref.sessionId), CHECKOUT_APPROVAL_FILE);
  return writeConfinedSecureFileAsync(
    ref.projectDir,
    relative(ref.projectDir, path),
    `${JSON.stringify(record)}\n`,
  );
}

export function saveCheckoutApproval(
  ref: SessionRef,
  task: Task,
  snapshot: ChangedFilesSnapshot & { restoreFiles: string[] },
) {
  return writeCheckoutApproval(ref, { taskId: task.id, revision: task.revision ?? 1, snapshot });
}

export function clearPendingCheckoutApproval(ref: SessionRef): Promise<void> {
  return writeCheckoutApproval(ref, null);
}

/** The snapshot of the attempt a stopped run kept in its worktree for Continue, while it is kept. */
async function retainedAttemptSnapshot(
  state: RunIsolationState,
): Promise<ChangedFilesSnapshot | undefined> {
  const { projectDir, sessionId } = state.opts;
  const previous = state.retainedAttempt ?? (await readWorkspaceRecord({ projectDir, sessionId }));
  return previous?.retained === true ? previous.snapshot : undefined;
}

/**
 * The brief's files that stay when nothing is put back, counted as the brief starts and without
 * acquiring its attempt. They include the files of the attempt the run holds for it, the
 * worktree's retained one or the checkout's one that waits on approval, which nothing puts back
 * before the attempt is acquired. Undefined before the run opens its workspace, and when the
 * workspace cannot be read.
 */
export async function keptAtBriefStart(
  state: RunIsolationState,
  brief: AttemptBrief,
): Promise<number | undefined> {
  const opened = state.runWorkspace;
  if (opened === undefined) return undefined;
  await state.pendingCleanup;
  const { projectDir, sessionId } = state.opts;
  try {
    const held =
      opened.kind === 'checkout'
        ? await pendingCheckoutApproval({ projectDir, sessionId }, brief.task)
        : await retainedAttemptSnapshot(state);
    return (await keptAtAttemptStart(opened.projectDir, brief, held, state.opts))?.kept;
  } catch {
    return undefined;
  }
}

export function acquire(
  state: RunIsolationState,
  input: Parameters<RunIsolation['acquire']>[0],
): Promise<AttemptWorkspace> {
  if (state.disposed) return Promise.reject(retentionError.unavailable());
  const operation = state.acquisitionQueue.then(() => acquireWorkspace(state, input));
  state.acquisitionQueue = operation.catch(() => undefined);
  return trackOperation(state, operation);
}

async function acquireWorkspace(
  state: RunIsolationState,
  input: Parameters<RunIsolation['acquire']>[0],
): Promise<AttemptWorkspace> {
  const { projectDir, sessionId, warningPublisher } = state.opts;
  const ref = { projectDir, sessionId };
  const { task } = input.brief;
  const opened = await open(state, { config: input.config });
  const dir = opened.projectDir;
  const inCheckout = opened.kind === 'checkout';
  await settledCleanup(state);
  await assertAttemptDir(state, dir);
  if (state.disposed) throw retentionError.unavailable();
  const retained = inCheckout ? undefined : await retainedAttemptSnapshot(state);
  if (retained !== undefined && input.resume !== true)
    await revertAttempt(state, dir, retained, input.brief);
  const resumed = retained !== undefined && input.resume === true;
  const pendingApproval =
    inCheckout && input.resume === true ? await pendingCheckoutApproval(ref, task) : undefined;
  const targetBaseline = inCheckout
    ? undefined
    : (
        await prepareWorktreeAcquisition({
          projectDir,
          sessionId,
          worktreeDir: dir,
          initialTargetBaseline: undefined,
          pinned: state.pinned,
        })
      ).targetBaseline;
  const snapshot = resumed
    ? retained
    : (pendingApproval ?? (await captureWorkspaceSnapshot(dir, ref)));
  const keptAtStart = (await keptAtAttemptStart(dir, input.brief, snapshot, ref))?.afterPutBack;
  const sandboxEnv = resumed
    ? await state.sandboxEnvs.resumedEnv(dir, input.role, input.config)
    : await state.sandboxEnvs.workspaceEnv(
        dir,
        input.role,
        input.config,
        inCheckout ? sessionDir(projectDir, sessionId) : dir,
      );
  await assertAttemptDir(state, dir);
  if (state.disposed) throw retentionError.unavailable();
  let preserved = false;
  const workspace: AttemptWorkspace = {
    projectDir: dir,
    sandboxEnv,
    snapshot,
    keptAtStart,
    targetBaseline,
    changeDetection: 'file-hashes',
    changedFiles: () =>
      pendingApproval === undefined
        ? getChangedFilesSinceSnapshot(dir, snapshot, ref)
        : restorableFiles(dir, pendingApproval, ref),
    ...(!inCheckout && {
      recordIsolatedBuildWrites: async (files: readonly string[]) => {
        const protectedFiles = files.filter((file) => protectedWriteClass(file, dir) !== null);
        if (protectedFiles.length === 0) return;
        snapshot.protectedEntries ??= {};
        for (const file of protectedFiles) {
          const fingerprint = await readCheckoutFingerprint(dir, file);
          if (fingerprint === undefined) delete snapshot.protectedEntries[file];
          else snapshot.protectedEntries[file] = { source: 'writer', fingerprint };
        }
        try {
          await saveRecord(state, workspace, false);
        } catch (cause) {
          throw sessionError.fileNotSaved('retained-workspace.json', cause);
        }
      },
    }),
    cleanup: () => {
      if (state.disposed || preserved || state.ownedWorkspace !== workspace) return;
      queueCleanup(state, dir, snapshot, input.brief);
    },
    revert: async () => {
      if (state.disposed || state.ownedWorkspace !== workspace) throw retentionError.unavailable();
      await settledCleanup(state);
      return revertAttempt(state, dir, snapshot, input.brief);
    },
    discard: async (files) => {
      if (state.disposed || state.ownedWorkspace !== workspace) throw retentionError.unavailable();
      await settledCleanup(state);
      const { restoredFiles, savedTo, keptPaths } = await restoreAttempt(
        state,
        dir,
        snapshot,
        files,
      );
      if (inCheckout && snapshot.restoreFiles !== undefined) {
        snapshot.restoreFiles = snapshot.restoreFiles.filter((file) => !files.includes(file));
      }
      const kept = await keptAtAttemptStart(dir, input.brief, undefined, ref);
      return { restoredFiles, savedTo, keptPaths, briefKept: kept?.kept };
    },
    retain: () => {
      if (state.disposed || state.ownedWorkspace !== workspace)
        return Promise.reject(retentionError.unavailable());
      preserved = true;
      return trackOperation(
        state,
        (async () => {
          try {
            await assertAttemptDir(state, dir);
            if (state.disposed || state.ownedWorkspace !== workspace)
              throw retentionError.unavailable();
            if (inCheckout) {
              const restoreFiles = snapshot.restoreFiles ?? [];
              if (restoreFiles.some((path) => protectedWriteClass(path, dir) !== null)) {
                await saveCheckoutApproval(ref, task, { ...snapshot, restoreFiles });
              } else if (pendingApproval !== undefined) {
                await clearPendingCheckoutApproval(ref);
              }
            } else {
              snapshot.restoreFiles ??= await getChangedFilesSinceSnapshot(dir, snapshot, ref);
              await saveRecord(state, workspace, true);
            }
          } catch (cause) {
            const failure = retentionError.failed(dir, cause);
            warningPublisher?.(failure.message);
            throw failure;
          }
        })(),
      );
    },
  };
  if (!inCheckout) await saveRecord(state, workspace, false);
  state.retainedAttempt = null;
  state.ownedWorkspace = workspace;
  state.opts.attemptPublisher?.({ taskId: task.id, keptAtStart });
  return workspace;
}
