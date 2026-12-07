import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readReviewChanges } from '../../../../core/evidence/review-changes.js';
import { isNodeError } from '../../../../utils/errno.js';
import {
  SNAPSHOT_BASELINE_ID,
  SPLITBRIEF_DIR,
  isInternalGitStatusPath,
} from '../../../../core/paths.js';
import type { SnapshotManifest } from '../../../../core/schemas/snapshot.js';
import { readSeedGitignoreRecord } from '../seed.js';
import { gitignoreInsertion } from '../../../../lib/fs/gitignore.js';
import { sha256Hex } from '../../../../utils/sha256.js';
import { assertPathConfined } from '../../../../lib/fs/confinement.js';
import { resolveValidatedBlobPath } from '../../../snapshots/blob-resolver.js';
import { hashFile, collectTrackedFiles } from '../../../snapshots/files.js';
import { readManifest } from '../../../snapshots/manifest.js';
import {
  writeConfinedEntry,
  removeConfinedSymlink,
} from '../../approval/file-snapshots/entry/write.js';
import {
  type ChangeEntry,
  readChangeEntryForDiff,
  readConfinedEntry,
} from '../../approval/file-snapshots/entry/read.js';
import {
  GITIGNORE_FILE,
  stripGitignoreBookkeeping,
} from '../../approval/staged-project/gitignore.js';

type BaseSnapshot = {
  projectDir: string;
  sessionId: string;
  snapshotId: string;
  manifest: SnapshotManifest;
  baseline: SnapshotManifest;
  entries: ReadonlyMap<string, SnapshotManifest['fileEntries'][number]>;
  baselineEntries: ReadonlyMap<string, SnapshotManifest['fileEntries'][number]>;
  /** Undefined for a manifest written before symlinks and base modes were recorded. */
  symlinks: ReadonlyMap<string, string> | undefined;
};

async function readBaseSnapshot(base: {
  projectDir: string;
  sessionId: string;
  snapshotId: string;
}): Promise<BaseSnapshot> {
  const manifest = await readManifest(base.projectDir, base.sessionId, base.snapshotId);
  const baseline =
    base.snapshotId === SNAPSHOT_BASELINE_ID
      ? manifest
      : await readManifest(base.projectDir, base.sessionId, SNAPSHOT_BASELINE_ID);
  return {
    ...base,
    manifest,
    baseline,
    entries: new Map(manifest.fileEntries.map((entry) => [entry.path, entry])),
    baselineEntries: new Map(baseline.fileEntries.map((entry) => [entry.path, entry])),
    symlinks:
      manifest.symlinks === undefined
        ? undefined
        : new Map(manifest.symlinks.map((entry) => [entry.path, entry.target])),
  };
}

function baseFileHash(manifest: SnapshotManifest, file: string): string | undefined {
  return Object.hasOwn(manifest.fileHashes, file) ? manifest.fileHashes[file] : undefined;
}

function baseFileEntry(snapshot: BaseSnapshot, file: string, hash: string) {
  const entry = snapshot.entries.get(file);
  const inherited = entry === undefined && baseFileHash(snapshot.baseline, file) === hash;
  const resolvedEntry = inherited ? snapshot.baselineEntries.get(file) : entry;
  // A manifest without `symlinks` predates recorded modes, the same rule Apply and run.patch read.
  const mode = snapshot.symlinks === undefined ? undefined : resolvedEntry?.mode;
  return { entry: resolvedEntry, inherited, mode };
}

export async function readStartingGitignore(base: Parameters<typeof readBaseSnapshot>[0]) {
  const snapshot = await readBaseSnapshot(base);
  const target = snapshot.symlinks?.get(GITIGNORE_FILE);
  if (target !== undefined) return { target };
  const hash = baseFileHash(snapshot.manifest, GITIGNORE_FILE);
  if (!hash) return undefined;
  return { hash, mode: baseFileEntry(snapshot, GITIGNORE_FILE, hash).mode };
}

function sameExecutableBit(left: number, right: number): boolean {
  return (left & 0o100) === (right & 0o100);
}

function matchesBaseFile(entry: ChangeEntry, hash: string, baseMode: number | undefined): boolean {
  return (
    entry.kind === 'file' &&
    entry.sha256 === hash &&
    (baseMode === undefined || sameExecutableBit(entry.mode, baseMode))
  );
}

