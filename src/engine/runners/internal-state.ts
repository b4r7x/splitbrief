import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, lstatSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { SNAPSHOT_BASELINE_ID } from '../../core/paths.js';
import { CLI_TOOL_CATALOG } from '../../core/runners/cli-tool/catalog.js';
import type { SessionRef } from '../../core/types/session-ref.js';
import { getGitForDir, parseNulSeparated, runGit } from '../../lib/git/client.js';
import { hasErrnoCode } from '../../utils/errno.js';
import { hasBaseline, readManifest } from '../snapshots/manifest.js';
import { currentSandboxSession } from './sandbox/env.js';

const generatedPaths = Object.values(CLI_TOOL_CATALOG).flatMap(({ internalStatePaths }) =>
  internalStatePaths.flatMap((rule) => (typeof rule === 'string' ? [] : [rule.newEmptyFile])),
);

export type ToolFileStart = SessionRef | ReadonlySet<string>;

const standaloneStart = new AsyncLocalStorage<ReadonlySet<string>>();

function presentToolFiles(dir: string): ReadonlySet<string> {
  return new Set(
    generatedPaths.filter((file) => {
      try {
        return lstatSync(join(dir, file), { throwIfNoEntry: false }) !== undefined;
      } catch (cause) {
        if (hasErrnoCode(cause, 'ENOTDIR')) return false;
        if (hasErrnoCode(cause, 'EACCES', 'EPERM', 'ELOOP')) return true;
        throw cause;
      }
    }),
  );
}

export function withStandaloneToolFileStart<T>(
  dir: string,
  operation: () => Promise<T>,
): Promise<T> {
  return standaloneStart.run(presentToolFiles(dir), operation);
}

export function captureToolFileStart(dir: string): ToolFileStart {
  return currentSandboxSession() ?? standaloneStart.getStore() ?? presentToolFiles(dir);
}

export async function isGeneratedToolFile(dir: string, file: string, start: ToolFileStart) {
  if (!generatedPaths.includes(file)) return false;
  try {
    const stat = await lstat(join(dir, file));
    if (!stat.isFile() || stat.size !== 0) return false;
    const parent = dirname(file);
    const [root, actualParent] = await Promise.all([realpath(dir), realpath(join(dir, parent))]);
    if (actualParent !== join(root, parent)) return false;
  } catch (cause) {
    if (hasErrnoCode(cause, 'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP')) return false;
    throw cause;
  }

  if ('sessionId' in start) {
    // Acquisition reads the checkout before the run creates its baseline.
    if (!(await hasBaseline(start.projectDir, start.sessionId))) return false;
    const base = await readManifest(start.projectDir, start.sessionId, SNAPSHOT_BASELINE_ID);
    if (Object.hasOwn(base.fileHashes, file) || base.symlinks?.some((entry) => entry.path === file))
      return false;
  } else if (start.has(file)) return false;

  if (!existsSync(join(dir, '.git'))) return true;
  const indexed = await runGit('ls-files', () =>
    getGitForDir(dir).raw(['ls-files', '--cached', '-z', '--', file]),
  );
  return !parseNulSeparated(indexed).includes(file);
}

export async function generatedToolStatePaths(
  dir: string,
  candidates: ReadonlySet<string>,
  start: ToolFileStart,
): Promise<string[]> {
  const matched: string[] = [];
  for (const file of generatedPaths) {
    if (candidates.has(file) && (await isGeneratedToolFile(dir, file, start))) matched.push(file);
  }
  return matched;
}

export async function withoutGeneratedToolState(
  dir: string,
  paths: string[],
  start: ToolFileStart,
): Promise<string[]> {
  const generated = await generatedToolStatePaths(dir, new Set(paths), start);
  return generated.length === 0 ? paths : paths.filter((path) => !generated.includes(path));
}
