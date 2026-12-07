import type { SessionRef } from '../../../../../core/types/session-ref.js';
import { isGeneratedToolFile } from '../../../../runners/internal-state.js';
import { lstat, readFile, readlink, realpath } from 'node:fs/promises';
import { constants, type Stats } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  assertPathConfined,
  pathConfinementError,
  assertExistingPathConfined,
} from '../../../../../lib/fs/confinement.js';
import { fsError } from '../../../../../lib/fs/secure.js';
import { hasErrnoCode, isENOENT } from '../../../../../utils/errno.js';
import { sha256Hex } from '../../../../../utils/sha256.js';

/** In-memory snapshot value for one entry; never serialized to JSON. */
export type FileSnapshotEntry = { kind: 'absent' } | (FileFingerprint & { bytes: Buffer });

type FileFingerprint = { kind: 'file'; sha256: string; mode: number };
export type ConfinedFileEntry = Extract<FileSnapshotEntry, { kind: 'file' }>;
export type ChangeBlocker = { ancestor: string; fingerprint: FileFingerprint };

/** An entry as a change record holds it: a symlink by its target, the way git records it. */
export type ChangeEntry = FileSnapshotEntry | { kind: 'symlink'; target: string };
export type ChangeFingerprint = Exclude<ChangeEntry, ConfinedFileEntry> | FileFingerprint;

export function assertRegularEntry(fullPath: string, stat: Stats): void {
  if (!stat.isFile()) {
    throw fsError.invalidId('snapshot entry', fullPath, 'must be a regular file');
  }
}

/** The confined entry's own stat, never through a final symlink; null only for ENOENT. */
export async function lstatConfinedEntry(
  projectDir: string,
  relativePath: string,
): Promise<{ fullPath: string; stat: Stats } | null> {
  assertPathConfined(relativePath, projectDir);
  const fullPath = resolve(projectDir, relativePath);
  try {
    return { fullPath, stat: await lstat(fullPath) };
  } catch (err) {
    if (isENOENT(err)) return null;
    throw err;
  }
}

/** Resolves the confined entry; null only for ENOENT, unsafe shapes throw. */
export async function observeConfinedEntry(
  projectDir: string,
  relativePath: string,
): Promise<{ path: string; mode: number } | null> {
  const entry = await lstatConfinedEntry(projectDir, relativePath);
  if (entry === null) return null;
  const { fullPath, stat } = entry;
  if (stat.isSymbolicLink()) throw pathConfinementError.symlinkRead(fullPath);
  assertRegularEntry(fullPath, stat);
  // The final component is a regular file; the realpath walk still rejects a
  // symlinked parent directory that escapes the project root.
  assertExistingPathConfined(relativePath, projectDir);
  return { path: fullPath, mode: stat.mode & 0o777 };
}

