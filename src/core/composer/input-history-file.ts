import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { withFileLock } from '../../lib/fs/lock.js';
import { parseJsonlLine } from '../../lib/fs/read.js';
import {
  fsError,
  rejectSymlinkTarget,
  SECURE_FILE_MODE,
  writeSecureFile,
} from '../../lib/fs/secure.js';
import { error } from '../../utils/error.js';
import { SPLITBRIEF_DIR } from '../paths.js';
import { type DraftDocument, DraftDocumentSchema } from '../schemas/draft-document.js';
import { createDraftDocument } from './document.js';

export const HISTORY_FILE = join(SPLITBRIEF_DIR, 'history');
export const HISTORY_BACKUP_PREFIX = 'history.backup-';

const historyFileError = {
  lockTimeout: (path: string) =>
    error('history-lock-timeout', `Timed out waiting to save history at ${path}`, { path }),
} as const;

const HistoryEnvelopeSchema = z.object({
  version: z.literal(1),
  entries: z.array(DraftDocumentSchema),
});

type HistoryFile =
  | { kind: 'missing' }
  | { kind: 'complete'; exact: boolean; bytes: Buffer; entries: DraftDocument[] }
  | { kind: 'legacy'; bytes: Buffer; entries: DraftDocument[] }
  | { kind: 'unreadable'; error: unknown };

function parseHistory(bytes: Buffer): Exclude<HistoryFile, { kind: 'missing' | 'unreadable' }> {
  const content = bytes.toString('utf8');
  const parsed = parseJsonlLine(content);
  const raw = parsed.kind === 'value' ? parsed.value : undefined;
  const envelope = HistoryEnvelopeSchema.safeParse(raw);
  if (envelope.success) {
    return {
      kind: 'complete',
      exact: isUtf8(bytes) && isDeepStrictEqual(raw, envelope.data),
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

export function readHistoryFile(
  path: string,
  { followSymlinks = false }: { followSymlinks?: boolean } = {},
): HistoryFile {
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry === undefined) return { kind: 'missing' };
    const linked = entry.isSymbolicLink();
    if (linked && !followSymlinks) throw fsError.unexpectedEntryType(path, 'direct history file');
    const flags = constants.O_RDONLY | constants.O_NONBLOCK | (linked ? 0 : constants.O_NOFOLLOW);
    const fd = openSync(path, flags);
    try {
      if (!fstatSync(fd).isFile()) throw fsError.unexpectedEntryType(path, 'regular history file');
      return parseHistory(readFileSync(fd));
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return { kind: 'unreadable', error };
  }
}

export function writeHistoryFile(path: string, entries: DraftDocument[]): void {
  withFileLock(
    path,
    () => historyFileError.lockTimeout(path),
    () => {
      rejectSymlinkTarget(path);
      const current = readHistoryFile(path);
      if (current.kind === 'unreadable') throw current.error;
      if (current.kind !== 'missing' && (current.kind === 'legacy' || !current.exact)) {
        const backup = join(dirname(path), HISTORY_BACKUP_PREFIX + randomUUID());
        writeFileSync(backup, current.bytes, { flag: 'wx', mode: SECURE_FILE_MODE });
      }
      writeSecureFile(path, JSON.stringify({ version: 1, entries }));
    },
  );
}
