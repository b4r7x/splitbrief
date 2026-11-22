import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { checkIgnoredPaths, listTrackedPathsAtRef } from '../../lib/git/files.js';
import { INTERNAL_SKIP_DIRS } from '../../core/paths.js';

export type CollectTrackedFilesOptions = {
  ignoreProjectDir?: string | null | undefined;
  trackedHead?: string | undefined;
  onExcluded?: (path: string, reason: 'ignored' | 'unsupported') => void;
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
  let level = [''];
  while (level.length > 0) {
    const candidates: ProjectEntry[] = [];
    for (const rel of level) {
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
        opts.onExcluded?.(entry.kind === 'directory' ? `${entry.path}/` : entry.path, 'ignored');
        continue;
      }
      if (entry.kind === 'directory') level.push(entry.path);
      yield entry;
    }
  }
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
