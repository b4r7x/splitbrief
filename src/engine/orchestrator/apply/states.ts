import { readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isInternalGitStatusPath, SNAPSHOT_BASELINE_ID } from '../../../core/paths.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { error } from '../../../utils/error.js';
import { sha256Hex } from '../../../utils/sha256.js';
import { resolveValidatedBlobPath } from '../../snapshots/blob-resolver.js';
import {
  listWorkspaceChangePaths,
  walkProjectEntries,
  type WorkspaceEntryOptions,
} from '../../snapshots/files.js';
import { readManifest } from '../../snapshots/manifest.js';
import {
  type AcquisitionBaseline,
  captureAcquisitionBaseline,
} from '../approval/file-snapshots/entry/baseline.js';
import {
  type ChangeBlocker,
  type ChangeEntry,
  captureChangeBlocker,
  readChangeEntry,
} from '../approval/file-snapshots/entry/read.js';
import { stripGitignoreBookkeeping } from '../approval/staged-project/gitignore.js';
import { workspaceEntryOptions } from '../run/workspace.js';
import { readApplyEntry } from './entry-read.js';

export type SideEntry =
  | { kind: 'absent' }
  | { kind: 'file'; sha256: string; mode: number }
  | { kind: 'symlink'; target: string };

/** A base file's `mode` is undefined only in a manifest written before modes were recorded. */
export type BaseEntry =
  | { kind: 'absent' }
  | { kind: 'file'; sha256: string; blob: string | null; mode: number | undefined }
  | { kind: 'symlink'; target: string };

export type ApplyStates = {
  projectDir: string;
  workspaceDir: string;
  workspaceEntryOptions: WorkspaceEntryOptions;
  base: ReadonlyMap<string, BaseEntry>;
  ours: ReadonlyMap<string, SideEntry>;
  theirs: ReadonlyMap<string, SideEntry>;
  checkoutBlockers: ReadonlyMap<string, ChangeBlocker>;
  theirsBaseline: AcquisitionBaseline;
  ignored: ReadonlySet<string>;
};

export async function readBaseBytes(path: string, entry: BaseEntry): Promise<Buffer | null> {
  if (entry.kind !== 'file' || entry.blob === null) return null;
  const bytes = await readFile(entry.blob);
  if (sha256Hex(bytes) !== entry.sha256) {
    throw error('apply-base-changed', `Base changed after Apply capture: ${path}`, { path });
  }
  return bytes;
}

export async function normalizeWorkspaceEntry(
  entry: ChangeEntry,
  path: string,
  base: ReadonlyMap<string, BaseEntry>,
): Promise<ChangeEntry> {
  if (path !== '.gitignore' || entry.kind !== 'file') return entry;
  const baseEntry = base.get(path) ?? { kind: 'absent' };
  const baseBytes = await readBaseBytes(path, baseEntry);
  const bytes = Buffer.from(
    stripGitignoreBookkeeping(entry.bytes.toString('utf8'), baseBytes?.toString('utf8') ?? null),
  );
  if (bytes.length === 0 && baseEntry.kind === 'absent') return { kind: 'absent' };
  return { kind: 'file', bytes, sha256: sha256Hex(bytes), mode: entry.mode & 0o777 };
}

async function captureCheckoutState(
  projectDir: string,
  paths: Iterable<string>,
  ignored: ReadonlySet<string>,
): Promise<{
  entries: ReadonlyMap<string, SideEntry>;
  baseline: AcquisitionBaseline;
}> {
  const baseline = new Map(await captureAcquisitionBaseline(projectDir));
  const entries = new Map<string, SideEntry>();
  for (const [path, fingerprint] of baseline) {
    if (!isInternalGitStatusPath(path) && !ignored.has(path))
      entries.set(path, { kind: 'file', ...fingerprint });
  }
  for await (const entry of walkProjectEntries(projectDir)) {
    if (isInternalGitStatusPath(entry.path) || entry.kind !== 'symlink' || ignored.has(entry.path))
      continue;
    entries.set(entry.path, {
      kind: 'symlink',
      target: await readlink(join(projectDir, entry.path)),
    });
  }
  // Every path that can be promoted needs a checkout fingerprint, even when
  // the checkout's own rules would omit it.
  for (const path of paths) {
    if (entries.has(path)) continue;
    const entry = await readApplyEntry(projectDir, path);
    if (entry?.kind === 'file') {
      const { sha256, mode } = entry;
      entries.set(path, { kind: 'file', sha256, mode });
      baseline.set(path, { sha256, mode });
    } else if (entry?.kind === 'symlink') entries.set(path, entry);
  }
  return { entries, baseline };
}

