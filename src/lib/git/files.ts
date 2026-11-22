import { resolve } from 'node:path';
import { spawnPipe } from '../process/spawn/lifecycle.js';
import type { GitClient } from './client.js';
import { getGitForDir, gitBinary, parseNulSeparated, runGit } from './client.js';

const GITLINK_MODE = '160000';

function getStatusPaths(status: Awaited<ReturnType<GitClient['status']>>): string[] {
  return [
    ...new Set(status.files.flatMap((file) => (file.from ? [file.from, file.path] : [file.path]))),
  ];
}

export async function getGitStatus(dir: string): Promise<{
  files: Array<{ path: string }>;
  not_added: string[];
}> {
  return runGit('status', () => getGitForDir(dir).status());
}

export async function getCurrentChangedFiles(dir: string): Promise<string[]> {
  return runGit('status --porcelain', async () => getStatusPaths(await getGitForDir(dir).status()));
}

export async function listTrackedAndUntrackedFiles(dir: string): Promise<string[] | null> {
  try {
    const output = await getGitForDir(dir).raw([
      'ls-files',
      '--cached',
      '--others',
      '--exclude-standard',
      '-z',
    ]);
    return parseNulSeparated(output);
  } catch {
    return null;
  }
}

/**
 * Ignored untracked paths of the work tree whose top is `dir`; a wholly ignored directory is one
 * `dir/` entry. A directory that holds only ignored files lists those files, not itself.
 */
export async function listIgnoredPaths(dir: string): Promise<string[]> {
  try {
    return parseNulSeparated(
      await getGitForDir(dir).raw([
        // Status must not refresh the index that the run's checkout audit compares.
        '--no-optional-locks',
        'status',
        '--porcelain',
        '-z',
        '--ignored=matching',
        // `status.showUntrackedFiles=no` would reject the ignored listing.
        '--untracked-files=normal',
        '--no-renames',
      ]),
    )
      .filter((entry) => entry.startsWith('!! '))
      .map((entry) => entry.slice(3));
  } catch {
    return [];
  }
}

export async function listGitlinkPaths(dir: string): Promise<string[]> {
  try {
    const output = await getGitForDir(dir).raw(['ls-files', '--stage', '-z']);
    const gitlinks: string[] = [];
    for (const entry of parseNulSeparated(output)) {
      const tab = entry.indexOf('\t');
      if (tab === -1) continue;
      const mode = entry.slice(0, entry.indexOf(' '));
      if (mode === GITLINK_MODE) gitlinks.push(entry.slice(tab + 1));
    }
    return gitlinks;
  } catch {
    return [];
  }
}

export async function listTrackedPathsAtRef(dir: string, ref: string): Promise<string[]> {
  return runGit('ls-tree', async () =>
    parseNulSeparated(await getGitForDir(dir).raw(['ls-tree', '-r', '--name-only', '-z', ref])),
  );
}

export async function checkIgnoredPaths(
  dir: string,
  paths: string[],
  opts: { gitDir?: string | undefined; noIndex?: boolean } = {},
): Promise<string[]> {
  if (paths.length === 0) return [];
  const { gitDir, noIndex } = opts;
  const repoArgs = gitDir === undefined ? [] : ['--git-dir', gitDir, '--work-tree', resolve(dir)];
  const chunks: string[] = [];
  try {
    return await spawnPipe({
      command: gitBinary(),
      args: [...repoArgs, 'check-ignore', ...(noIndex ? ['--no-index'] : []), '--stdin', '-z'],
      cwd: dir,
      detached: true,
      stdin: paths.join('\0'),
      onStdout: (chunk) => {
        chunks.push(chunk);
      },
      onStderr: () => undefined,
      onClose: (code) => {
        if (code !== 0 && code !== 1) return [];
        return parseNulSeparated(chunks.join(''));
      },
    });
  } catch {
    return [];
  }
}
