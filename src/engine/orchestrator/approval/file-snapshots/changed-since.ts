import type { ToolFileStart } from '../../../runners/internal-state.js';
import { isGeneratedToolFile, withoutGeneratedToolState } from '../../../runners/internal-state.js';
import { dirname, join } from 'node:path';
import { isInternalGitStatusPath } from '../../../../core/paths.js';
import type { ChangedFilesSnapshot } from '../../../../core/schemas/workflow/changed-files.js';
import { pathConfinementError } from '../../../../lib/fs/confinement.js';
import { getCommittedFilesSince } from '../../../../lib/git/diff.js';
import { getCurrentChangedFiles, listIgnoredPaths } from '../../../../lib/git/files.js';
import { readHeadSha } from '../../../../lib/git/repository.js';
import { isProcessOutputSink } from '../../../../lib/process/stdio-sinks.js';
import { uniqueInOrder } from '../../../../utils/collections.js';
import { sha256Hex } from '../../../../utils/sha256.js';
import { listWorkspaceChangePaths, listWorkspaceEntries } from '../../../snapshots/files.js';
import { withStagedDirectoryAccess } from '../../../snapshots/staged-directory-access.js';
import { expandChangedDirEntries } from './capture.js';
import { readConfinedProjectFile } from './contents.js';
import { readProjectSymlink } from './entry/link.js';
import { observeChangeEntry, readConfinedEntry, type FileSnapshotEntry } from './entry/read.js';
import { uniqueProjectFiles } from './types.js';

function snapshotPaths(snapshot: ChangedFilesSnapshot): string[] {
  return [
    ...Object.keys(snapshot.baselineFileHashes ?? {}),
    ...Object.keys(snapshot.symlinks ?? {}),
  ];
}

export async function getEntrySnapshotWrites(
  dir: string,
  snapshot: ChangedFilesSnapshot,
  start: ToolFileStart,
  paths?: readonly string[],
): Promise<string[]> {
  if (paths !== undefined && !snapshot.unfilteredEntries) {
    return compareEntryPaths(dir, snapshot, paths, undefined, start);
  }
  return withStagedDirectoryAccess(dir, 0o500, async (prepareDirectory) => {
    if (paths !== undefined) {
      for (const path of paths) await prepareDirectory(dirname(path));
      return compareEntryPaths(dir, snapshot, paths, undefined, start);
    }
    const visible = new Set(
      await listWorkspaceEntries(dir, { ignoreProjectDir: null, prepareDirectory }),
    );
    return compareEntryPaths(
      dir,
      snapshot,
      new Set([...snapshotPaths(snapshot), ...visible]),
      visible,
      start,
    );
  });
}

async function compareEntryPaths(
  dir: string,
  snapshot: ChangedFilesSnapshot,
  candidates: Iterable<string>,
  visible: ReadonlySet<string> | undefined,
  start: ToolFileStart,
): Promise<string[]> {
  const changed: string[] = [];
  for (const path of candidates) {
    if (isProcessOutputSink(join(dir, path))) continue;
    const current: Awaited<ReturnType<typeof observeChangeEntry>> =
      (visible === undefined || visible.has(path)) && !(await isGeneratedToolFile(dir, path, start))
        ? await observeChangeEntry(dir, path)
        : { kind: 'absent' };
    const savedLink = snapshot.symlinks?.[path];
    const savedHash = snapshot.baselineFileHashes?.[path];
    if (current.kind === 'symlink') {
      if (current.target !== savedLink) changed.push(path);
    } else if (current.kind === 'file') {
      const savedMode = snapshot.baselineFileModes?.[path];
      if (savedHash == null || (savedMode !== undefined && current.mode !== savedMode)) {
        changed.push(path);
      } else {
        const entry = await readConfinedEntry(dir, path);
        if (entry.kind === 'absent' || entry.sha256 !== savedHash) changed.push(path);
      }
    } else if (savedLink !== undefined || savedHash != null) {
      changed.push(path);
    }
  }
  return changed.sort();
}

/**
 * The ignored paths in `dir` that the listing of `snapshot` leaves out, a wholly ignored directory
 * as one `dir/` entry: the entry walk for an entry snapshot, git for a git snapshot.
 */
export async function listSnapshotIgnoredPaths(
  dir: string,
  snapshot: ChangedFilesSnapshot,
): Promise<string[]> {
  if (snapshot.baselineFileHashes === undefined) return listIgnoredPaths(dir);
  const ignored: string[] = [];
  await listWorkspaceEntries(dir, {
    ignoreProjectDir: snapshot.ignoreProjectDir,
    onExcluded: (path, reason) => {
      if (reason === 'ignored') ignored.push(path);
    },
  });
  return ignored;
}

// The run's own stdout/stderr redirect targets grow with the run itself, so a
// content-window diff would attribute them to whatever task happens to be
// executing. They are never implementer work; drop them here so neither the
// approval gate, the evidence ledger, nor drift analysis ever sees them.
function withoutProcessOutputSinks(projectDir: string, files: string[]): string[] {
  return files.filter((file) => !isProcessOutputSink(join(projectDir, file)));
}

export async function getChangedFilesSinceSnapshot(
  projectDir: string,
  snapshot: ChangedFilesSnapshot,
  start: ToolFileStart,
): Promise<string[]> {
  const changed = await getChangedFilesSinceSnapshots(projectDir, [snapshot], start);
  return changed.flatMap(({ files }) => files);
}

/**
 * The files changed since each of `snapshots`, in their order. git status and HEAD are read once
 * for all the git snapshots, and the committed files once for each snapshot head that HEAD moved from.
 */
