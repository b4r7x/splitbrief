import { realpathSync } from 'node:fs';
import { copyFile, realpath } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { withClipboardCallDirectory } from '../../../../core/attachments/clipboard-image.js';
import { distinctImages } from '../../../../core/attachments/references.js';
import { resolveAttachment } from '../../../../core/attachments/resolve.js';
import {
  EXT_TO_MIME,
  SUPPORTED_IMAGE_EXTS,
  type Attachment,
} from '../../../../core/schemas/attachment.js';
import { realpathOrResolve } from '../../../../core/trust/path-classification.js';
import { hasErrnoCode } from '../../../../utils/errno.js';
import { isWithinRoot } from '../../../../utils/path/within.js';
import { includes } from '../../../../utils/type-guards.js';
import { callImagePath, preparedImageBytes } from '../../../streaming/attachments.js';
import type { CliInvocation, CliProtocolEvent } from '../contract.js';

type AttachmentRead = (event: CliProtocolEvent) => CliProtocolEvent;

type ReadableImage =
  | { kind: 'original'; image: Attachment }
  | { kind: 'prepared'; image: Attachment }
  | { kind: 'copy'; image: Attachment; suffix: string };

function readableRoots(invocation: CliInvocation, cwd: string): string[] {
  const roots = [cwd];
  for (const [index, arg] of invocation.args.entries()) {
    const directory =
      arg === '--add-dir'
        ? invocation.args[index + 1]
        : arg.startsWith('--add-dir=')
          ? arg.slice('--add-dir='.length)
          : undefined;
    if (directory) roots.push(realpathOrResolve(resolve(cwd, directory)));
  }
  return roots;
}

function readableImages(invocation: CliInvocation, cwd: string): ReadableImage[] {
  const roots = readableRoots(invocation, cwd);
  return distinctImages(invocation.images ?? []).flatMap((attachment): ReadableImage[] => {
    if (preparedImageBytes(attachment) !== undefined) {
      return [{ kind: 'prepared', image: attachment }];
    }
    const resolved = resolveAttachment({ attachment, projectDir: cwd });
    if (!resolved.ok) return [];
    const image = resolved.attachment;
    if (roots.some((root) => isWithinRoot(root, image.path))) {
      return [{ kind: 'original', image }];
    }
    const ext = extname(attachment.path).slice(1).toLowerCase();
    const suffix = includes(SUPPORTED_IMAGE_EXTS, ext)
      ? ext
      : SUPPORTED_IMAGE_EXTS.find((extension) => EXT_TO_MIME[extension] === image.mimeType);
    return suffix === undefined ? [] : [{ kind: 'copy', image, suffix }];
  });
}

export async function withCommandCodeImages<T>(
  invocation: CliInvocation,
  run: (invocation: CliInvocation, mapRead?: AttachmentRead) => Promise<T>,
): Promise<T> {
  const cwd = await realpath(invocation.cwd);
  const selected = readableImages(invocation, cwd);
  if (selected.every(({ kind }) => kind === 'original')) {
    return run({ ...invocation, images: selected.map(({ image }) => image) });
  }
  return withClipboardCallDirectory(async (directory) => {
    const images: Attachment[] = [];
    const copies = new Map<string, string>();
    for (const entry of selected) {
      const { kind, image } = entry;
      if (kind === 'original') {
        images.push(image);
        continue;
      }
      let path: string;
      if (kind === 'prepared') {
        path = await callImagePath(image, directory);
      } else {
        path = join(directory, `${images.length}.${entry.suffix}`);
        try {
          await copyFile(image.path, path);
        } catch (cause) {
          if (hasErrnoCode(cause, 'ENOENT', 'ENOTDIR')) continue;
          throw cause;
        }
      }
      copies.set(path, image.path);
      images.push({ ...image, path });
    }
    const args = copies.size === 0 ? invocation.args : ['--add-dir', directory, ...invocation.args];
    const prepared = { ...invocation, args, images };
    if (copies.size === 0) return run(prepared);
    return run(prepared, (event) => {
      if (event.type !== 'tool-use' || event.stage !== 'done' || event.name !== 'read_file') {
        return event;
      }
      const path = event.input.file_path;
      if (typeof path !== 'string') return event;
      let original: string | undefined;
      try {
        original = copies.get(realpathSync(resolve(cwd, path)));
      } catch (cause) {
        if (!hasErrnoCode(cause, 'ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM')) throw cause;
      }
      return original === undefined
        ? event
        : { ...event, input: { ...event.input, file_path: original } };
    });
  });
}
