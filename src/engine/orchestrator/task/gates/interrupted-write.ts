import { publication } from '../../../../utils/display-text/publication.js';
import {
  continueRunCommand,
  unconfirmedWorkspaceWritesMessage,
} from '../../../../core/recovery/resume-command.js';
import { dirname, join, relative } from 'node:path';
import { sessionDir } from '../../../../core/paths.js';
import {
  UnconfirmedWorkspaceWritesGateSchema,
  type UnconfirmedWorkspaceWritesGate,
} from '../../../../core/schemas/recovery/schemas.js';
import {
  ChangedFilesSnapshotSchema,
  type ChangedFilesSnapshot,
} from '../../../../core/schemas/workflow/changed-files.js';
import type { WorkflowState } from '../../../../core/schemas/workflow/state.js';
import { sessionError } from '../../../../core/sessions/errors.js';
import { readSessionFileConfined } from '../../../../core/sessions/confinement.js';
import { movedProjectOrigin } from '../../../../core/sessions/moved-project.js';
import { realpathOrResolve } from '../../../../core/trust/path-classification.js';
import type { SessionRef } from '../../../../core/types/session-ref.js';
import { writeConfinedSecureFileAsync } from '../../../../lib/fs/secure.js';
import { error, matches, type AppError } from '../../../../utils/error.js';
import { replacedFilesSavedIn } from '../../../../core/runtime/commands/messages.js';
import { readCheckoutFingerprint } from '../../isolation/checkout-entries.js';
import { WORKFLOW_CANCEL_REASON_USER } from '../../../events/workflow-cancel.js';
import { protectedWriteClass } from '../../approval/action-classifier.js';
import { gateChangedFiles } from '../../approval/gate-files.js';
import type { RetainedWorkspace } from '../../../../core/schemas/retained-workspace.js';
import { createRecoveryBus } from '../../recovery/bus.js';
import { getChangedFilesSinceSnapshot } from '../../approval/file-snapshots/changed-since.js';
import { replacedAttemptWrites } from '../booking.js';
import { pendingCheckoutApproval, saveCheckoutApproval } from '../../isolation/attempt.js';
import {
  putBackIsolatedEntry,
  restorableFiles,
  restoreWorkspaceFiles,
  saveReplacedEntries,
} from '../../isolation/entry-snapshot.js';
import {
  assertSnapshotConfined,
  readWorkspaceRecordFile,
  stagedWorkspaceRoot,
  writeRetainedWorkspace,
  retainedDirectoryMatches,
  retentionError,
} from '../../isolation/retention.js';
import type { AttemptWorkspace } from '../../isolation/types.js';
import { publishWarning } from '../../publish/notice.js';
import type { OrchestratorCallbacks, WorkflowContext } from '../../types.js';
import { briefKeptCount, withAttemptRestoreScope } from '../restore-scope.js';
import type { Task } from '../../../../core/schemas/task.js';
import type { EventBus } from '../../../events/types.js';

const FILE = 'build-write-approval.json';

// The isolated attempt already has a durable start in retained-workspace.json. Only a
// checkout attempt needs its snapshot here. A null record means its gate settled.
function savePending(ref: SessionRef, start: ChangedFilesSnapshot | true | null): Promise<void> {
  const path = relative(ref.projectDir, join(sessionDir(ref.projectDir, ref.sessionId), FILE));
  return writeConfinedSecureFileAsync(ref.projectDir, path, JSON.stringify(start)).catch(
    (cause: unknown) => {
      throw sessionError.fileNotSaved(path, cause);
    },
  );
}

export function clearPendingBuildWrites(ref: SessionRef): Promise<void> {
  return savePending(ref, null);
}

type RestoreResult = {
  restoredFiles: string[];
  savedTo?: string | undefined;
  briefKept?: number | undefined;
  keptPaths?: string[] | undefined;
};

function gateWrites(
  ref: SessionRef & { bus: EventBus },
  state: WorkflowState,
  changedFiles: string[],
  onTieredApproval?: OrchestratorCallbacks['onTieredApproval'],
) {
  const taskId = state.tasks[state.currentTaskIndex]?.id;
  return gateChangedFiles({
    projectDir: ref.projectDir,
    sessionId: ref.sessionId,
    bus: ref.bus,
    state,
    changedFiles,
    callbacks: { onTieredApproval },
    requireFreshConfirmation: onTieredApproval !== undefined,
    ...(taskId !== undefined && { taskId }),
  });
}