async function readRegularEntry(path: string, mode: number): Promise<ConfinedFileEntry> {
  const bytes = await readFile(path, { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
  return { kind: 'file', bytes, sha256: sha256Hex(bytes), mode };
}

export async function readConfinedEntry(
  projectDir: string,
  relativePath: string,
): Promise<FileSnapshotEntry> {
  const observed = await observeConfinedEntry(projectDir, relativePath);
  if (observed === null) return { kind: 'absent' };
  return readRegularEntry(observed.path, observed.mode);
}

async function assertChangeParent(
  projectDir: string,
  relativePath: string,
  fullPath: string,
): Promise<void> {
  const [root, parent] = await Promise.all([
    realpath(projectDir),
    realpath(dirname(fullPath)).catch((cause: unknown) => {
      if (hasErrnoCode(cause, 'ELOOP')) throw pathConfinementError.symlinkParent(fullPath);
      throw cause;
    }),
  ]);
  if (parent !== resolve(root, dirname(relativePath))) {
    throw pathConfinementError.symlinkParent(fullPath);
  }
}

type MissingChangeEntry = { kind: 'absent' } | { kind: 'blocked'; path: string; ancestor: string };

type ChangeEntryObservation =
  | Extract<ChangeEntry, { kind: 'symlink' }>
  | MissingChangeEntry
  | { kind: 'file'; path: string; mode: number }
  | { kind: 'directory'; path: string };

async function observeMissingChangeEntry(
  projectDir: string,
  relativePath: string,
  cause: unknown,
): Promise<MissingChangeEntry> {
  if (!hasErrnoCode(cause, 'ENOENT', 'ENOTDIR', 'ELOOP')) throw cause;
  for (let parent = dirname(relativePath); parent !== '.'; parent = dirname(parent)) {
    let ancestor: Awaited<ReturnType<typeof lstatConfinedEntry>>;
    try {
      ancestor = await lstatConfinedEntry(projectDir, parent);
    } catch (err) {
      if (hasErrnoCode(err, 'ENOTDIR', 'ELOOP')) continue;
      throw err;
    }
    if (ancestor === null) continue;
    await assertChangeParent(projectDir, parent, ancestor.fullPath);
    if (ancestor.stat.isSymbolicLink()) {
      throw pathConfinementError.symlinkParent(resolve(projectDir, relativePath));
    }
    if (ancestor.stat.isFile()) {
      return { kind: 'blocked', path: resolve(projectDir, relativePath), ancestor: parent };
    }
    if (ancestor.stat.isDirectory() && isENOENT(cause)) return { kind: 'absent' };
    throw cause;
  }
  if (!isENOENT(cause)) throw cause;
  await realpath(projectDir);
  return { kind: 'absent' };
}

/** Checks the entry and its parent before opening a regular file. */
export async function observeChangeEntry(
  projectDir: string,
  relativePath: string,
): Promise<ChangeEntryObservation> {
  assertPathConfined(relativePath, projectDir);
  const fullPath = resolve(projectDir, relativePath);
  let stat: Stats;
  try {
    stat = await lstat(fullPath);
  } catch (cause) {
    return observeMissingChangeEntry(projectDir, relativePath, cause);
  }
  await assertChangeParent(projectDir, relativePath, fullPath);
  if (stat.isSymbolicLink()) return { kind: 'symlink', target: await readlink(fullPath) };
  if (stat.isDirectory()) return { kind: 'directory', path: fullPath };
  assertRegularEntry(fullPath, stat);
  return { kind: 'file', path: fullPath, mode: stat.mode & 0o777 };
}

async function readObservedChangeEntry(entry: ChangeEntryObservation): Promise<ChangeEntry> {
  if (entry.kind === 'blocked') {
    throw fsError.invalidId('snapshot entry', entry.path, 'must have a directory as its parent');
  }
  if (entry.kind === 'directory') {
    throw fsError.invalidId('snapshot entry', entry.path, 'must be a regular file');
  }
  return entry.kind === 'file' ? readRegularEntry(entry.path, entry.mode) : entry;
}

/** The confined entry, a symlink by its target and never read through. */
export async function readChangeEntry(
  projectDir: string,
  relativePath: string,
): Promise<ChangeEntry> {
  return readObservedChangeEntry(await observeChangeEntry(projectDir, relativePath));
}

export async function readRunEntryForDiff(
  projectDir: string,
  path: string,
  ref: SessionRef,
): Promise<ChangeEntry> {
  if (await isGeneratedToolFile(projectDir, path, ref)) return { kind: 'absent' };
  return readChangeEntryForDiff(projectDir, path);
}

export async function readChangeEntryForDiff(
  projectDir: string,
  relativePath: string,
  comparison: 'strict' | 'run-base' = 'strict',
): Promise<ChangeEntry> {
  if (comparison === 'run-base') {
    assertPathConfined(relativePath, projectDir);
    const parents = relative(projectDir, resolve(projectDir, relativePath)).split(sep).slice(0, -1);
    let ancestor = '';
    for (const parent of parents) {
      ancestor = join(ancestor, parent);
      const entry = await lstatConfinedEntry(projectDir, ancestor);
      if (entry?.stat.isSymbolicLink()) return { kind: 'absent' };
      if (!entry?.stat.isDirectory()) break;
    }
  }
  const entry = await observeChangeEntry(projectDir, relativePath);
  if (entry.kind === 'blocked' || (entry.kind === 'directory' && comparison === 'run-base')) {
    return { kind: 'absent' };
  }
  return readObservedChangeEntry(entry);
}

export async function captureChangeBlocker(
  projectDir: string,
  relativePath: string,
): Promise<ChangeBlocker | undefined> {
  try {
    const entry = await observeChangeEntry(projectDir, relativePath);
    if (entry.kind !== 'blocked') return undefined;
    const ancestor = await readChangeEntry(projectDir, entry.ancestor);
    if (ancestor.kind !== 'file') return undefined;
    const { kind, sha256, mode } = ancestor;
    return { ancestor: entry.ancestor, fingerprint: { kind, sha256, mode } };
  } catch (cause) {
    if (isUnobservableChangePath(cause)) return undefined;
    throw cause;
  }
}

export async function readSettledChangeEntry(
  projectDir: string,
  relativePath: string,
  captured: ChangeBlocker | undefined,
): Promise<ChangeEntry> {
  const entry = await observeChangeEntry(projectDir, relativePath);
  if (
    entry.kind === 'blocked' &&
    captured?.ancestor === entry.ancestor &&
    sameChangeEntry(await readChangeEntry(projectDir, entry.ancestor), captured.fingerprint)
  ) {
    return { kind: 'absent' };
  }
  return readObservedChangeEntry(entry);
}

function isUnobservableChangePath(cause: unknown): boolean {
  return (
    pathConfinementError.isSymlinkParent(cause) ||
    fsError.isInvalidId(cause) ||
    hasErrnoCode(cause, 'ENOENT', 'ENOTDIR')
  );
}

export async function observeChangeDirectory(
  projectDir: string,
  relativePath: string,
): Promise<string | null> {
  if (relativePath === '.') return resolve(projectDir);
  try {
    const entry = await observeChangeEntry(projectDir, relativePath);
    return entry.kind === 'directory' ? entry.path : null;
  } catch (cause) {
    if (isUnobservableChangePath(cause)) return null;
    throw cause;
  }
}

type EntryFingerprint = FileFingerprint | { kind: 'absent' };

export function sameFileEntry(a: EntryFingerprint, b: EntryFingerprint): boolean {
  if (a.kind === 'absent' || b.kind === 'absent') return a.kind === b.kind;
  return a.sha256 === b.sha256 && (a.mode & 0o777) === (b.mode & 0o777);
}

export function sameChangeEntry(a: ChangeFingerprint, b: ChangeFingerprint): boolean {
  if (a.kind === 'symlink' || b.kind === 'symlink') {
    return a.kind === 'symlink' && b.kind === 'symlink' && a.target === b.target;
  }
  return sameFileEntry(a, b);
}