function gitignoreAfterSetup(before: Buffer | null, historical = false): Buffer | null {
  const edit = gitignoreInsertion(before, SPLITBRIEF_DIR + '/');
  if (edit === null) return null;
  if (before === null) return edit.bytes;
  if (edit.offset === before.length) return Buffer.concat([before, edit.bytes]);
  const prefix = before.subarray(0, edit.offset);
  const suffix = before.subarray(edit.offset);
  return Buffer.concat(
    historical
      ? [Buffer.from(prefix.toString('utf8')), edit.bytes, Buffer.from(suffix.toString('utf8'))]
      : [prefix, edit.bytes, suffix],
  );
}

// A snapshot stores a blob only for the files it captured; an unchanged file inherits the baseline's.
async function baseBlob(
  snapshot: BaseSnapshot,
  file: string,
  hash: string,
): Promise<{ path: string; mode: number | undefined } | null> {
  const { entry: resolvedEntry, inherited, mode } = baseFileEntry(snapshot, file, hash);
  if (resolvedEntry?.hash !== hash) return null;
  const path = await resolveValidatedBlobPath({
    projectDir: snapshot.projectDir,
    sessionId: snapshot.sessionId,
    snapshotId: inherited ? SNAPSHOT_BASELINE_ID : snapshot.snapshotId,
    path: file,
    entry: resolvedEntry,
  });
  return path === null ? null : { path, mode };
}

type RunBaseEntry =
  | { kind: 'file'; bytes: Buffer; mode: number | undefined }
  | { kind: 'symlink'; target: string };

export type RunBaseFile =
  | { kind: 'absent' }
  | { kind: 'new'; current: Exclude<ChangeEntry, { kind: 'absent' }> }
  | { kind: 'unchanged' }
  | { kind: 'changed'; base: RunBaseEntry | null; current: ChangeEntry };

export type RunBaseContents =
  | { kind: 'absent' }
  | { kind: 'new' }
  | { kind: 'unchanged' }
  | { kind: 'changed'; base: { bytes: Buffer } | null };

// A completed task refreshes its fingerprint. Its first captured input still describes the
// entry before that task wrote it. An unknown input cannot prove that a link was added.
function historicalFingerprints(input: {
  projectDir: string;
  sessionId: string;
  fingerprints?: Readonly<Record<string, string>> | undefined;
}) {
  const starts = new Map<string, string | undefined>(Object.entries(input.fingerprints ?? {}));
  const history = readReviewChanges(input);
  for (const change of history?.changes.toReversed() ?? []) {
    const before = change.kind === 'captured' ? change.before : undefined;
    starts.set(
      change.path,
      before === null
        ? 'missing'
        : before && 'symlink' in before
          ? `symlink:${before.symlink}`
          : undefined,
    );
  }
  return starts;
}

/**
 * A typed reader of entries at the run base, compared with the workspace: absent from both, new
 * when the base holds no entry for a workspace entry (the walk skipped it, or listed it with the
 * empty hash of a file it could not read), unchanged, or changed with its base entry (null when a
 * base file blob is absent; mode is undefined in a manifest older than modes) and the final
 * workspace entry. Symlinks compare by target string; regular files compare by bytes and
 * owner-executable bit. It reads the base snapshot once, however many paths it then reads.
 */
export async function createRunBaseReader(input: {
  projectDir: string;
  sessionId: string;
  snapshotId: string;
  workspaceDir: string;
  fingerprints?: Readonly<Record<string, string>> | undefined;
}): Promise<(file: string) => Promise<RunBaseFile>> {
  const snapshot = await readBaseSnapshot(input);
  let historical: ReturnType<typeof historicalFingerprints> | undefined;
  return async (file) => {
    const hash = baseFileHash(snapshot.manifest, file);
    let current: ChangeEntry;
    try {
      current = await readChangeEntryForDiff(input.workspaceDir, file, 'run-base');
    } catch (cause) {
      if (
        hash === '' &&
        isNodeError(cause) &&
        (cause.code === 'EACCES' || cause.code === 'EPERM') &&
        cause.syscall === 'open' &&
        cause.path === resolve(input.workspaceDir, file)
      ) {
        return { kind: 'unchanged' };
      }
      throw cause;
    }
    if (file === GITIGNORE_FILE) {
      // The seed saves the prior entry only when setup wrote the rule. New seeds also store the
      // actual post-setup entry; historical seeds omit it and rewrote exceptions via UTF-8 text.
      const setup = await readSeedGitignoreRecord(input);
      if (setup !== undefined) {
        const bytes = setup.after?.bytes ?? gitignoreAfterSetup(setup.before?.bytes ?? null, true);
        if (bytes !== null) {
          const mode = setup.after?.mode ?? setup.before?.mode ?? 0o644;
          if (matchesBaseFile(current, sha256Hex(bytes), mode)) return { kind: 'unchanged' };
          return { kind: 'changed', base: { kind: 'file', bytes, mode }, current };
        }
      }
    }
    let baseTarget = snapshot.symlinks?.get(file);
    if (snapshot.symlinks === undefined && hash === undefined) {
      historical ??= historicalFingerprints(input);
      const fingerprint = historical.get(file);
      if (fingerprint?.startsWith('symlink:')) baseTarget = fingerprint.slice('symlink:'.length);
      else if (current.kind === 'symlink' && fingerprint !== 'missing')
        return { kind: 'unchanged' };
    }
    if (baseTarget !== undefined) {
      if (current.kind === 'symlink' && current.target === baseTarget) {
        return { kind: 'unchanged' };
      }
      return {
        kind: 'changed',
        base: { kind: 'symlink', target: baseTarget },
        current,
      };
    }
    if (hash === undefined || hash === '') {
      return current.kind === 'absent' ? { kind: 'absent' } : { kind: 'new', current };
    }
    const { mode: baseMode } = baseFileEntry(snapshot, file, hash);
    if (matchesBaseFile(current, hash, baseMode)) {
      return { kind: 'unchanged' };
    }
    const blob = await baseBlob(snapshot, file, hash);
    const base: RunBaseEntry | null =
      blob === null ? null : { kind: 'file', bytes: await readFile(blob.path), mode: blob.mode };
    return { kind: 'changed', base, current };
  };
}

