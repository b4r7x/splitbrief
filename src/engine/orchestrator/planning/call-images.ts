import { basename } from 'node:path';
import { attachmentFailureText } from '../../../core/attachments/failure.js';
import { distinctImages } from '../../../core/attachments/references.js';
import { resolveAttachment } from '../../../core/attachments/resolve.js';
import type { Attachment } from '../../../core/schemas/attachment.js';

export type PlanMessage = Readonly<{
  id?: string | undefined;
  images?: readonly Attachment[] | undefined;
}>;

type ImageReports = {
  missing: Set<string>;
  warn: (path: string, reason: string) => void;
  drop?: (images: readonly Attachment[]) => void;
};

export function planCallImages(
  {
    carried,
    readsImages,
    projectDir,
  }: { carried: readonly PlanMessage[]; readsImages: boolean; projectDir: string },
  reported: ImageReports,
): { images: Attachment[]; notice: string | undefined } {
  const missing = new Set<string>();
  const readable = distinctImages(carried.flatMap((message) => message.images ?? [])).filter(
    (image) => {
      const result = resolveAttachment({ attachment: image, projectDir });
      if (result.ok) return true;
      missing.add(image.path);
      if (!reported.missing.has(image.path)) {
        reported.missing.add(image.path);
        reported.warn(image.path, attachmentFailureText(result.reason));
      }
      return false;
    },
  );
  if (!readsImages) reported.drop?.(readable);
  return {
    images: readsImages ? readable : [],
    notice:
      missing.size === 0
        ? undefined
        : `Could not attach ${Array.from(missing, (path) => basename(path)).join(', ')}.`,
  };
}
