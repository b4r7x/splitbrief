import { mkdir, readFile, readlink, stat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type {
  SnapshotFileEntry,
  SnapshotManifest,
  SnapshotPhase,
} from '../../core/schemas/snapshot.js';
import {
  baselineDir,
  snapshotDir,
  snapshotFilesDir,
  SNAPSHOT_BASELINE_ID,
} from '../../core/paths.js';
import { SECURE_FILE_MODE } from '../../lib/fs/secure.js';
import {
  assertExistingPathConfined,
  assertWritablePathConfined,
} from '../../lib/fs/confinement.js';
import type { EventBus } from '../events/types.js';
import type { Phase } from '../../core/schemas/enums.js';
import { acquireSnapshotLock } from './lock.js';
import { type CollectTrackedFilesOptions, hashFile, walkProjectEntries } from './files.js';
import { encodeSnapshotPath, generateSnapshotId } from './path-codec.js';
import { withoutGeneratedToolState } from '../runners/internal-state.js';
import { hasBaseline, readManifest, writeManifest } from './manifest.js';
import { sha256Hex } from '../../utils/sha256.js';
import { nowIso } from '../../utils/format/time.js';

const GITIGNORE_PATH = '.gitignore';

type SourceFile = { bytes: Buffer; mode: number };

export type CreateSnapshotOptions = Pick<
  CollectTrackedFilesOptions,
  'ignoreProjectDir' | 'trackedHead'
> & {
  projectDir: string;
  sessionId: string;
  sourceDir?: string | undefined;
  gitignore?: SourceFile | null | undefined;
  phase: SnapshotPhase;
  name?: string;
  taskIndex?: number;
  checkoutRevision?: number;
  bus?: EventBus;
  eventPhase?: Phase;
};

export type CreateSnapshotResult = {
  manifest: SnapshotManifest;
  snapshotDir: string;
  isFirstSnapshot: boolean;
};

async function captureFile(opts: {
  projectDir: string;
  path: string;
  filesDir: string;
  storageDir: string;
  force: boolean;
  baselineHash?: string | undefined;
  baselineMode?: number | undefined;
  seed?: SourceFile | undefined;
}): Promise<{ hash: string; entry?: SnapshotFileEntry }> {
  const { projectDir, path, filesDir, storageDir, force, baselineHash, baselineMode, seed } = opts;
  if (seed === undefined) assertExistingPathConfined(path, projectDir);
  const hash =
    seed === undefined ? ((await hashFile(join(projectDir, path))) ?? '') : sha256Hex(seed.bytes);
  const encodedName = encodeSnapshotPath(path);
  const absPath = join(projectDir, path);

  let contents: Buffer;
  let mode: number;
  try {
    mode = seed?.mode ?? (await stat(absPath)).mode & 0o777;
    if (!force && hash === (baselineHash ?? '') && mode === baselineMode) {
      return { hash };
    }
    contents = seed?.bytes ?? (await readFile(absPath));
  } catch {
    // Read failure (unreadable/removed source). The path stays tracked via its
    // hash, but no blob is written and no entry is recorded — restore reports it
    // as a missing snapshot file rather than reading a blob that never existed.
    return { hash };
  }

  // Write failure means snapshot storage is broken; propagating fails the whole
  // snapshot instead of silently recording an entry whose blob is absent.
  const blobPath = join(filesDir, encodedName);
  assertWritablePathConfined(relative(storageDir, blobPath), storageDir);
  await writeFile(blobPath, contents, { mode: SECURE_FILE_MODE });

  return { hash, entry: { path, hash, encodedName, mode } };
}

function buildManifest(opts: {
  id: string;
  sessionId: string;
  phase: SnapshotPhase;
  fileHashes: Record<string, string>;
  fileEntries: SnapshotFileEntry[];
  symlinks: NonNullable<SnapshotManifest['symlinks']>;
  trackedFileCount: number;
  name?: string | undefined;
  taskIndex?: number | undefined;
  checkoutRevision?: number | undefined;
}): SnapshotManifest {
  return {
    version: 1,
    id: opts.id,
    sessionId: opts.sessionId,
    createdAt: nowIso(),
    phase: opts.phase,
    fileHashes: opts.fileHashes,
    fileEntries: opts.fileEntries,
    symlinks: opts.symlinks,
    trackedFileCount: opts.trackedFileCount,
    ...(opts.name !== undefined && { name: opts.name }),
    ...(opts.taskIndex !== undefined && { taskIndex: opts.taskIndex }),
    ...(opts.checkoutRevision !== undefined && { checkoutRevision: opts.checkoutRevision }),
  };
}

export async function createSnapshot(opts: CreateSnapshotOptions): Promise<CreateSnapshotResult> {
  const {
    projectDir,
    sessionId,
    sourceDir = projectDir,
    phase,
    name,
    taskIndex,
    bus,
    eventPhase,
  } = opts;
  const release = await acquireSnapshotLock(projectDir, sessionId);
  let result: CreateSnapshotResult;
  try {
    const gitignore = opts.gitignore;
    const trackedPaths: string[] = [];
    const symlinks: NonNullable<SnapshotManifest['symlinks']> = [];
    for await (const entry of walkProjectEntries(sourceDir, {
      ignoreProjectDir: opts.ignoreProjectDir,
      trackedHead: opts.trackedHead,
    })) {
      if (gitignore === null && entry.path === GITIGNORE_PATH) continue;
      if (entry.kind === 'file') trackedPaths.push(entry.path);
      if (entry.kind === 'symlink') {
        symlinks.push({ path: entry.path, target: await readlink(join(sourceDir, entry.path)) });
      }
    }
    trackedPaths.sort();

    if (!(await hasBaseline(projectDir, sessionId))) {
      const filesDir = join(baselineDir({ projectDir, sessionId }), 'files');
      assertWritablePathConfined(relative(projectDir, filesDir), projectDir);
      await mkdir(filesDir, { recursive: true });
      assertWritablePathConfined(relative(projectDir, filesDir), projectDir);

      const fileHashes: Record<string, string> = {};
      const fileEntries: SnapshotFileEntry[] = [];

      for (const path of trackedPaths) {
        const captured = await captureFile({
          projectDir: sourceDir,
          storageDir: projectDir,
          seed: path === GITIGNORE_PATH ? (gitignore ?? undefined) : undefined,
          path,
          filesDir,
          force: true,
        });
        fileHashes[path] = captured.hash;
        if (captured.entry) fileEntries.push(captured.entry);
      }

      const manifest = buildManifest({
        id: SNAPSHOT_BASELINE_ID,
        sessionId,
        phase,
        fileHashes,
        fileEntries,
        symlinks,
        trackedFileCount: trackedPaths.length,
        name,
        taskIndex,
        checkoutRevision: opts.checkoutRevision,
      });

      await writeManifest(projectDir, sessionId, manifest);
      result = {
        manifest,
        snapshotDir: baselineDir({ projectDir, sessionId }),
        isFirstSnapshot: true,
      };
    } else {
      const baselineManifest = await readManifest(projectDir, sessionId, SNAPSHOT_BASELINE_ID);
      const projectFiles = await withoutGeneratedToolState(sourceDir, trackedPaths, opts);
      const baselineHashes = new Map(Object.entries(baselineManifest.fileHashes));
      const baselineModes = new Map(
        baselineManifest.fileEntries.map((entry) => [entry.path, entry.mode]),
      );

      const id = generateSnapshotId();
      const filesDir = snapshotFilesDir({ projectDir, sessionId }, id);
      assertWritablePathConfined(relative(projectDir, filesDir), projectDir);
      await mkdir(filesDir, { recursive: true });
      assertWritablePathConfined(relative(projectDir, filesDir), projectDir);

      const fileHashes: Record<string, string> = {};
      const fileEntries: SnapshotFileEntry[] = [];

      for (const path of projectFiles) {
        const captured = await captureFile({
          projectDir: sourceDir,
          storageDir: projectDir,
          seed: path === GITIGNORE_PATH ? (gitignore ?? undefined) : undefined,
          path,
          filesDir,
          force: false,
          baselineHash: baselineHashes.get(path),
          baselineMode: baselineModes.get(path),
        });
        fileHashes[path] = captured.hash;
        if (captured.entry) fileEntries.push(captured.entry);
      }

      const manifest = buildManifest({
        id,
        sessionId,
        phase,
        fileHashes,
        fileEntries,
        symlinks,
        trackedFileCount: projectFiles.length,
        name,
        taskIndex,
      });

      await writeManifest(projectDir, sessionId, manifest);
      result = {
        manifest,
        snapshotDir: snapshotDir({ projectDir, sessionId }, id),
        isFirstSnapshot: false,
      };
    }
  } finally {
    await release();
  }

  if (bus && eventPhase !== undefined) {
    bus.publish({
      type: 'snapshot_created',
      ts: Date.now(),
      phase: eventPhase,
      snapshotId: result.manifest.id,
      fileCount: result.manifest.trackedFileCount,
      ...(name !== undefined && { name }),
      ...(taskIndex !== undefined && { taskIndex }),
    });
  }

  return result;
}
