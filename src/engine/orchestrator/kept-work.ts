import type { ToolFileStart } from '../runners/internal-state.js';
import { isInDeclaredSet, taskDeclaredPatterns } from '../../core/scope/declared-set.js';
import type { StepRef } from '../../core/schemas/run-step.js';
import type { Task } from '../../core/schemas/task.js';
import type { WorkflowState } from '../../core/schemas/workflow/state.js';
import type { ChangedFilesSnapshot } from '../../core/schemas/workflow/changed-files.js';
import { lineageIdOf } from '../../core/state/task-insert.js';
import { orderChangedFiles } from '../change-detection.js';
import { getChangedFilesSinceSnapshot } from './approval/file-snapshots/changed-since.js';
import { snapshotEntry } from './approval/file-snapshots/restore.js';
import { checkoutFingerprint } from './isolation/checkout-entries.js';
import { restorableFiles, restorableFilesSince } from './isolation/entry-snapshot.js';
import type { AttemptBrief } from './isolation/types.js';
import type { ImplementerOptions } from '../implementers/types.js';

/** Where the run's code lives: its isolation workspace, or the checkout when it has none. */
export function runCodeDir(projectDir: string, workspace: WorkflowState['workspace']): string {
  return workspace?.path ?? projectDir;
}

/**
 * The brief's own declared files that changed since it started, in the brief's file order: the work
 * an earlier, cut attempt of the brief left on disk. It is undefined when the code cannot be
 * compared with the brief's start (a snapshot head the operator rewrote), so a caller does not
 * read a failed compare as no change.
 */
export async function changedDeclaredFiles(
  codeDir: string,
  task: Task,
  taskStartSnapshot: ChangedFilesSnapshot,
  start: ToolFileStart,
): Promise<string[] | undefined> {
  try {
    const patterns = taskDeclaredPatterns(task);
    const changed = (await getChangedFilesSinceSnapshot(codeDir, taskStartSnapshot, start)).filter(
      (file) => isInDeclaredSet(file, patterns),
    );
    return orderChangedFiles(changed, task.suggestedFiles);
  } catch {
    return undefined;
  }
}

/**
 * The files a put-back of the brief still acts on: its writes still changed since it started.
 * Undefined when the run code cannot be compared with the start (a snapshot head the operator
 * rewrote): the row then carries no count, so the stop options never promise on it that nothing
 * is kept.
 */
export async function briefKeptFiles(
  codeDir: string,
  taskStartSnapshot: ChangedFilesSnapshot,
  start: ToolFileStart,
): Promise<string[] | undefined> {
  try {
    return await restorableFiles(codeDir, taskStartSnapshot, start);
  } catch {
    return undefined;
  }
}

/** The brief an attempt builds: its task start and the starts a rewrite or a split of its lineage replaced. */
export function attemptBrief(
  state: Pick<WorkflowState, 'lineages'>,
  task: Task,
  taskStartSnapshot: ChangedFilesSnapshot,
): AttemptBrief {
  const replaced = state.lineages?.[lineageIdOf(task)]?.replacedStarts ?? [];
  return { task, taskStartSnapshot, replacedStarts: replaced.map(({ snapshot }) => snapshot) };
}

/** Each start of the brief, its own task start first. */
function briefStarts(brief: AttemptBrief): ChangedFilesSnapshot[] {
  return [brief.taskStartSnapshot, ...(brief.replacedStarts ?? [])];
}

/** The entry of `file` that a put-back to `snapshot` writes. */
async function entryAt(
  codeDir: string,
  snapshot: ChangedFilesSnapshot,
  file: string,
): Promise<string> {
  const entry = await snapshotEntry(codeDir, snapshot, file);
  return checkoutFingerprint(entry.kind === 'stored' ? { ...entry, kind: 'file' } : entry);
}