function reportRestore(bus: EventBus, state: WorkflowState, result: RestoreResult): void {
  const { restoredFiles, savedTo, briefKept } = result;
  if (restoredFiles.length === 0) return;
  const saved = savedTo === undefined ? '' : ` ${replacedFilesSavedIn(savedTo)}.`;
  publishWarning({
    bus,
    phase: state.phase,
    briefKept,
    message: `Restored unconfirmed protected writes: ${restoredFiles.join(', ')}.${saved}`,
  });
}

async function restoreUnconfirmed(
  ref: SessionRef & { bus: EventBus },
  state: WorkflowState,
  files: string[],
  approvedFiles: readonly string[],
  discard: (files: string[]) => Promise<RestoreResult>,
): Promise<string[]> {
  const decision = await gateWrites(
    ref,
    state,
    files.filter((file) => !approvedFiles.includes(file)),
  );
  if (decision.allow) return [];
  if (decision.cancelled) return files;
  const result = await discard(decision.deniedFiles);
  reportRestore(ref.bus, state, result);
  return result.keptPaths ?? [];
}

function unresolvedChanges(paths: readonly string[], dir: string) {
  return error(
    'unconfirmed-build-writes',
    `Unconfirmed changes remain in ${dir}: ${paths.join(', ')}. Save your edits and return these paths to their attempt-start versions before continuing.`,
  );
}

/** A BUILD call hands its successful writes to the normal approval prompt. Every other
 * exit settles its protected writes before the caller can retain or retry the attempt. */
export async function withBuildWriteScope<T extends { success: boolean }>(opts: {
  wctx: WorkflowContext;
  state: WorkflowState;
  task: Task;
  workspace: AttemptWorkspace;
  taskStartSnapshot: ChangedFilesSnapshot;
  signal: AbortSignal;
  approvedFiles: string[];
  run: () => Promise<T>;
}): Promise<T> {
  const { wctx, state, task, workspace, taskStartSnapshot } = opts;
  async function settleFailedCall(): Promise<void> {
    try {
      const kept = await restoreUnconfirmed(
        wctx,
        state,
        await workspace.changedFiles(),
        opts.approvedFiles,
        workspace.discard,
      );
      if (kept.length > 0) throw unresolvedChanges(kept, workspace.projectDir);
      await clearPendingBuildWrites(wctx);
    } catch (cause) {
      throw retentionError.failed(workspace.projectDir, cause);
    }
  }

  await savePending(
    wctx,
    workspace.snapshot.checkoutRevision === undefined ? true : workspace.snapshot,
  );
  let result: T;
  try {
    result = await withAttemptRestoreScope({
      ref: wctx,
      dir: workspace.projectDir,
      taskStartSnapshot,
      kept: briefKeptCount(wctx, state, task, taskStartSnapshot),
      attemptSnapshot: workspace.snapshot,
      recordIsolatedBuildWrites: workspace.recordIsolatedBuildWrites,
      run: opts.run,
    });
  } catch (cause) {
    // A failed state save stops this run. Keep its original error and leave the gate pending for recovery.
    if (!sessionError.isLocalSaveFailure(cause)) await settleFailedCall();
    throw cause;
  }
  if (!result.success || opts.signal.aborted) await settleFailedCall();
  return result;
}

const isUnconfirmedWorkspaceWriteError = matches('unconfirmed-workspace-writes');

export function isUnconfirmedWorkspaceWrite(
  err: unknown,
): err is AppError<'unconfirmed-workspace-writes', UnconfirmedWorkspaceWritesGate> {
  return (
    isUnconfirmedWorkspaceWriteError(err) &&
    UnconfirmedWorkspaceWritesGateSchema.safeParse(err.data).success
  );
}

type ColdAction = 'continue' | 'end-run' | 'skip';

/**
 * Check protected writes before cold recovery. Return the paths the action must leave alone:
 * unconfirmed edits for End run's exports, or confirmed Keeps for Skip's rollback.
 */
