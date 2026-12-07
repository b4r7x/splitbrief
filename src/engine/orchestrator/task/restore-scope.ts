import { realpath } from 'node:fs/promises';
import type { Task } from '../../../core/schemas/task.js';
import type { ChangedFilesSnapshot } from '../../../core/schemas/workflow/changed-files.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { SessionRef } from '../../../core/types/session-ref.js';
import { loadState } from '../../../core/state/persistence.js';
import {
  getChangedFilesSinceSnapshot,
  getEntrySnapshotWrites,
  listSnapshotIgnoredPaths,
} from '../approval/file-snapshots/changed-since.js';
import { withCheckoutWriteLock } from '../../checkout-write.js';
import { beginCheckoutWriter, type CheckoutWrite } from '../../checkout-writers.js';
import { snapshotEntry } from '../approval/file-snapshots/restore.js';
import { checkoutFingerprint, readCheckoutFingerprint } from '../isolation/checkout-entries.js';
import { captureWorkspaceSnapshot } from '../isolation/entry-snapshot.js';
import type { AttemptBrief, RunIsolation } from '../isolation/types.js';
import { attemptBrief } from '../kept-work.js';
import type { BusContext } from '../publish/notice.js';
import { publishTaskWritesRecorded } from '../publish/task.js';
import { coversPath } from '../../snapshots/files.js';
import { commitWorkflowState } from '../state-ops/commit.js';
import { stateOpsError } from '../state-ops/errors.js';

/** Where a brief's restore scope publishes the brief's kept count once it recorded the writes. */
export type BriefKeptCount = BusContext & {
  isolation: Pick<RunIsolation, 'keptAtBriefStart'>;
  /** The running brief from its own start: the count reads its files. */
  brief: AttemptBrief;
};

/**
 * The start a restore scope records the writes on. Outside a brief there is none; a brief's scope
 * also records them on the brief's own start that its kept count reads, and publishes that count.
 * A consult `verify` records on its attempt and on the brief's own start.
 */
export type BriefRestoreTarget =
  | { taskStartSnapshot: null }
  | { taskStartSnapshot: ChangedFilesSnapshot; kept: BriefKeptCount };

export function briefKeptCount(
  ctx: Pick<BriefKeptCount, 'bus' | 'isolation'>,
  state: Pick<WorkflowState, 'phase' | 'lineages'>,
  task: Task,
  taskStartSnapshot: ChangedFilesSnapshot,
): BriefKeptCount {
  return {
    bus: ctx.bus,
    phase: state.phase,
    isolation: ctx.isolation,
    brief: attemptBrief(state, task, taskStartSnapshot),
  };
}

/** The restore target of a gate's options, for the scopes the gate opens. */
export function briefRestoreTarget(opts: BriefRestoreTarget): BriefRestoreTarget {
  return opts.taskStartSnapshot === null
    ? { taskStartSnapshot: null }
    : { taskStartSnapshot: opts.taskStartSnapshot, kept: opts.kept };
}

/**
 * Runs a step and records the files it wrote in the brief's restore scope. A brief's scope then
 * publishes the brief's kept count, also when the step wrote nothing, so the stop options read it
 * before the next step starts.
 */
export async function withAttemptRestoreScope<T>(
  opts: {
    ref: SessionRef;
    dir: string;
    attemptSnapshot?: ChangedFilesSnapshot | undefined;
    recordIsolatedBuildWrites?: ((files: readonly string[]) => Promise<void>) | undefined;
    run: () => Promise<T>;
  } & BriefRestoreTarget,
): Promise<T> {
  const { ref, dir, taskStartSnapshot, attemptSnapshot } = opts;
  const checkout = (await realpath(dir)) === (await realpath(ref.projectDir));
  if (taskStartSnapshot === null && !checkout) return opts.run();
  const briefStart =
    opts.taskStartSnapshot === null ? undefined : opts.kept.brief.taskStartSnapshot;
  const snapshots = [...new Set([taskStartSnapshot, attemptSnapshot, briefStart])].filter(
    (snapshot) => snapshot != null,
  );
  for (const snapshot of snapshots) snapshot.restoreFiles ??= [];
  const recordWrites = (written: string[]): void => {
    const state = loadState(ref);
    const activeTaskSnapshot =
      taskStartSnapshot === null ? undefined : state?.changedFilesBaseline?.activeTaskSnapshot;
    const scopes =
      activeTaskSnapshot === undefined ? snapshots : [...snapshots, activeTaskSnapshot];
    for (const snapshot of scopes) {
      snapshot.restoreFiles = [...new Set([...(snapshot.restoreFiles ?? []), ...written])].sort();
    }
    if (state?.changedFilesBaseline !== undefined && activeTaskSnapshot !== undefined) {
      const saved = commitWorkflowState({
        ref,
        expected: state,
        next: {
          ...state,
          changedFilesBaseline: {
            ...state.changedFilesBaseline,
            activeTaskSnapshot,
          },
        },
      });
      if (saved.kind === 'conflict') throw stateOpsError.changedOnDisk(ref.sessionId);
      if (saved.kind === 'durability-uncertain') {
        throw stateOpsError.durabilityUncertain(ref.sessionId);
      }
    }
  };
  const writer = checkout
    ? await withCheckoutWriteLock(dir, async () => beginCheckoutWriter(ref))
    : undefined;
  let scope: { start: ChangedFilesSnapshot; ignored: string[] } | undefined;
  try {
    const start = await captureWorkspaceSnapshot(dir, ref);
    scope = {
      start,
      ignored: start.unfilteredEntries ? [] : await listSnapshotIgnoredPaths(dir, start),
    };
    return await opts.run();
  } finally {
    const settle = async (): Promise<void> => {
      let writes: CheckoutWrite[] | undefined;
      let written: string[] = [];
      try {
        if (scope === undefined) {
          writes = [];
        } else {
          const { start, ignored } = scope;
          written = start.unfilteredEntries
            ? await getEntrySnapshotWrites(dir, start, ref)
            : (await getChangedFilesSinceSnapshot(dir, start, ref)).filter(
                (file) => !coversPath(ignored, file),
              );
          if (writer !== undefined) {
            writes = await Promise.all(
              written.map(async (file): Promise<CheckoutWrite> => {
                const after = await readCheckoutFingerprint(dir, file);
                if (after === undefined || start.gitlinks?.includes(file)) return [file, null];
                const entry = await snapshotEntry(dir, start, file);
                const before = checkoutFingerprint(
                  entry.kind === 'stored' ? { ...entry, kind: 'file' } : entry,
                );
                return [file, { before, after }];
              }),
            );
          }
        }
      } finally {
        writer?.finish(writes);
      }
      if (scope !== undefined) {
        await opts.recordIsolatedBuildWrites?.(written);
        recordWrites(written);
      }
    };
    if (writer === undefined) await settle();
    else await withCheckoutWriteLock(dir, settle);
    // Outside the lock: the count awaits the queued put-backs, and a put-back takes the lock.
    if (scope !== undefined && opts.taskStartSnapshot !== null) {
      const { kept } = opts;
      publishTaskWritesRecorded(kept, {
        taskId: kept.brief.task.id,
        briefKept: await kept.isolation.keptAtBriefStart(kept.brief),
      });
    }
  }
}
