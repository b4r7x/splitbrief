import {
  captureToolFileStart,
  isGeneratedToolFile,
  type ToolFileStart,
} from './runners/internal-state.js';
import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { constants, createWriteStream, existsSync } from 'node:fs';
import { open, readdir, rename, rm, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isInternalGitStatusPath } from '../core/paths.js';
import { fsError } from '../lib/fs/secure.js';
import { getGitForDir, parseNulSeparated, runGit } from '../lib/git/client.js';
import {
  checkIgnoredPaths,
  getCurrentChangedFiles,
  listIgnoredPaths,
  listTrackedAndUntrackedFiles,
} from '../lib/git/files.js';
import { isProcessOutputSink } from '../lib/process/stdio-sinks.js';
import { aggregateFileDiffs, computeDiff } from '../utils/diff.js';
import { hasErrnoCode } from '../utils/errno.js';
import { error } from '../utils/error.js';
import { toErrorMessage } from '../utils/format/errors.js';
import {
  assertRegularEntry,
  observeChangeEntry,
  readChangeEntry,
  sameChangeEntry,
  type ChangeFingerprint,
} from './orchestrator/approval/file-snapshots/entry/read.js';
import { readStoredEntry } from './orchestrator/approval/file-snapshots/restore.js';
import { hashFile, listWorkspaceEntries } from './snapshots/files.js';

function hasGitMetadata(projectDir: string): boolean {
  return existsSync(join(projectDir, '.git'));
}

type Preimage = { store: string } | { cause: unknown };
type FileObservation = Extract<ChangeFingerprint, { kind: 'file' }> & {
  binary: boolean;
  preimage?: Preimage;
};
type ObservedEntry =
  | Exclude<ChangeFingerprint, { kind: 'file' }>
  | FileObservation
  | { kind: 'unreadable'; error: string };

export type ChangeDetectorBaseline = {
  toolFileStart: ToolFileStart;
  kind: 'git-status' | 'file-hashes';
  entries: ReadonlyMap<string, ObservedEntry>;
  wasIgnored: (file: string) => boolean;
  unsupported: ReadonlySet<string>;
  ignoreProjectDir: string | undefined;
  files?: string[];
};

export type ChangeDetectionKind = ChangeDetectorBaseline['kind'];

export type ChangeDetectionResult =
  | { changed: true; output: '' }
  | { changed: false; output: string; reason: 'no-files-changed' };

export type ChangeDetector = (
  files: readonly string[],
) => ChangeDetectionResult | Promise<ChangeDetectionResult>;

const HASH_CONCURRENCY = 16;
const ABSENT_ENTRY = { kind: 'absent' } as const;

async function readEach<T>(
  files: readonly string[],
  read: (file: string) => Promise<T>,
): Promise<Map<string, T>> {
  const entries = new Map<string, T>();
  let next = 0;
  async function worker(): Promise<void> {
    while (next < files.length) {
      const index = next++;
      const file = files[index];
      if (file === undefined) return;
      entries.set(file, await read(file));
    }
  }
  const workers = Array.from({ length: Math.min(HASH_CONCURRENCY, files.length) }, worker);
  await Promise.all(workers);
  return entries;
}

export async function hashFiles(
  projectDir: string,
  files: string[],
): Promise<Record<string, string | null>> {
  return Object.fromEntries(await readEach(files, (file) => hashFile(join(projectDir, file))));
}

type PreimageStores = { store?: string | undefined; acquisitionStore?: string | undefined };

async function retainPreimage(
  source: FileHandle,
  sha256: string,
  store: string,
  acquisitionStore: string | undefined,
): Promise<Preimage> {
  if (acquisitionStore !== undefined && existsSync(join(acquisitionStore, sha256))) {
    return { store: acquisitionStore };
  }
  const temporary = join(store, randomUUID());
  try {
    await pipeline(
      source.createReadStream({ start: 0, autoClose: false }),
      createWriteStream(temporary, { flags: 'wx', mode: 0o600 }),
    );
    await rename(temporary, join(store, sha256));
    return { store };
  } catch (cause) {
    await rm(temporary, { force: true });
    return { cause };
  }
}

async function observeEntry(
  projectDir: string,
  file: string,
  kind: ChangeDetectionKind,
  toolFileStart: ToolFileStart,
  { store, acquisitionStore }: PreimageStores = {},
): Promise<ObservedEntry> {
  try {
    if (await isGeneratedToolFile(projectDir, file, toolFileStart)) return ABSENT_ENTRY;
    const entry = await observeChangeEntry(projectDir, file);
    if (entry.kind === 'directory' || entry.kind === 'blocked') return ABSENT_ENTRY;
    if (entry.kind !== 'file') return entry;
    const source = await open(
      entry.path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await source.stat();
      assertRegularEntry(entry.path, stat);
      const hash = createHash('sha256');
      let binary = false;
      for await (const chunk of source.createReadStream({ autoClose: false })) {
        hash.update(chunk);
        binary ||= chunk.includes(0);
      }
      const sha256 = hash.digest('hex');
      const mode = kind === 'git-status' ? (stat.mode & 0o100 ? 0o755 : 0o644) : stat.mode & 0o777;
      const preimage =
        store === undefined || binary
          ? undefined
          : await retainPreimage(source, sha256, store, acquisitionStore);
      return { kind: 'file', sha256, mode, binary, ...(preimage !== undefined && { preimage }) };
    } finally {
      await source.close();
    }
  } catch (cause) {
    return { kind: 'unreadable', error: toErrorMessage(cause) };
  }
}

