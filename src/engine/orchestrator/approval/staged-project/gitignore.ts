import { SPLITBRIEF_DIR, TREES_DIR } from '../../../../core/paths.js';
import { sha256Hex } from '../../../../utils/sha256.js';
import type { ChangeEntry } from '../file-snapshots/entry/read.js';

export const GITIGNORE_FILE = '.gitignore';
const GITIGNORE_BOOKKEEPING_LINES = new Set([`${SPLITBRIEF_DIR}/`, `${TREES_DIR}/`]);

// Isolation appends these entries to the worktree's own .gitignore, so a bookkeeping
// line the project's copy does not already carry is SPLITBRIEF's and never the task's.
export function stripGitignoreBookkeeping(
  text: string | null,
  projectText: string | null = null,
): string {
  if (text === null) return '';
  const projectLines = new Set((projectText ?? '').split('\n').map((line) => line.trim()));
  return text
    .split('\n')
    .filter((line) => {
      const entry = line.trim();
      return !GITIGNORE_BOOKKEEPING_LINES.has(entry) || projectLines.has(entry);
    })
    .join('\n');
}

/** Strips isolation's setup lines from a workspace .gitignore entry against its run base, preserving mode. */
export function normalizeGitignoreEntry(
  entry: ChangeEntry,
  path: string,
  base: { kind: 'absent' } | { kind: 'symlink' } | { kind: 'file'; bytes: Buffer | null },
): ChangeEntry {
  if (path !== GITIGNORE_FILE || entry.kind !== 'file') return entry;
  const baseText = base.kind === 'file' ? (base.bytes?.toString('utf8') ?? null) : null;
  const bytes = Buffer.from(stripGitignoreBookkeeping(entry.bytes.toString('utf8'), baseText));
  if (bytes.length === 0 && base.kind === 'absent') return { kind: 'absent' };
  return { kind: 'file', bytes, sha256: sha256Hex(bytes), mode: entry.mode & 0o777 };
}
