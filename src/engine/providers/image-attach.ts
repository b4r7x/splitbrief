import { distinctImages, imageLegend } from '../../core/attachments/references.js';
import type { Attachment } from '../../core/schemas/attachment.js';
import { readImagesAsBase64 } from '../streaming/attachments.js';
import type { ChatMessage, OpenAIImagePart } from './openai-stream/request.js';

export async function prepareOpenAiMessages(
  messages: ChatMessage[],
  attachments: readonly Attachment[] = [],
): Promise<ChatMessage[]> {
  if (attachments.length === 0) return messages;
  const images = distinctImages(attachments);
  const imageParts = (await readImagesAsBase64(images)).map(
    ({ mime, data }): OpenAIImagePart => ({
      type: 'image_url',
      image_url: { url: `data:${mime};base64,${data}` },
    }),
  );
  const userIndex = messages.findLastIndex(({ role }) => role === 'user');
  const user = messages[userIndex];
  if (user === undefined) return [...messages, { role: 'user', content: imageParts }];

  const legend = imageLegend(images);
  const content =
    typeof user.content === 'string'
      ? [{ type: 'text' as const, text: user.content + legend }]
      : [...user.content, { type: 'text' as const, text: legend.trimStart() }];
  return messages.with(userIndex, { role: 'user', content: [...content, ...imageParts] });
}
