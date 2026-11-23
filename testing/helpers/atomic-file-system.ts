import {
  atomicFileSystem,
  type AtomicWriteOperations,
  type AtomicWriteSyncOperations,
} from '../../src/lib/fs/atomic-write/operations.js';
import { confinedAtomicWriteFile } from '../../src/lib/fs/atomic-write/write.js';
import { confinedAtomicWriteFileSync } from '../../src/lib/fs/atomic-write/write-sync.js';

const write = confinedAtomicWriteFile;
const writeSync = confinedAtomicWriteFileSync;

export type AtomicWriteOverrides = Partial<AtomicWriteOperations>;
export type AtomicWriteSyncOverrides = Partial<AtomicWriteSyncOperations>;

export function writeWithFs(
  ...[path, bytes, options, operations]: [...Parameters<typeof write>, AtomicWriteOverrides]
): ReturnType<typeof write> {
  const create = atomicFileSystem.asyncOperations;
  atomicFileSystem.asyncOperations = () => ({ ...create(), ...operations });
  try {
    return write(path, bytes, options);
  } finally {
    atomicFileSystem.asyncOperations = create;
  }
}

export function writeSyncWithFs(
  ...[path, bytes, options, operations]: [...Parameters<typeof writeSync>, AtomicWriteSyncOverrides]
): ReturnType<typeof writeSync> {
  const create = atomicFileSystem.syncOperations;
  atomicFileSystem.syncOperations = () => ({ ...create(), ...operations });
  try {
    return writeSync(path, bytes, options);
  } finally {
    atomicFileSystem.syncOperations = create;
  }
}
