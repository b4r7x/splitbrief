import type { ToolFileStart } from '../runners/internal-state.js';
import { generatedToolStatePaths } from '../runners/internal-state.js';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { getGitForDir, parseNulSeparated } from '../../lib/git/client.js';
import { checkIgnoredPaths, listTrackedPathsAtRef } from '../../lib/git/files.js';
import { hasErrnoCode } from '../../utils/errno.js';
import { INTERNAL_SKIP_DIRS } from '../../core/paths.js';

export type WorkspaceEntryOptions = {
  toolFileStart: ToolFileStart;
  ignoreProjectDir?: string | null | undefined;
  trackedHead?: string | undefined;
};

export type CollectTrackedFilesOptions = Omit<WorkspaceEntryOptions, 'toolFileStart'> & {
  onExcluded?: (path: string, reason: 'ignored' | 'unsupported') => void;
  prepareDirectory?: (path: string) => Promise<void>;
};

export async function hashFile(filePath: string): Promise<string | null> {
  return new Promise((resolve) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('error', () => resolve(null));
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export const ALWAYS_EXCLUDED = INTERNAL_SKIP_DIRS;

type ProjectEntry = { path: string; kind: 'file' | 'symlink' | 'directory' };

/** Whether `excluded` (paths, a directory as `dir/`) holds `path` or a directory above it. */
export function coversPath(excluded: readonly string[], path: string): boolean {
  return excluded.some(
    (entry) => entry === path || (entry.endsWith('/') && path.startsWith(entry)),
  );
}

export async function* walkProjectEntries(
  projectDir: string,
  opts: CollectTrackedFilesOptions = {},
): AsyncGenerator<ProjectEntry> {
  const ignoreDir = opts.ignoreProjectDir === undefined ? projectDir : opts.ignoreProjectDir;
  const sourceGitDir =
    ignoreDir === null || ignoreDir === projectDir ? undefined : resolve(ignoreDir, '.git');
  const gitDir = sourceGitDir !== undefined && existsSync(sourceGitDir) ? sourceGitDir : undefined;
  const tracked =
    opts.trackedHead === undefined || ignoreDir === null
      ? undefined
      : new Set(await listTrackedPathsAtRef(ignoreDir, opts.trackedHead));
  const trackedDirectories = new Set<string>();
  for (const path of tracked ?? []) {
    for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) {
      if (trackedDirectories.has(parent)) break;
      trackedDirectories.add(parent);
    }
  }
  const ignorePath = ({ kind, path }: ProjectEntry) =>
    kind === 'directory' && gitDir === undefined && ignoreDir !== projectDir ? `${path}/` : path;
  let indexedDirectories: Set<string> | undefined;
  let level = [''];
  while (level.length > 0) {
    const candidates: ProjectEntry[] = [];
    for (const rel of level) {
      await opts.prepareDirectory?.(rel);
      for (const entry of await readdir(join(projectDir, rel), {
        withFileTypes: true,
        encoding: 'utf8',
      })) {
        if (ALWAYS_EXCLUDED.includes(entry.name)) continue;
        const kind = entry.isDirectory()
          ? 'directory'
          : entry.isSymbolicLink()
            ? 'symlink'
            : entry.isFile()
              ? 'file'
              : null;
        const path = rel === '' ? entry.name : `${rel}/${entry.name}`;
        if (kind === null) {
          opts.onExcluded?.(path, 'unsupported');
          continue;
        }
        candidates.push({ path, kind });
      }
    }
    const ignored = new Set(
      ignoreDir === null
        ? []
        : await checkIgnoredPaths(
            gitDir === undefined ? ignoreDir : projectDir,
            candidates
              .filter(({ kind, path }) =>
                kind === 'directory' ? !trackedDirectories.has(path) : !tracked?.has(path),
              )
              .map(ignorePath),
            { gitDir, noIndex: tracked !== undefined },
          ),
    );
    level = [];
    for (const entry of candidates) {
      if (ignored.has(ignorePath(entry))) {
        if (entry.kind === 'directory' && tracked === undefined) {
          indexedDirectories ??= await listTrackedDirectories(ignoreDir ?? projectDir);
          if (indexedDirectories.has(entry.path)) {
            level.push(entry.path);
            continue;
          }
        }
        opts.onExcluded?.(entry.kind === 'directory' ? `${entry.path}/` : entry.path, 'ignored');
        continue;
      }
      if (entry.kind === 'directory') level.push(entry.path);
      yield entry;
    }
  }
}

async function listTrackedDirectories(dir: string): Promise<Set<string>> {
  const tracked = await getGitForDir(dir).raw(['ls-files', '--cached', '-z']);
  const directories = new Set<string>();
  for (const file of parseNulSeparated(tracked)) {
    for (
      let parent = dirname(file);
      parent !== '.' && !directories.has(parent);
      parent = dirname(parent)
    ) {
      directories.add(parent);
    }
  }
  return directories;
}

export async function collectTrackedFiles(
  projectDir: string,
  opts: CollectTrackedFilesOptions = {},
): Promise<string[]> {
  const files: string[] = [];
  for await (const entry of walkProjectEntries(projectDir, opts)) {
    if (entry.kind === 'file') files.push(entry.path);
  }
  return files.sort();
}

/** Every file and link under `projectDir` the snapshots would record, sorted. */
export async function listWorkspaceEntries(
  projectDir: string,
  opts: CollectTrackedFilesOptions = {},
): Promise<string[]> {
  const entries: string[] = [];
  for await (const entry of walkProjectEntries(projectDir, opts)) {
    if (entry.kind !== 'directory') entries.push(entry.path);
  }
  return entries.sort();
}

/** Report paths for a run, with existing ignored untracked entries omitted from its base as well. */
export async function listWorkspaceChangePaths(
  dir: string,
  basePaths: Iterable<string>,
  options: WorkspaceEntryOptions,
): Promise<{ files: Set<string>; ignored: Set<string> }> {
  const exclusions: string[] = [];
  const files = new Set(
    await listWorkspaceEntries(dir, {
      ...options,
      onExcluded: (path, reason) => {
        if (reason === 'ignored') exclusions.push(path);
      },
    }),
  );
  const ignored = new Set<string>();
  for (const path of basePaths) {
    if (files.has(path) || !coversPath(exclusions, path)) continue;
    const stat = await lstat(join(dir, path)).catch((cause: unknown) => {
      if (hasErrnoCode(cause, 'EACCES', 'EPERM')) {
        ignored.add(path);
        return null;
      }
      if (hasErrnoCode(cause, 'ENOENT', 'ENOTDIR')) return null;
      throw cause;
    });
    if (stat?.isFile() || stat?.isSymbolicLink()) ignored.add(path);
  }
  for (const path of await generatedToolStatePaths(dir, files, options.toolFileStart)) {
    files.delete(path);
  }
  return { files, ignored };
}