export async function restoreInterruptedBuildWrites(
  ref: SessionRef & { bus?: EventBus | undefined },
  state: WorkflowState,
  workspace: WorkflowState['workspace'],
  action: ColdAction,
  onTieredApproval?: OrchestratorCallbacks['onTieredApproval'],
): Promise<string[]> {
  const keeps: string[] = [];
  if (workspace === undefined) return [];
  const raw = await readSessionFileConfined(sessionDir(ref.projectDir, ref.sessionId), FILE);
  const pending: unknown = raw === null ? undefined : JSON.parse(raw);
  const task = state.tasks[state.currentTaskIndex];
  const taskStart = state.changedFilesBaseline?.activeTaskSnapshot;
  const olderStart = raw === null && task?.status === 'in_progress' ? taskStart : undefined;
  const checkout = workspace.kind === 'checkout';
  const dir = checkout ? ref.projectDir : workspace.path;
  const bus = ref.bus ?? createRecoveryBus(ref);
  const scope = { ...ref, bus };
  let kept: string[];
  if (!checkout) {
    if (pending != null && pending !== true) throw retentionError.unavailable();
    const record = await readWorkspaceRecordFile(ref);
    const replaced = action === 'skip' && task ? replacedAttemptWrites(ref, state, task) : [];
    const starts = replaced.reverse();
    if (taskStart !== undefined) starts.push(taskStart);
    const recorded = [...starts, ...(record === null ? [] : [record.snapshot])].some(
      (start) => recordedProtectedFiles(start, dir).length > 0,
    );
    // An older interrupted first call may have neither a marker nor a recorded write.
    const interrupted = pending === true || (olderStart !== undefined && !recorded);
    if (record === null && !interrupted && !recorded) return [];
    if (
      record === null ||
      record.sessionId !== ref.sessionId ||
      record.location.kind !== workspace.kind
    )
      throw retentionError.unavailable();
    const original = movedProjectOrigin({
      projectDir: ref.projectDir,
      workspace,
      retainedProjectDir: record.projectDir,
    });
    const moved = original !== undefined;
    if (original !== undefined && action !== 'end-run') throw retentionError.moved(original);
    if (!(await retainedDirectoryMatches(record, dir))) throw retentionError.unavailable();
    if (
      record.location.kind === 'staged-copy' &&
      (realpathOrResolve(dir) !==
        realpathOrResolve(join(stagedWorkspaceRoot(ref, record.location.leaf), 'workspace')) ||
        !(await retainedDirectoryMatches(
          { directory: record.location.rootDirectory },
          dirname(dir),
        )))
    )
      throw retentionError.unavailable();

    // Prefer the newest start that owns a change. A later attempt can start on a task's write.
    const candidates = new Map<string, ChangedFilesSnapshot>();
    for (const start of [...starts, record.snapshot]) {
      const snapshot =
        moved && start.ignoreProjectDir === record.projectDir
          ? { ...start, ignoreProjectDir: ref.projectDir }
          : start;
      await assertSnapshotConfined(snapshot, ref.projectDir);
      const scan = interrupted && start === record.snapshot;
      const files = scan
        ? await getChangedFilesSinceSnapshot(dir, snapshot, ref)
        : await restorableFiles(
            dir,
            { ...snapshot, restoreFiles: recordedProtectedFiles(snapshot, dir) },
            ref,
          );
      for (const file of files) {
        if (protectedWriteClass(file, dir) !== null) candidates.set(file, snapshot);
      }
    }
    kept = await settleIsolatedEntries(
      scope,
      state,
      dir,
      record,
      candidates,
      keeps,
      action,
      action === 'end-run' ? undefined : onTieredApproval,
    );
  } else {
    if (pending === null || (pending === undefined && olderStart === undefined)) return [];
    const original = movedProjectOrigin({ projectDir: ref.projectDir, workspace });
    if (original !== undefined && action !== 'end-run') throw retentionError.moved(original);
    const parked = task === undefined ? undefined : await pendingCheckoutApproval(ref, task);
    let snapshot = parked ?? olderStart ?? ChangedFilesSnapshotSchema.parse(pending);
    if (snapshot.unfilteredEntries) throw retentionError.unavailable();
    if (snapshot.ignoreProjectDir === workspace.path && workspace.path !== ref.projectDir)
      snapshot = { ...snapshot, ignoreProjectDir: ref.projectDir };
    await assertSnapshotConfined(snapshot, ref.projectDir);
    const changed = await getChangedFilesSinceSnapshot(dir, snapshot, ref);
    const candidates =
      parked === undefined ? changed : changed.filter((file) => parked.restoreFiles.includes(file));
    const conflicts = await restoreUnconfirmed(scope, state, candidates, [], async (files) => {
      const result = await restoreWorkspaceFiles({
        ref,
        dir,
        snapshot: { ...snapshot, restoreFiles: files },
        files,
        checkout: true,
      });
      if (parked !== undefined && task !== undefined && result.restoredFiles.length > 0) {
        await saveCheckoutApproval(ref, task, {
          ...parked,
          restoreFiles: parked.restoreFiles.filter((file) => !result.restoredFiles.includes(file)),
        });
      }
      return {
        ...result,
        savedTo:
          result.savedTo === undefined ? undefined : relative(ref.projectDir, result.savedTo),
      };
    });
    if (conflicts.length > 0 && (action === 'continue' || parked !== undefined))
      throw unresolvedChanges(conflicts, dir);
    kept = [
      ...conflicts,
      ...changed.filter(
        (file) => !candidates.includes(file) && protectedWriteClass(file, dir) !== null,
      ),
    ];
  }
  if (kept.length > 0) {
    if (action !== 'end-run') {
      const gate: UnconfirmedWorkspaceWritesGate = {
        kind: 'unconfirmed-workspace-writes',
        dir,
        files: kept,
      };
      throw error(
        'unconfirmed-workspace-writes',
        unconfirmedWorkspaceWritesMessage(ref, gate),
        gate,
      );
    }
    const backup = checkout ? undefined : await saveReplacedEntries(ref, kept, dir);
    const saved =
      backup === undefined ? '' : ` ${replacedFilesSavedIn(relative(ref.projectDir, backup))}.`;
    publishWarning({
      bus,
      phase: state.phase,
      message: `Left unconfirmed changes outside the run: ${kept.join(', ')}.${saved}`,
    });
  }
  if (action !== 'end-run' && pending !== null) await clearPendingBuildWrites(ref);
  return action === 'skip' ? keeps : kept;
}

