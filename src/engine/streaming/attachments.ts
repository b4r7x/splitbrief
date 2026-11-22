import { constants } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { storeCallImage } from '../../core/attachments/clipboard-image.js';
import {
  inputFileFailure,
  resolveAttachmentPath,
  type InputFileFailureReason,
} from '../../core/attachments/resolve.js';
import { MAX_ATTACHMENT_BYTES, type Attachment } from '../../core/schemas/attachment.js';

const callImages = new WeakMap<Attachment, { bytes: Buffer; storedPath?: Promise<string> }>();

export function preparedImageBytes(image: Attachment): Buffer | undefined {
  return callImages.get(image)?.bytes;
}

export async function callImagePath(image: Attachment, directory?: string): Promise<string> {
  const prepared = callImages.get(image);
  if (prepared === undefined) return image.path;
  if (directory !== undefined) return storeCallImage(image, prepared.bytes, directory);
  prepared.storedPath ??= storeCallImage(image, prepared.bytes);
  return prepared.storedPath;
}

export async function readCallImage(
  image: Attachment,
  projectDir: string,
): Promise<{ ok: true; attachment: Attachment } | { ok: false; reason: InputFileFailureReason }> {
  const path = resolveAttachmentPath(image.path, projectDir);
  try {
    const bytes = await readFile(path, { flag: constants.O_RDONLY | constants.O_NONBLOCK });
    if (bytes.length === 0) return { ok: false, reason: 'not-a-file' };
    if (bytes.length > MAX_ATTACHMENT_BYTES) return { ok: false, reason: 'too-large' };
    const attachment = { ...image, path, sizeBytes: bytes.length };
    callImages.set(attachment, { bytes });
    return { ok: true, attachment };
  } catch (cause) {
    return inputFileFailure(cause);
  }
}

export interface ImageBase64 {
  mime: string;
  data: string;
}

export async function readImagesAsBase64(images: Attachment[]): Promise<ImageBase64[]> {
  return Promise.all(
    images.map(async (img) => ({
      mime: img.mimeType,
      data: (preparedImageBytes(img) ?? (await readFile(img.path))).toString('base64'),
    })),
  );
}
