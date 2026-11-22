import { distinctImages, imageLegend } from '../../../core/attachments/references.js';
import { CLI_TOOL_CATALOG, isCliToolId } from '../../../core/runners/cli-tool/catalog.js';
import type { Attachment } from '../../../core/schemas/attachment.js';
import { error } from '../../../utils/error.js';
import { callImagePath } from '../../streaming/attachments.js';
import { inputTooLargeRefusal } from '../input-limit.js';
import type { CliInvocation, CliProcessAdapter, CliPromptEncoder } from './contract.js';
import { CLI_PROMPT_SENTINEL } from './sentinels.js';

export type PreparedPrompt = Readonly<{
  args: string[];
  stdin: string;
}>;

export const encodeImagePaths: CliPromptEncoder = async ({ invocation, prompt }) => {
  const images = distinctImages(invocation.images ?? []);
  if (images.length === 0) return prompt;
  const paths = await Promise.all(images.map((image) => callImagePath(image)));
  return `${prompt + imageLegend(images)}\n\nOpen these attached images with your file read tool. The image numbers match the order in the path list.\nAttached image paths\n${JSON.stringify(paths)}`;
};

export function flagImageLegend(tool: string, images: readonly Attachment[]): string {
  return isCliToolId(tool) && CLI_TOOL_CATALOG[tool].imageInput === 'flag'
    ? imageLegend(distinctImages(images))
    : '';
}

export async function preparePrompt(
  adapter: CliProcessAdapter,
  invocation: CliInvocation,
  invocationArgs: readonly string[],
  raw: string,
): Promise<PreparedPrompt> {
  const text = raw + flagImageLegend(adapter.descriptor.id, invocation.images ?? []);
  const prompt =
    adapter.encodePrompt === undefined
      ? text
      : await adapter.encodePrompt({ invocation, prompt: text });
  rejectPlaceholder(invocationArgs);
  const limit = adapter.promptLimit;
  if (limit !== undefined && prompt.length > limit.max) {
    throw inputTooLargeRefusal(prompt.length, limit);
  }
  return { args: [...invocationArgs], stdin: prompt };
}

function rejectPlaceholder(args: readonly string[]): void {
  if (args.some((arg) => arg.includes(CLI_PROMPT_SENTINEL))) {
    throw error(
      'prompt-transport-error',
      'stdin prompt transport cannot include a prompt placeholder in argv',
    );
  }
}
