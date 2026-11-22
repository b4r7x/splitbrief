import { randomBytes } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import {
  readClipboardImageData,
  type ClipboardImageReadFailureReason,
} from '../../lib/clipboard/image.js';
import { SECURE_DIR_MODE, SECURE_FILE_MODE } from '../../lib/fs/secure.js';
import { assertWritablePathConfined } from '../../lib/fs/confinement.js';
import { hasErrnoCode } from '../../utils/errno.js';
import { error } from '../../utils/error.js';
import { sha256Hex } from '../../utils/sha256.js';
import {
  EXT_TO_MIME,
  MAX_ATTACHMENT_BYTES,
  SUPPORTED_IMAGE_EXTS,
  type Attachment,
} from '../schemas/attachment.js';
import { realpathOrResolve } from '../trust/path-classification.js';
import { clipboardHome } from './clipboard-home.js';
import {
  CLIPBOARD_CALL_DIRECTORY_PREFIX,
  CLIPBOARD_DIR,
  CLIPBOARD_IMAGE_NAME,
} from './clipboard-references.js';
import { recordClipboardEntry } from './clipboard-retention.js';

export type ClipboardImageResult =
  | { ok: true; path: string }
  | { ok: false; reason: ClipboardImageReadFailureReason };

async function saveImage(
  root: string,
  relativePath: string,
  bytes: Buffer,
  signal?: AbortSignal,
): Promise<{ path: string; written?: BigIntStats }> {
  const path = join(root, relativePath);
  assertWritablePathConfined(relativePath, root);
  await mkdir(dirname(path), { recursive: true, mode: SECURE_DIR_MODE });
  assertWritablePathConfined(relativePath, root);
  signal?.throwIfAborted();
  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      SECURE_FILE_MODE,
    );
  } catch (error) {
    if (hasErrnoCode(error, 'EEXIST') && (await readFile(path)).equals(bytes)) {
      return { path };
    }
    throw error;
  }
  let written: BigIntStats;
  try {
    await file.writeFile(bytes, { signal });
    written = await file.stat({ bigint: true });
  } catch (error) {
    const created = await file.stat({ bigint: true });
    const current = await lstat(path, { bigint: true }).catch((statError: unknown) => {
      if (hasErrnoCode(statError, 'ENOENT')) return undefined;
      throw statError;
    });
    if (current?.dev === created.dev && current.ino === created.ino) {
      assertWritablePathConfined(relativePath, root);
      await rm(path, { force: true });
    }
    throw error;
  } finally {
    await file.close();
  }
  return { path, written };
}

export async function withClipboardCallDirectory<T>(
  run: (directory: string) => Promise<T>,
): Promise<T> {
  const root = await realpath(clipboardHome());
  const prefix = join(CLIPBOARD_DIR, CLIPBOARD_CALL_DIRECTORY_PREFIX);
  assertWritablePathConfined(prefix, root);
  await mkdir(join(root, CLIPBOARD_DIR), { recursive: true, mode: SECURE_DIR_MODE });
  assertWritablePathConfined(prefix, root);
  const directory = await mkdtemp(join(root, prefix));
  try {
    recordClipboardEntry(root, basename(directory), await lstat(directory, { bigint: true }));
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function storeCallImage(
  image: Attachment,
  bytes: Buffer,
  directory?: string,
): Promise<string> {
  const sourceExt = extname(image.path).slice(1).toLowerCase();
  const ext =
    SUPPORTED_IMAGE_EXTS.find(
      (extension) => extension === sourceExt && EXT_TO_MIME[extension] === image.mimeType,
    ) ?? SUPPORTED_IMAGE_EXTS.find((extension) => EXT_TO_MIME[extension] === image.mimeType);
  if (ext === undefined) {
    throw error('unsupported-image-type', `Unsupported image type: ${image.mimeType}`, {
      mimeType: image.mimeType,
    });
  }
  const home = await realpath(clipboardHome());
  const source = realpathOrResolve(image.path);
  const original = basename(source);
  // A saved tool event can still identify the original after this copy is removed.
  const reference =
    dirname(source) === join(home, CLIPBOARD_DIR) && CLIPBOARD_IMAGE_NAME.test(original)
      ? `--${original}`
      : '';
  const name = `call-image-${randomBytes(16).toString('hex')}${reference}.${ext}`;
  const root = directory ?? home;
  const { path, written } = await saveImage(
    root,
    directory === undefined ? join(CLIPBOARD_DIR, name) : name,
    bytes,
  );
  if (directory === undefined && written !== undefined) recordClipboardEntry(root, name, written);
  return realpath(path);
}

/** Images remain beside input history so their references also work after a new process starts. */
export async function readClipboardImage({
  signal,
  matchingText,
}: {
  signal: AbortSignal;
  /** A terminal text paste may represent an image only while its clipboard text still matches. */
  matchingText?: string | undefined;
}): Promise<ClipboardImageResult> {
  const result = await readClipboardImageData({
    signal,
    matchingText,
    maxBytes: MAX_ATTACHMENT_BYTES,
  });
  if (!result.ok) return result;
  try {
    const root = clipboardHome();
    const name = `${sha256Hex(result.bytes)}.png`;
    const { path, written } = await saveImage(
      root,
      join(CLIPBOARD_DIR, name),
      result.bytes,
      signal,
    );
    if (written !== undefined) recordClipboardEntry(root, name, written);
    return signal.aborted ? { ok: false, reason: 'cancelled' } : { ok: true, path };
  } catch {
    return { ok: false, reason: signal.aborted ? 'cancelled' : 'unavailable' };
  }
}
