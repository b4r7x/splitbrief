import { realpathSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { withClipboardCallDirectory } from '../../../../core/attachments/clipboard-image.js';
import { distinctImages } from '../../../../core/attachments/references.js';
import { resolveAttachment } from '../../../../core/attachments/resolve.js';
import { SPLITBRIEF_DIR } from '../../../../core/paths.js';
import {
  EXT_TO_MIME,
  SUPPORTED_IMAGE_EXTS,
  type Attachment,
} from '../../../../core/schemas/attachment.js';
import { realpathOrResolve } from '../../../../core/trust/path-classification.js';
import { hasErrnoCode } from '../../../../utils/errno.js';
import { error } from '../../../../utils/error.js';
import { isWithinRoot } from '../../../../utils/path/within.js';
import { includes } from '../../../../utils/type-guards.js';
import { callImagePath, preparedImageBytes } from '../../../streaming/attachments.js';
import type { CliInvocation, CliProtocolEvent } from '../contract.js';

type AttachmentRead = (event: CliProtocolEvent) => CliProtocolEvent;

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

export function withCommandCodeImages<T>(
  invocation: CliInvocation,
  run: (invocation: CliInvocation, mapRead?: AttachmentRead) => Promise<T>,
): Promise<T> {
  if (invocation.images?.some((image) => preparedImageBytes(image) !== undefined)) {
    return withClipboardCallDirectory((directory) =>
      runWithReadableImages(invocation, run, directory),
    );
  }
  return runWithReadableImages(invocation, run);
}

async function runWithReadableImages<T>(
  invocation: CliInvocation,
  run: (invocation: CliInvocation, mapRead?: AttachmentRead) => Promise<T>,
  clipboardDirectory?: string,
): Promise<T> {
  const cwd = await realpath(invocation.cwd);
  const roots = readableRoots(invocation, cwd);
  const images: Attachment[] = [];
  const copies = new Map<string, string>();
  let directory: string | undefined;
  try {
    for (const attachment of distinctImages(invocation.images ?? [])) {
      if (clipboardDirectory !== undefined && preparedImageBytes(attachment) !== undefined) {
        const path = await callImagePath(attachment, clipboardDirectory);
        copies.set(path, attachment.path);
        images.push({ ...attachment, path });
        continue;
      }
      const resolved = resolveAttachment({ attachment, projectDir: cwd });
      if (!resolved.ok) continue;
      const image = resolved.attachment;
      if (roots.some((root) => isWithinRoot(root, image.path))) {
        images.push(image);
        continue;
      }
      const ext = extname(attachment.path).slice(1).toLowerCase();
      const suffix = includes(SUPPORTED_IMAGE_EXTS, ext)
        ? ext
        : SUPPORTED_IMAGE_EXTS.find((extension) => EXT_TO_MIME[extension] === image.mimeType);
      if (suffix === undefined) continue;
      if (directory === undefined) {
        const parent = join(cwd, SPLITBRIEF_DIR);
        await mkdir(parent, { recursive: true, mode: 0o700 });
        const localParent = await realpath(parent);
        if (localParent !== parent) {
          throw error(
            'prompt-transport-error',
            'The workspace attachment directory is a symbolic link',
          );
        }
        directory = await mkdtemp(join(localParent, 'call-images-'));
      }
      const copy = join(directory, `${images.length}.${suffix}`);
      try {
        await copyFile(image.path, copy);
      } catch (cause) {
        if (hasErrnoCode(cause, 'ENOENT', 'ENOTDIR')) continue;
        throw cause;
      }
      copies.set(copy, image.path);
      images.push({ ...image, path: copy });
    }
    const args =
      clipboardDirectory === undefined
        ? invocation.args
        : ['--add-dir', clipboardDirectory, ...invocation.args];
    const prepared = { ...invocation, args, images };
    if (copies.size === 0) return await run(prepared);
    return await run(prepared, (event) => {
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
  } finally {
    if (directory !== undefined) await rm(directory, { recursive: true, force: true });
  }
}