export async function getChangedFilesSinceSnapshots(
  projectDir: string,
  snapshots: readonly ChangedFilesSnapshot[],
  start: ToolFileStart,
): Promise<{ snapshot: ChangedFilesSnapshot; files: string[] }[]> {
  let git: { currentFiles: string[]; head: string | null } | undefined;
  const committedSince = new Map<string, string[]>();
  const changed: { snapshot: ChangedFilesSnapshot; files: string[] }[] = [];
  for (const snapshot of snapshots) {
    if (snapshot.baselineFileHashes !== undefined) {
      changed.push({ snapshot, files: await entriesChangedSince(projectDir, snapshot, start) });
      continue;
    }
    git ??= await readGitChanges(projectDir, start);
    let committed = committedSince.get(snapshot.head);
    if (committed === undefined) {
      committed =
        git.head === null || git.head === snapshot.head
          ? []
          : uniqueProjectFiles(await getCommittedFilesSince(projectDir, snapshot.head));
      committedSince.set(snapshot.head, committed);
    }
    changed.push({
      snapshot,
      files: await gitFilesChangedSince(projectDir, snapshot, git.currentFiles, committed, start),
    });
  }
  return changed;
}

async function entriesChangedSince(
  projectDir: string,
  snapshot: ChangedFilesSnapshot,
  start: ToolFileStart,
): Promise<string[]> {
  const base = snapshotPaths(snapshot);
  if (snapshot.unfilteredEntries) {
    const { files, ignored } = await listWorkspaceChangePaths(projectDir, base, {
      toolFileStart: start,
      ignoreProjectDir: snapshot.ignoreProjectDir,
    });
    const paths = [...new Set([...base, ...files])].filter((path) => !ignored.has(path));
    return compareEntryPaths(projectDir, snapshot, paths, files, start);
  }
  const visible = new Set(
    await listWorkspaceEntries(projectDir, { ignoreProjectDir: snapshot.ignoreProjectDir }),
  );
  return compareEntryPaths(projectDir, snapshot, new Set([...base, ...visible]), visible, start);
}

// HEAD is read after the status: a commit between the two reads leaves its files in one of them.
async function readGitChanges(
  projectDir: string,
  start: ToolFileStart,
): Promise<{ currentFiles: string[]; head: string | null }> {
  const { files } = await expandChangedDirEntries(
    projectDir,
    await getCurrentChangedFiles(projectDir),
  );
  return {
    currentFiles: await withoutGeneratedToolState(projectDir, uniqueProjectFiles(files), start),
    head: await readHeadSha(projectDir),
  };
}

async function gitFilesChangedSince(
  projectDir: string,
  snapshot: ChangedFilesSnapshot,
  currentFiles: readonly string[],
  committedFiles: readonly string[],
  start: ToolFileStart,
): Promise<string[]> {
  // A recorded project symlink changed once it no longer holds its target:
  // deleted, pointed elsewhere, or replaced by something that is not that link.
  // Neither the content hashes nor git status alone report every such change.
  const modifiedSymlinks: string[] = [];
  for (const [file, target] of Object.entries(snapshot.symlinks ?? {})) {
    if ((await readProjectSymlink(projectDir, file)) !== target) modifiedSymlinks.push(file);
  }

  const baseline = new Set(snapshot.files);
  const newChanges = currentFiles.filter((file) => !baseline.has(file));

  // A file that was dirty at acquisition can leave git status altogether: an
  // untracked one the worker deleted is simply gone, and a tracked one restored
  // to HEAD is clean again. Both still differ from the baseline, so the content
  // comparison runs over the union of the current status and the baseline rather
  // than over the status alone. Gitlinks carry no captured content and drop out
  // with the same guard as before.
  const modifiedDirtyResults = await Promise.all(
    snapshot.files
      .filter(
        (file) =>
          snapshot.dirtyFileEntries?.[file] !== undefined ||
          snapshot.storedDirtyEntries?.[file] !== undefined ||
          snapshot.dirtyFileContents[file] !== undefined,
      )
      .map(async (file): Promise<string | null> => {
        const inline = snapshot.dirtyFileEntries?.[file];
        const saved =
          inline === undefined
            ? snapshot.storedDirtyEntries?.[file]
            : inline && {
                sha256: sha256Hex(Buffer.from(inline.base64, 'base64')),
                mode: inline.mode,
              };
        if (await isGeneratedToolFile(projectDir, file, start)) {
          return (saved === undefined ? snapshot.dirtyFileContents[file] : saved) === null
            ? null
            : file;
        }
        if (saved !== undefined) {
          let current: FileSnapshotEntry;
          try {
            current = await readConfinedEntry(projectDir, file);
          } catch (err) {
            // A symlink now stands where a file or nothing was recorded.
            if (pathConfinementError.isSymlinkRead(err)) return file;
            throw err;
          }
          if (saved === null) return current.kind === 'absent' ? null : file;
          return current.kind === 'file' &&
            current.mode === saved.mode &&
            current.sha256 === saved.sha256
            ? null
            : file;
        }
        const storedContent = snapshot.dirtyFileContents[file];
        try {
          const current = await readConfinedProjectFile(projectDir, file);
          return current !== storedContent ? file : null;
        } catch {
          return storedContent !== null ? file : null;
        }
      }),
  );
  const modifiedDirtyFiles = modifiedDirtyResults.filter((f): f is string => f !== null);

  const changed = uniqueInOrder([
    ...newChanges,
    ...modifiedDirtyFiles,
    ...modifiedSymlinks,
    ...committedFiles,
  ])
    .filter((file) => !isInternalGitStatusPath(file))
    .sort();
  return withoutProcessOutputSinks(projectDir, changed);
}