function recordedProtectedFiles(snapshot: ChangedFilesSnapshot, dir: string): string[] {
  return [
    ...new Set([...(snapshot.restoreFiles ?? []), ...Object.keys(snapshot.protectedEntries ?? {})]),
  ].filter((file) => protectedWriteClass(file, dir) !== null);
}

async function settleIsolatedEntries(
  ref: SessionRef & { bus: EventBus },
  state: WorkflowState,
  dir: string,
  record: RetainedWorkspace,
  candidates: ReadonlyMap<string, ChangedFilesSnapshot>,
  keeps: string[],
  action: ColdAction,
  ask: OrchestratorCallbacks['onTieredApproval'],
): Promise<string[]> {
  const unresolved: string[] = [];
  const allowed = new Map<string, string>();
  for (const [file, snapshot] of [...candidates].sort(([a], [b]) => a.localeCompare(b))) {
    const expected = await readCheckoutFingerprint(dir, file);
    const evidence = record.snapshot.protectedEntries?.[file] ?? snapshot.protectedEntries?.[file];
    const matched = evidence !== undefined && evidence.fingerprint === expected;
    if (matched && evidence.source === 'keep') {
      keeps.push(file);
      allowed.set(file, evidence.fingerprint);
      continue;
    }
    const prompt = matched ? undefined : ask;
    if (!matched && prompt === undefined) {
      unresolved.push(file);
      continue;
    }
    let putBack = matched;
    const checkEntry = async () => {
      if (expected === undefined || (await readCheckoutFingerprint(dir, file)) !== expected)
        throw error(
          'protected-write-changed',
          publication(
            `${file} changed or could not be read. Its contents stay in ${dir}. Open `,
            continueRunCommand(ref),
            ` to decide again.`,
          ),
        );
    };
    const decision = await gateWrites(
      ref,
      state,
      [file],
      prompt === undefined
        ? undefined
        : async (request) => {
            const deny =
              action === 'skip'
                ? "Deny to back it up and undo the skipped brief's changes."
                : 'Deny to save a backup and put back the attempt-start version.';
            const response = await prompt({
              ...request,
              actionDescription: `SPLITBRIEF could not tell who wrote ${file}. Confirm to keep it. ${deny}`,
            });
            if (response.decision === 'deny' && response.reason === 'superseded')
              return { decision: 'deny', reason: WORKFLOW_CANCEL_REASON_USER };
            await checkEntry();
            putBack =
              response.decision === 'deny' && response.reason !== WORKFLOW_CANCEL_REASON_USER;
            return response;
          },
    );
    if (!decision.allow) {
      if (decision.cancelled || !putBack) {
        unresolved.push(file);
        ask = undefined;
      } else {
        const start = action === 'continue' && !matched ? record.snapshot : snapshot;
        const result = await putBackIsolatedEntry(ref, dir, start, file, checkEntry);
        reportRestore(ref.bus, state, result);
      }
    } else if (expected !== undefined) {
      await checkEntry();
      allowed.set(file, expected);
      if (!matched) {
        keeps.push(file);
        record.snapshot.protectedEntries ??= {};
        record.snapshot.protectedEntries[file] = { source: 'keep', fingerprint: expected };
        if (record.retained)
          record.snapshot.restoreFiles = (
            record.snapshot.restoreFiles ??
            (await getChangedFilesSinceSnapshot(dir, record.snapshot, ref))
          ).filter((path) => path !== file);
        await writeRetainedWorkspace(ref, record);
      }
    }
  }
  for (const [file, fingerprint] of allowed) {
    if ((await readCheckoutFingerprint(dir, file)) !== fingerprint) unresolved.push(file);
  }
  return unresolved;
}