export async function captureWorkspaceState(
  workspaceDir: string,
  options: WorkspaceEntryOptions,
  base: ReadonlyMap<string, BaseEntry>,
): Promise<ReadonlyMap<string, SideEntry>> {
  const { files } = await listWorkspaceChangePaths(workspaceDir, base.keys(), options);
  return readWorkspaceState(workspaceDir, files, base);
}

async function readWorkspaceState(
  workspaceDir: string,
  paths: ReadonlySet<string>,
  base: ReadonlyMap<string, BaseEntry>,
): Promise<ReadonlyMap<string, SideEntry>> {
  const entries = new Map<string, SideEntry>();
  for (const path of paths) {
    if (isInternalGitStatusPath(path)) continue;
    const entry = await normalizeWorkspaceEntry(
      await readChangeEntry(workspaceDir, path),
      path,
      base,
    );
    if (entry.kind === 'file') {
      entries.set(path, { kind: 'file', sha256: entry.sha256, mode: entry.mode & 0o777 });
    } else if (entry.kind === 'symlink') entries.set(path, entry);
  }
  return entries;
}

export async function captureWorkspaceComparison(input: {
  projectDir: string;
  sessionId: string;
  snapshotId: string;
  workspaceDir: string;
  workspaceEntryOptions: WorkspaceEntryOptions;
}): Promise<Pick<ApplyStates, 'base' | 'ours' | 'ignored'>> {
  const { projectDir, sessionId, snapshotId, workspaceDir, workspaceEntryOptions } = input;
  const manifest = await readManifest(projectDir, sessionId, snapshotId);
  const baseline =
    snapshotId === SNAPSHOT_BASELINE_ID
      ? manifest
      : await readManifest(projectDir, sessionId, SNAPSHOT_BASELINE_ID);
  const entries = new Map(manifest.fileEntries.map((entry) => [entry.path, entry]));
  const baselineEntries = new Map(baseline.fileEntries.map((entry) => [entry.path, entry]));
  const base = new Map<string, BaseEntry>();
  for (const [path, hash] of Object.entries(manifest.fileHashes)) {
    if (isInternalGitStatusPath(path)) continue;
    const entry = entries.get(path);
    const inherited = entry === undefined && baseline.fileHashes[path] === hash;
    const resolvedEntry = inherited ? baselineEntries.get(path) : entry;
    const blob =
      hash !== '' && resolvedEntry?.hash === hash
        ? await resolveValidatedBlobPath({
            projectDir,
            sessionId,
            snapshotId: inherited ? SNAPSHOT_BASELINE_ID : snapshotId,
            path,
            entry: resolvedEntry,
          })
        : null;
    // A manifest without `symlinks` predates recorded modes, the same rule `run.patch` reads.
    const mode = manifest.symlinks === undefined ? undefined : resolvedEntry?.mode;
    base.set(path, { kind: 'file', sha256: hash, blob, mode });
  }
  for (const { path, target } of manifest.symlinks ?? []) {
    if (!isInternalGitStatusPath(path)) base.set(path, { kind: 'symlink', target });
  }

  const { files, ignored } = await listWorkspaceChangePaths(
    workspaceDir,
    base.keys(),
    workspaceEntryOptions,
  );
  for (const path of ignored) base.delete(path);
  const ours = await readWorkspaceState(workspaceDir, files, base);
  return { base, ours, ignored };
}

async function captureApplyComparison(input: {
  projectDir: string;
  sessionId: string;
  workspace: NonNullable<WorkflowState['workspace']>;
}): Promise<Omit<ApplyStates, 'checkoutBlockers'>> {
  const { projectDir, sessionId, workspace } = input;
  const workspaceDir = workspace.path;
  const options = workspaceEntryOptions({ projectDir, sessionId }, workspace);
  const workspaceComparison = await captureWorkspaceComparison({
    projectDir,
    sessionId,
    snapshotId: workspace.base.snapshotId,
    workspaceDir,
    workspaceEntryOptions: options,
  });
  const { base, ours, ignored } = workspaceComparison;
  const checkout = await captureCheckoutState(
    projectDir,
    new Set([...base.keys(), ...ours.keys()]),
    ignored,
  );
  return {
    projectDir,
    workspaceDir,
    workspaceEntryOptions: options,
    ...workspaceComparison,
    theirs: checkout.entries,
    theirsBaseline: checkout.baseline,
  };
}

export async function captureApplyStates(
  input: Parameters<typeof captureApplyComparison>[0],
): Promise<ApplyStates> {
  const comparison = await captureApplyComparison(input);
  const checkoutBlockers = new Map<string, ChangeBlocker>();
  for (const path of comparison.base.keys()) {
    if (comparison.ours.has(path) || comparison.theirs.has(path)) continue;
    const blocker = await captureChangeBlocker(comparison.projectDir, path);
    if (blocker !== undefined) checkoutBlockers.set(path, blocker);
  }
  return { ...comparison, checkoutBlockers };
}

