import { pathConfinementError, assertPathConfined } from '../../../lib/fs/confinement.js';
import { fsError } from '../../../lib/fs/secure.js';
import { hasErrnoCode, isENOENT } from '../../../utils/errno.js';
import { linkStaysInProject } from '../approval/file-snapshots/entry/link.js';
import {
  type ChangeBlocker,
  type ChangeEntry,
  readChangeEntry,
  readChangeEntryForDiff,
  readSettledChangeEntry,
} from '../approval/file-snapshots/entry/read.js';

type ApplyEntryRead =
  | { kind: 'workspace-deletion' }
  | { kind: 'settled-checkout'; blocker: ChangeBlocker | undefined };

export function unsafeEntryError(cause: unknown): boolean {
  return (
    fsError.isInvalidId(cause) ||
    fsError.isSymlinkWrite(cause) ||
    pathConfinementError.isSymlinkRead(cause) ||
    pathConfinementError.isSymlinkParent(cause) ||
    pathConfinementError.isEscapesRoot(cause) ||
    hasErrnoCode(cause, 'ENOTDIR')
  );
}

/** The entry at `path`: a file, nothing, or a project symlink; null for any other entry. */
export async function readApplyEntry(
  dir: string,
  path: string,
  read?: ApplyEntryRead,
): Promise<ChangeEntry | null> {
  assertPathConfined(path, dir);
  try {
    let entry: ChangeEntry;
    switch (read?.kind) {
      case 'workspace-deletion':
        entry = await readChangeEntryForDiff(dir, path);
        break;
      case 'settled-checkout':
        entry = await readSettledChangeEntry(dir, path, read.blocker);
        break;
      default:
        entry = await readChangeEntry(dir, path);
    }
    if (entry.kind === 'symlink' && !(await linkStaysInProject(dir, path, entry.target))) {
      return null;
    }
    return entry;
  } catch (cause) {
    if (isENOENT(cause)) return read?.kind === 'settled-checkout' ? null : { kind: 'absent' };
    if (unsafeEntryError(cause)) return null;
    throw cause;
  }
}
