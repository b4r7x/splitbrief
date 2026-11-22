import { chmod, lstat, realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { assertPathConfined, pathConfinementError } from '../../lib/fs/confinement.js';
import { hasErrnoCode } from '../../utils/errno.js';

type PrepareDirectory = (path: string) => Promise<void>;

/** Give the owner access to the staged directories a capture or restore uses. */
export async function withStagedDirectoryAccess<T>(
  dir: string,
  ownerMode: number,
  run: (prepareDirectory: PrepareDirectory) => Promise<T>,
): Promise<T> {
  const original = new Map<string, { mode: number; dev: number; ino: number }>();
  const prepared = new Set<string>();
  const root = await realpath(dir);
  const readStat = (path: string) =>
    lstat(path).catch((cause: unknown) => {
      if (hasErrnoCode(cause, 'ENOENT', 'ENOTDIR')) return null;
      throw cause;
    });
  const prepare: PrepareDirectory = async (relative) => {
    if (prepared.has(relative)) return;
    assertPathConfined(relative, root);
    if (relative !== '' && relative !== '.') await prepare(dirname(relative));
    const path = resolve(root, relative);
    const stat = await readStat(path);
    if (stat?.isDirectory() && (stat.mode & ownerMode) !== ownerMode) {
      if ((await realpath(path)) !== path) throw pathConfinementError.symlinkParent(path);
      const mode = stat.mode & 0o7777;
      await chmod(path, mode | ownerMode);
      original.set(path, { mode, dev: stat.dev, ino: stat.ino });
    }
    prepared.add(relative);
  };
  try {
    return await run(prepare);
  } finally {
    for (const [path, { mode, dev, ino }] of [...original].reverse()) {
      const stat = await readStat(path);
      if (stat?.isDirectory() && stat.dev === dev && stat.ino === ino) await chmod(path, mode);
    }
  }
}