function candidatePaths(projectDir: string, paths: Iterable<string>): string[] {
  return [...new Set(paths)]
    .filter(
      (file) => !isInternalGitStatusPath(file) && !isProcessOutputSink(join(projectDir, file)),
    )
    .sort();
}

export async function captureChangeDetectorBaseline(
  projectDir: string,
  opts: PreimageStores & {
    kind?: ChangeDetectionKind | undefined;
    ignoreProjectDir?: string | undefined;
  } = {},
): Promise<ChangeDetectorBaseline> {
  const toolFileStart = captureToolFileStart(projectDir);
  const { ignoreProjectDir } = opts;
  const kind = opts.kind ?? (hasGitMetadata(projectDir) ? 'git-status' : 'file-hashes');
  const visibility = new Map<string, 'ignored' | 'observed'>();
  const unsupported = new Set<string>();
  const useGit =
    kind === 'git-status' && (ignoreProjectDir === undefined || ignoreProjectDir === projectDir);
  const [dirty, tracked] = useGit
    ? await Promise.all([
        getCurrentChangedFiles(projectDir),
        listTrackedAndUntrackedFiles(projectDir),
      ])
    : [[], null];
  let paths: string[];
  if (tracked === null) {
    paths = await listWorkspaceEntries(projectDir, {
      ignoreProjectDir,
      onExcluded: (file, reason) => {
        if (reason === 'ignored') visibility.set(file, 'ignored');
        else unsupported.add(file);
      },
    });
  } else {
    const [excluded, summaries] = await Promise.all([
      runGit('ls-files --ignored', async () =>
        parseNulSeparated(
          await getGitForDir(projectDir).raw([
            'ls-files',
            '--others',
            '--ignored',
            '--exclude-standard',
            '-z',
          ]),
        ),
      ),
      listIgnoredPaths(projectDir),
    ]);
    paths = [...tracked, ...dirty];
    const directories = new Set<string>();
    for (const file of excluded) {
      if (file.endsWith('/')) {
        directories.add(file.slice(0, -1));
        continue;
      }
      visibility.set(file, 'ignored');
      for (let dir = dirname(file); dir !== '.' && !directories.has(dir); dir = dirname(dir)) {
        directories.add(dir);
      }
    }
    for (const file of summaries) {
      if (file.endsWith('/')) directories.add(file.slice(0, -1));
    }
    // The parent of an ignored file is ignored only when a rule matches the directory itself.
    for (const dir of await checkIgnoredPaths(projectDir, [...directories])) {
      visibility.set(`${dir}/`, 'ignored');
    }

    const pending = [''];
    while (pending.length > 0) {
      const dir = pending.pop();
      if (dir === undefined) break;
      const children = await readdir(join(projectDir, dir), {
        withFileTypes: true,
        encoding: 'utf8',
      }).catch((cause: unknown) => {
        if (dir !== '' && hasErrnoCode(cause, 'ENOENT', 'ENOTDIR')) return undefined;
        if (dir !== '' && hasErrnoCode(cause, 'EACCES', 'EPERM')) {
          visibility.set(`${dir}/`, 'ignored');
          return undefined;
        }
        throw cause;
      });
      if (children === undefined) continue;

      const dependency = /(?:^|\/)node_modules(?:\/|$)/u.test(dir);
      if (dependency) visibility.set(`${dir}/`, 'observed');
      for (const child of children) {
        const file = dir === '' ? child.name : `${dir}/${child.name}`;
        if (child.name === '.git' || isInternalGitStatusPath(file)) continue;
        if (child.isDirectory()) pending.push(file);
        else if (child.isFile() || child.isSymbolicLink()) {
          if (dependency) paths.push(file);
        } else unsupported.add(file);
      }
    }
  }
  const files = tracked === null ? undefined : candidatePaths(projectDir, dirty);
  const entries = await readEach(candidatePaths(projectDir, paths), (file) =>
    observeEntry(projectDir, file, kind, toolFileStart, opts),
  );
  return {
    kind,
    toolFileStart,
    entries,
    wasIgnored(file) {
      if (visibility.get(file) === 'ignored') return true;
      for (let parent = dirname(file); parent !== '.'; parent = dirname(parent)) {
        const state = visibility.get(`${parent}/`);
        if (state !== undefined) return state === 'ignored';
      }
      return false;
    },
    unsupported,
    ignoreProjectDir,
    ...(files !== undefined && { files }),
  };
}

type EntryChange = { start: ObservedEntry; end: ObservedEntry };
type CallChanges = {
  projectDir: string;
  kind: ChangeDetectionKind;
  files: string[];
  entries: ReadonlyMap<string, EntryChange>;
  errors: string[];
};