/**
 * The brief's files at the start of an attempt on `attemptSnapshot`, counted two ways. `kept` counts
 * the files that stay when nothing is put back: the brief's writes still changed since its start or
 * since a start its lineage replaced, and the files the attempt already holds. `afterPutBack` counts
 * the ones a put-back of the attempt leaves: a file the put-back restores stays only when the
 * attempt started on other bytes than a start that recorded it. Without `attemptSnapshot` nothing
 * is put back. Undefined when the run code cannot be compared with a snapshot, as `briefKeptFiles`
 * reads it.
 */
export async function keptAtAttemptStart(
  codeDir: string,
  brief: AttemptBrief,
  attemptSnapshot: ChangedFilesSnapshot | undefined,
  start: ToolFileStart,
): Promise<{ kept: number; afterPutBack: number } | undefined> {
  try {
    const starts = briefStarts(brief);
    const restorable = await restorableFilesSince(
      codeDir,
      attemptSnapshot === undefined ? starts : [...starts, attemptSnapshot],
      start,
    );
    const writes = restorable.slice(0, starts.length);
    const restored = restorable.slice(starts.length).flatMap(({ files }) => files);
    const kept = new Set([...writes.flatMap(({ files }) => files), ...restored]);
    if (attemptSnapshot === undefined) return { kept: kept.size, afterPutBack: kept.size };
    let afterPutBack = 0;
    for (const file of kept) {
      if (!restored.includes(file)) {
        afterPutBack += 1;
        continue;
      }
      const back = await entryAt(codeDir, attemptSnapshot, file);
      for (const { snapshot, files } of writes) {
        if (files.includes(file) && (await entryAt(codeDir, snapshot, file)) !== back) {
          afterPutBack += 1;
          break;
        }
      }
    }
    return { kept: kept.size, afterPutBack };
  } catch {
    return undefined;
  }
}

/**
 * What a stop that cuts `step` leaves kept: the files its brief and the attempts its lineage
 * replaced wrote that are still changed, its declared files first. A step that is no brief, or a
 * brief other than the running one, whose start the state does not hold, kept nothing that can be
 * named; nor does a start the run code can no longer be compared with, which must not stop the stop.
 */
export async function keptBriefFiles(
  codeDir: string,
  state: WorkflowState,
  step: StepRef,
  start: ToolFileStart,
): Promise<string[]> {
  if (step.kind !== 'brief') return [];
  const task = state.tasks[state.currentTaskIndex];
  const taskStart = state.changedFilesBaseline?.activeTaskSnapshot;
  if (task?.id !== step.taskId || taskStart === undefined) return [];
  try {
    const writes = await restorableFilesSince(
      codeDir,
      briefStarts(attemptBrief(state, task, taskStart)),
      start,
    );
    const kept = [...new Set(writes.flatMap(({ files }) => files))];
    return orderChangedFiles(kept, task.suggestedFiles);
  } catch {
    return [];
  }
}

/**
 * A restarted attempt is told about the declared files that already moved, so it
 * edits what is there instead of writing the file again from nothing.
 */
export function changedDeclaredFilesNote(changed: readonly string[] | undefined): {
  extra?: string;
} {
  if (changed === undefined || changed.length === 0) return {};
  return {
    extra: `These declared files changed since this brief started (an earlier attempt of this brief left them): ${changed.join(', ')}`,
  };
}

/**
 * What a brief attempt continues on: the cut attempt's partial, the steer, and the declared files
 * already changed. A cut attempt continues on the files it wrote before the cut; `kept` names them,
 * since a call that finds them complete changes nothing of its own. An attempt that was not cut and
 * carries no steer continues nothing.
 */
export function briefContinuation(opts: {
  changed: readonly string[] | undefined;
  partial: string | undefined;
  steer?: string | undefined;
}): ImplementerOptions['continuation'] {
  const { changed, partial, steer } = opts;
  if (partial === undefined && steer === undefined) return undefined;
  const kept =
    partial !== undefined && changed !== undefined && changed.length > 0 ? changed : undefined;
  return {
    ...(partial !== undefined && { partial }),
    ...(steer !== undefined && { steer }),
    ...changedDeclaredFilesNote(changed),
    ...(kept !== undefined && { kept }),
  };
}
