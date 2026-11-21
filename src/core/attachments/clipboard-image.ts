import { constants, type BigIntStats } from 'node:fs';
import { lstat, mkdir, open, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  readClipboardImageData,
  type ClipboardImageReadFailureReason,
} from '../../lib/clipboard/image.js';
import { SECURE_DIR_MODE, SECURE_FILE_MODE } from '../../lib/fs/secure.js';
import { assertWritablePathConfined } from '../../lib/fs/confinement.js';
import { hasErrnoCode } from '../../utils/errno.js';
import { sha256Hex } from '../../utils/sha256.js';
import { clipboardHome } from './clipboard-home.js';
import { CLIPBOARD_DIR } from './clipboard-references.js';
import { recordClipboardImage } from './clipboard-retention.js';
import { MAX_ATTACHMENT_BYTES } from '../schemas/attachment.js';

export type ClipboardImageResult =
  | { ok: true; path: string }
  | { ok: false; reason: ClipboardImageReadFailureReason };

async function saveImage(bytes: Buffer, signal: AbortSignal): Promise<string> {
  const root = clipboardHome();
  const digest = sha256Hex(bytes);
  const name = `${digest}.png`;
  const relativePath = join(CLIPBOARD_DIR, name);
  const path = join(root, relativePath);
  assertWritablePathConfined(relativePath, root);
  await mkdir(dirname(path), { recursive: true, mode: SECURE_DIR_MODE });
  assertWritablePathConfined(relativePath, root);
  signal.throwIfAborted();
  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      SECURE_FILE_MODE,
    );
  } catch (error) {
    if (hasErrnoCode(error, 'EEXIST') && (await readFile(path)).equals(bytes)) {
      return path;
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
  recordClipboardImage(root, name, written);
  return path;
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
    const path = await saveImage(result.bytes, signal);
    return signal.aborted ? { ok: false, reason: 'cancelled' } : { ok: true, path };
  } catch {
    return { ok: false, reason: signal.aborted ? 'cancelled' : 'unavailable' };
  }
}
