import { basename } from 'node:path';
import { attachmentFailureText } from '../../core/attachments/failure.js';
import { distinctImages } from '../../core/attachments/references.js';
import type { Attachment } from '../../core/schemas/attachment.js';
import { readCallImage } from '../streaming/attachments.js';

type ImageReports = {
  missing: Set<string>;
  warn: (path: string, reason: string) => void;
  drop?: (images: readonly Attachment[]) => void;
};

export async function resolveCallImages(
  {
    carried,
    readsImages,
    projectDir,
  }: {
    carried: readonly { images?: readonly Attachment[] | undefined }[];
    readsImages: boolean;
    projectDir: string;
  },
  reported?: ImageReports,
): Promise<{ images: Attachment[]; readable: Attachment[]; notice: string | undefined }> {
  const candidates = distinctImages(carried.flatMap((message) => message.images ?? []));
  const reads = await Promise.all(
    candidates.map(async (image) => ({
      path: image.path,
      result: await readCallImage(image, projectDir),
    })),
  );
  const missing = new Set<string>();
  const readable: Attachment[] = [];
  for (const { path, result } of reads) {
    if (result.ok) {
      readable.push(result.attachment);
      continue;
    }
    missing.add(path);
    if (reported !== undefined && !reported.missing.has(path)) {
      reported.missing.add(path);
      reported.warn(path, attachmentFailureText(result.reason));
    }
  }
  if (!readsImages) reported?.drop?.(readable);
  return {
    images: readsImages ? readable : [],
    readable,
    notice:
      missing.size === 0
        ? undefined
        : `Could not attach ${Array.from(missing, (path) => basename(path)).join(', ')}.`,
  };
}
