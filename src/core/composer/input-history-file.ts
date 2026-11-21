import { isUtf8 } from 'node:buffer';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { fsError } from '../../lib/fs/secure.js';
import { error } from '../../utils/error.js';
import { SPLITBRIEF_DIR } from '../paths.js';
import { type DraftDocument, DraftDocumentSchema } from '../schemas/draft-document.js';

export const HISTORY_FILE = join(SPLITBRIEF_DIR, 'history');

const historyFileError = {
  invalidEvidence: () => error('history-invalid-evidence', 'Expected a direct UTF-8 history file'),
} as const;

export const HistoryEnvelopeSchema = z.object({
  version: z.literal(1),
  entries: z.array(DraftDocumentSchema),
});

export type HistoryFile =
  | { kind: 'missing' }
  | { kind: 'unreadable'; error: unknown }
  | { kind: 'content'; bytes: Buffer; linked: boolean };

type HistoryEvidence =
  | { kind: 'missing' }
  | { kind: 'complete'; raw: unknown; entries: DraftDocument[] }
  | { kind: 'unknown'; error: unknown };

export function readHistoryFile(path: string): HistoryFile {
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry === undefined) return { kind: 'missing' };
    const linked = entry.isSymbolicLink();
    const flags = constants.O_RDONLY | constants.O_NONBLOCK | (linked ? 0 : constants.O_NOFOLLOW);
    const fd = openSync(path, flags);
    try {
      if (!fstatSync(fd).isFile()) throw fsError.unexpectedEntryType(path, 'regular history file');
      return { kind: 'content', bytes: readFileSync(fd), linked };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return { kind: 'unreadable', error };
  }
}

export function readHistoryEvidence(file: HistoryFile): HistoryEvidence {
  if (file.kind === 'missing') return file;
  if (file.kind === 'unreadable') return { kind: 'unknown', error: file.error };
  if (file.linked || !isUtf8(file.bytes)) {
    return { kind: 'unknown', error: historyFileError.invalidEvidence() };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(file.bytes.toString('utf8'));
  } catch (error) {
    return { kind: 'unknown', error };
  }
  const envelope = HistoryEnvelopeSchema.safeParse(raw);
  if (!envelope.success) return { kind: 'unknown', error: envelope.error };
  return { kind: 'complete', raw, entries: envelope.data.entries };
}