/**
 * A contents-only reader for check-definition validation: hashes the file target bytes against the
 * base snapshot's regular-file hashes without checking executable bits or admitting base symlinks.
 */
export async function createRunBaseContentsReader(input: {
  projectDir: string;
  sessionId: string;
  snapshotId: string;
  workspaceDir: string;
}): Promise<(file: string) => Promise<RunBaseContents>> {
  const snapshot = await readBaseSnapshot(input);
  return async (file) => {
    assertPathConfined(file, input.workspaceDir);
    const current = await hashFile(join(input.workspaceDir, file));
    const hash = baseFileHash(snapshot.manifest, file);
    if (hash === undefined || hash === '') {
      return current === null ? { kind: 'absent' } : { kind: 'new' };
    }
    if (current === hash) return { kind: 'unchanged' };
    const blob = await baseBlob(snapshot, file, hash);
    const base = blob === null ? null : { bytes: await readFile(blob.path) };
    if (file === GITIGNORE_FILE && current !== null && base !== null) {
      const afterSetup = gitignoreAfterSetup(base.bytes);
      if (afterSetup !== null && sha256Hex(afterSetup) === current) return { kind: 'unchanged' };
    }
    return { kind: 'changed', base };
  };
}

export async function reconcileWorkspaceToBase(input: {
  projectDir: string;
  sessionId: string;
  snapshotId: string;
  workspaceDir: string;
  keep: readonly string[];
}): Promise<void> {
  const { projectDir, workspaceDir } = input;
  const snapshot = await readBaseSnapshot(input);
  const { manifest } = snapshot;
  const keep = new Set(input.keep);
  for (const [file, hash] of Object.entries(manifest.fileHashes)) {
    if (keep.has(file) || isInternalGitStatusPath(file) || hash === '') continue;
    assertPathConfined(file, workspaceDir);
    if ((await hashFile(join(workspaceDir, file))) === hash) continue;
    const blob = await baseBlob(snapshot, file, hash);
    if (blob === null) continue;
    const current = await readConfinedEntry(workspaceDir, file);
    const bytes = await readFile(blob.path);
    if (
      file === '.gitignore' &&
      current.kind === 'file' &&
      stripGitignoreBookkeeping(current.bytes.toString('utf8')) ===
        stripGitignoreBookkeeping(bytes.toString('utf8'))
    )
      continue;
    await writeConfinedEntry(workspaceDir, file, {
      kind: 'file',
      bytes,
      sha256: hash,
      mode: current.kind === 'file' ? current.mode : 0o644,
    });
  }
  for (const file of await collectTrackedFiles(workspaceDir, { ignoreProjectDir: projectDir })) {
    if (keep.has(file) || isInternalGitStatusPath(file) || Object.hasOwn(manifest.fileHashes, file))
      continue;
    if (file === '.gitignore') {
      const entry = await readConfinedEntry(workspaceDir, file);
      if (entry.kind === 'file' && stripGitignoreBookkeeping(entry.bytes.toString('utf8')) === '')
        continue;
    }
    await removeConfinedSymlink(workspaceDir, file);
    await writeConfinedEntry(workspaceDir, file, { kind: 'absent' });
  }
}
