import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { withFileLock } from '../../lib/fs/lock.js';
import { parseJsonlLine } from '../../lib/fs/read.js';
import { fsError, SECURE_FILE_MODE, writeSecureFile } from '../../lib/fs/secure.js';
import { error, matches } from '../../utils/error.js';
import { toErrorMessage } from '../../utils/format/errors.js';
import { SPLITBRIEF_DIR } from '../paths.js';
import { type DraftDocument, DraftDocumentSchema } from '../schemas/draft-document.js';
import { createDraftDocument } from './document.js';

export const HISTORY_FILE = join(SPLITBRIEF_DIR, 'history');
export const HISTORY_BACKUP_PREFIX = 'history.backup-';

const historyFileError = {
  lockTimeout: (path: string) =>
    error('history-lock-timeout', `Timed out waiting to save history at ${path}`, { path }),
  linkTarget: (cause: unknown) =>
    error('history-link-target', toErrorMessage(cause), undefined, cause),
  targetChanged: (path: string) =>
    error('history-target-changed', `History changed while saving at ${path}`, { path }),
} as const;

export const isHistoryLinkError = matches('history-link-target');
const isHistoryTargetChanged = matches('history-target-changed');

const HistoryEnvelopeSchema = z.object({
  version: z.literal(1),
  entries: z.array(DraftDocumentSchema),
});

type HistoryContents =
  | { kind: 'complete'; exact: boolean; bytes: Buffer; entries: DraftDocument[] }
  | { kind: 'legacy'; bytes: Buffer; entries: DraftDocument[] };

type ReadableHistory =
  | { kind: 'missing' }
  | (HistoryContents & { targetPath: string; stat: BigIntStats });

type HistoryFile = ReadableHistory | { kind: 'unreadable'; error: unknown };

function parseHistory(bytes: Buffer): HistoryContents {
  const content = bytes.toString('utf8');
  const parsed = parseJsonlLine(content);
  const candidate = parsed.kind === 'corrupt' ? parseJsonlLine(`${content}}`) : parsed;
  const raw = candidate.kind === 'value' ? candidate.value : undefined;
  const envelope = HistoryEnvelopeSchema.safeParse(raw);
  if (envelope.success && (parsed.kind === 'value' || envelope.data.entries.length > 0)) {
    return {
      kind: 'complete',
      exact: parsed.kind === 'value' && isUtf8(bytes) && isDeepStrictEqual(raw, envelope.data),
      bytes,
      entries: envelope.data.entries,
    };
  }

  const entries = content
    .split(/\r?\n/u)
    .filter((line) => line.trim() !== '')
    .map(createDraftDocument);
  return { kind: 'legacy', bytes, entries };
}

type HistoryTarget = { path: string; kind: 'missing' | 'direct' | 'linked' };

function resolveHistoryTarget(path: string): HistoryTarget {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry === undefined) return { path, kind: 'missing' };
  if (!entry.isSymbolicLink()) return { path, kind: 'direct' };
  try {
    return { path: realpathSync(path), kind: 'linked' };
  } catch (cause) {
    throw historyFileError.linkTarget(cause);
  }
}

function readHistoryTarget({ path, kind }: HistoryTarget): ReadableHistory {
  if (kind === 'missing') return { kind };
  try {
    const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
    const fd = openSync(path, flags);
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile()) throw fsError.unexpectedEntryType(path, 'regular history file');
      const uid = kind === 'linked' ? process.getuid?.() : undefined;
      if (uid !== undefined && stat.uid !== BigInt(uid)) {
        throw fsError.unexpectedEntryType(path, 'regular history file owned by the current user');
      }
      return { ...parseHistory(readFileSync(fd)), targetPath: path, stat };
    } finally {
      closeSync(fd);
    }
  } catch (cause) {
    if (kind === 'linked') throw historyFileError.linkTarget(cause);
    throw cause;
  }
}

export function readHistoryFile(path: string): HistoryFile {
  try {
    return readHistoryTarget(resolveHistoryTarget(path));
  } catch (error) {
    return { kind: 'unreadable', error };
  }
}

function assertHistoryTargetUnchanged(
  path: string,
  target: HistoryTarget,
  current: ReadableHistory,
): void {
  const observed = resolveHistoryTarget(path);
  if (observed.kind === target.kind && observed.path === target.path) {
    if (current.kind === 'missing') return;
    const stat = lstatSync(observed.path, { bigint: true, throwIfNoEntry: false });
    if (
      stat?.isFile() &&
      stat.dev === current.stat.dev &&
      stat.ino === current.stat.ino &&
      stat.size === current.stat.size &&
      stat.mtimeNs === current.stat.mtimeNs &&
      (target.kind !== 'linked' || stat.uid === current.stat.uid)
    ) {
      return;
    }
  }
  throw historyFileError.targetChanged(path);
}

export function writeHistoryFile(
  path: string,
  updateEntries: (current: readonly DraftDocument[]) => DraftDocument[],
): void {
  withFileLock(
    path,
    () => historyFileError.lockTimeout(path),
    () => {
      for (let attempt = 0; ; attempt += 1) {
        const target = resolveHistoryTarget(path);
        const current = readHistoryTarget(target);
        const entries = updateEntries(current.kind === 'missing' ? [] : current.entries);
        if (current.kind !== 'missing' && (current.kind === 'legacy' || !current.exact)) {
          const backup = join(dirname(path), HISTORY_BACKUP_PREFIX + randomUUID());
          writeFileSync(backup, current.bytes, { flag: 'wx', mode: SECURE_FILE_MODE });
        }
        try {
          writeSecureFile(target.path, JSON.stringify({ version: 1, entries }), () => {
            assertHistoryTargetUnchanged(path, target, current);
          });
          return;
        } catch (error) {
          if (
            attempt !== 0 ||
            !(
              isHistoryTargetChanged(error) ||
              isHistoryLinkError(error) ||
              fsError.isSymlinkWrite(error)
            )
          ) {
            throw error;
          }
        }
      }
    },
  );
}