export async function readCallChanges(
  projectDir: string,
  before: ChangeDetectorBaseline,
): Promise<CallChanges> {
  const files =
    before.files !== undefined
      ? [...before.files, ...(await getCurrentChangedFiles(projectDir))]
      : [
          ...before.entries.keys(),
          ...(await listWorkspaceEntries(projectDir, {
            ignoreProjectDir: before.ignoreProjectDir,
          })),
        ];
  const paths = candidatePaths(projectDir, files);
  const observed = await readEach(paths, async (file) => {
    let start = before.entries.get(file);
    if (start === undefined) {
      if (before.unsupported.has(file)) {
        start = {
          kind: 'unreadable',
          error: fsError.invalidId('snapshot entry', file, 'must be a regular file').message,
        };
      } else {
        if (before.wasIgnored(file)) return undefined;
        start = ABSENT_ENTRY;
      }
    }
    const end = await observeEntry(projectDir, file, before.kind, before.toolFileStart);
    if (start.kind !== 'unreadable' && end.kind !== 'unreadable' && sameChangeEntry(start, end)) {
      return undefined;
    }
    return { start, end };
  });

  const entries = new Map<string, EntryChange>();
  const errors: string[] = [];
  for (const file of paths) {
    const change = observed.get(file);
    if (change === undefined) continue;
    const { start, end } = change;
    if (start.kind === 'unreadable')
      errors.push(`Could not read ${file} before BUILD. ${start.error}`);
    if (end.kind === 'unreadable') errors.push(`Could not read ${file} after BUILD. ${end.error}`);
    if (start.kind !== 'unreadable' || end.kind !== 'unreadable') entries.set(file, change);
  }
  return { projectDir, kind: before.kind, files: [...entries.keys()], entries, errors };
}

export function orderChangedFiles(
  files: readonly string[],
  suggestedFiles: readonly string[],
): string[] {
  const remaining = new Set(files);
  const ordered = suggestedFiles.filter((file) => remaining.delete(file));
  return [...ordered, ...[...remaining].sort()];
}

function textBytes(bytes: Buffer): string | undefined {
  return bytes.includes(0) || !isUtf8(bytes) ? undefined : bytes.toString('utf8');
}

function canPatch(entry: ObservedEntry): entry is FileObservation | typeof ABSENT_ENTRY {
  return entry.kind === 'absent' || (entry.kind === 'file' && !entry.binary);
}

export async function summarizeChanges(
  changes: CallChanges,
  suggestedFiles: readonly string[] = [],
): Promise<{
  files: string[];
  diff?: string;
  linesAdded?: number;
  linesRemoved?: number;
  errors?: string[];
}> {
  const files = orderChangedFiles(changes.files, suggestedFiles);
  const diffs = [];
  const errors: string[] = [];
  for (const path of files) {
    const entry = changes.entries.get(path);
    if (entry === undefined) continue;
    const { start, end } = entry;
    if (!canPatch(start) || !canPatch(end) || sameContent(start, end)) continue;
    let beforeText = '';
    if (start.kind === 'file') {
      try {
        const preimage = start.preimage;
        if (preimage !== undefined && 'cause' in preimage) throw preimage.cause;
        const blob = await readStoredEntry(preimage?.store, path, start);
        const text = textBytes(blob.bytes);
        if (text === undefined) continue;
        beforeText = text;
      } catch (cause) {
        errors.push(`Could not read ${path} before BUILD. ${toErrorMessage(cause)}`);
        continue;
      }
    }
    let afterText = '';
    if (end.kind === 'file') {
      try {
        const current = await readChangeEntry(changes.projectDir, path);
        if (current.kind !== 'file' || current.sha256 !== end.sha256) {
          throw error('build-diff-file-changed', 'The file changed during comparison.', { path });
        }
        const text = textBytes(current.bytes);
        if (text === undefined) continue;
        afterText = text;
      } catch (cause) {
        errors.push(`Could not read ${path} after BUILD. ${toErrorMessage(cause)}`);
        continue;
      }
    }
    if (beforeText !== afterText) diffs.push({ path, ...computeDiff(beforeText, afterText) });
  }
  const evidence = errors.length === 0 ? {} : { errors };
  if (diffs.length > 0)
    return { files, ...aggregateFileDiffs(diffs, files.length > 1), ...evidence };
  if (changes.kind === 'git-status' && changes.errors.length === 0 && errors.length === 0) {
    return { files, linesAdded: 0, linesRemoved: 0 };
  }
  return { files, ...evidence };
}

function sameContent(
  a: FileObservation | typeof ABSENT_ENTRY,
  b: FileObservation | typeof ABSENT_ENTRY,
): boolean {
  if (a.kind === 'absent' || b.kind === 'absent') return a.kind === b.kind;
  return a.sha256 === b.sha256;
}

export function createChangeDetector(label: string): ChangeDetector {
  return (files) =>
    files.length === 0
      ? {
          changed: false,
          output: `${label} exited without changing any files`,
          reason: 'no-files-changed',
        }
      : { changed: true, output: '' };
}