export function sameSideEntry(left: SideEntry, right: SideEntry): boolean {
  switch (left.kind) {
    case 'absent':
      return right.kind === 'absent';
    case 'symlink':
      return right.kind === 'symlink' && left.target === right.target;
    case 'file':
      return right.kind === 'file' && left.sha256 === right.sha256 && left.mode === right.mode;
  }
}

/** The stable fingerprint of one side of the run: absent, a file's hash and mode, or a symlink's target. */
export function entryKey(entry: SideEntry): string {
  switch (entry.kind) {
    case 'absent':
      return 'absent';
    case 'symlink':
      return `symlink:${entry.target}`;
    case 'file':
      return `file:${entry.sha256}:${entry.mode.toString(8)}`;
  }
}

/**
 * The side still holds the run base entry: nothing, the same link target, or
 * the same file bytes and mode. A base without a mode compares bytes only.
 */
export function sameAsBase(side: SideEntry, base: BaseEntry): boolean {
  switch (base.kind) {
    case 'absent':
      return side.kind === 'absent';
    case 'symlink':
      return side.kind === 'symlink' && side.target === base.target;
    case 'file':
      return (
        side.kind === 'file' &&
        // A base that recorded no hash never equals a side: it is an unknown, not an empty file.
        base.sha256 !== '' &&
        side.sha256 === base.sha256 &&
        (base.mode === undefined || side.mode === base.mode)
      );
  }
}

/**
 * The run diff of a captured workspace: every path the workspace changed from
 * the run base, a mode-only change included, keyed to its entry fingerprint.
 */
export function candidateOf(states: Pick<ApplyStates, 'base' | 'ours'>): Record<string, string> {
  const candidate: Record<string, string> = {};
  const paths = [...new Set([...states.base.keys(), ...states.ours.keys()])];
  for (const path of paths) {
    const base = states.base.get(path) ?? { kind: 'absent' };
    const ours = states.ours.get(path) ?? { kind: 'absent' };
    if (!sameAsBase(ours, base)) candidate[path] = entryKey(ours);
  }
  return candidate;
}

export async function captureReviewedCandidate(input: {
  projectDir: string;
  sessionId: string;
  workspace: NonNullable<WorkflowState['workspace']>;
}): Promise<Record<string, string>> {
  return candidateOf(await captureApplyComparison(input));
}

type ApplySide = 'ours' | 'theirs';

export function sideChangedError(side: ApplySide, path: string) {
  return error(
    side === 'ours' ? 'apply-workspace-changed' : 'apply-checkout-changed',
    `${side === 'ours' ? 'Workspace' : 'Checkout'} changed after Apply capture: ${path}`,
    { path },
  );
}

export async function readSideEntry({
  states,
  path,
  side,
  expected,
}: {
  states: ApplyStates;
  path: string;
  side: ApplySide;
  expected: Extract<SideEntry, { kind: 'file' }>;
}): Promise<Extract<ChangeEntry, { kind: 'file' }>> {
  const dir = side === 'ours' ? states.workspaceDir : states.projectDir;
  const observed = await readApplyEntry(dir, path);
  const current =
    observed !== null && side === 'ours'
      ? await normalizeWorkspaceEntry(observed, path, states.base)
      : observed;
  if (current === null || current.kind !== 'file' || !sameSideEntry(current, expected)) {
    throw sideChangedError(side, path);
  }
  return current;
}

function verifySideEntries(
  side: ApplySide,
  captured: ReadonlyMap<string, SideEntry>,
  current: ReadonlyMap<string, SideEntry>,
): void {
  const paths = [...new Set([...captured.keys(), ...current.keys()])].sort();
  for (const path of paths) {
    const expected = captured.get(path);
    const entry = current.get(path);
    if (expected === undefined || entry === undefined || !sameSideEntry(expected, entry)) {
      throw sideChangedError(side, path);
    }
  }
}

export async function verifyApplyStates(states: ApplyStates): Promise<void> {
  const [checkout, ours] = await Promise.all([
    captureCheckoutState(
      states.projectDir,
      new Set([...states.base.keys(), ...states.ours.keys(), ...states.theirs.keys()]),
      states.ignored,
    ),
    captureWorkspaceState(states.workspaceDir, states.workspaceEntryOptions, states.base),
  ]);
  verifySideEntries('theirs', states.theirs, checkout.entries);
  verifySideEntries('ours', states.ours, ours);
}
