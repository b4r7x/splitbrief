import { distinctImages, imageRef } from '../../../core/attachments/references.js';
import type { Attachment } from '../../../core/schemas/attachment.js';
import type { QueuedMessage } from '../../../core/schemas/workflow/queue.js';
import type { UserMessageInput } from '../../../core/types/user-input.js';
import { callImagePath } from '../../streaming/attachments.js';

export function imagesFromMessages(
  messages: readonly { images: readonly Attachment[] }[],
): Attachment[] {
  return distinctImages(messages.flatMap((message) => message.images));
}

const IMAGE_PATHS_HEADING = '\n\nAttached image paths:\n';

function imagePathLine(image: Attachment): string {
  return `${imageRef(image)} = ${image.path}`;
}

export function formatMessageInput(message: Pick<UserMessageInput, 'text' | 'images'>): string {
  if (message.images.length === 0) return message.text;
  return message.text + IMAGE_PATHS_HEADING + message.images.map(imagePathLine).join('\n');
}

export async function formatCallMessageInput(
  message: Pick<UserMessageInput, 'text' | 'images'>,
): Promise<string> {
  const images = await Promise.all(
    message.images.map(async (image) => ({ ...image, path: await callImagePath(image) })),
  );
  return formatMessageInput({ text: message.text, images });
}

export function plannerSteerInput(
  message: UserMessageInput,
  supportsImages: boolean,
): Pick<UserMessageInput, 'text' | 'images' | 'attachedInputs'> {
  const images = supportsImages ? imagesFromMessages([message]) : [];
  return {
    text: message.text,
    images,
    attachedInputs: supportsImages
      ? message.attachedInputs
      : message.attachedInputs.filter((input) => input.kind !== 'image'),
  };
}

type MessageFormat = 'text' | 'displayText' | 'references';

export function formatMessage(m: QueuedMessage, format: MessageFormat = 'text'): string {
  const prefix = m.possibleDuplicate
    ? 'You may have seen this message already during your last call:\n'
    : '';
  const text =
    format === 'references' ? m.text : formatMessageInput({ text: m[format], images: m.images });
  if (m.origin === 'clarification' && m.question) {
    return `${prefix}[clarification answer during ${m.phase}]\nQ: ${m.question}\nA: ${text}\n[/clarification answer]`;
  }
  return `${prefix}[user also says during ${m.phase}]\n${text}\n[/user also says]`;
}

const DRAINED_MESSAGES_PREFIX = '---\n**User messages received while you were working** (';

function drainedMessagesHeader(count: number): string {
  return `${DRAINED_MESSAGES_PREFIX}${count}):\n\n`;
}

function drainedMessageEntry(message: QueuedMessage, index: number, format: MessageFormat): string {
  return `${index + 1}. ${formatMessage(message, format)}\n`;
}

export function formatDrainedMessages(
  messages: readonly QueuedMessage[],
  format: MessageFormat = 'text',
): string {
  if (messages.length === 0) return '';
  const body = messages.map((message, index) => drainedMessageEntry(message, index, format));
  return `\n\n${drainedMessagesHeader(messages.length)}${body.join('')}---\n\n`;
}

function matchingBatches(
  messages: readonly QueuedMessage[],
  body: string,
  count: number,
): QueuedMessage[][] {
  const matches: QueuedMessage[][] = [];
  const selected: QueuedMessage[] = [];
  const deadEnds = new Set<string>();
  function search(start: number, offset: number): void {
    if (selected.length === count) {
      if (body.slice(offset) === '---') matches.push([...selected]);
      return;
    }
    const key = `${start}:${offset}:${selected.length}`;
    if (deadEnds.has(key)) return;
    const before = matches.length;
    const last = messages.length - (count - selected.length);
    for (const [index, message] of messages.entries()) {
      if (index < start) continue;
      if (index > last) break;
      const entry = drainedMessageEntry(message, selected.length, 'text');
      if (!body.startsWith(entry, offset)) continue;
      selected.push(message);
      search(index + 1, offset + entry.length);
      selected.pop();
      if (matches.length === 2) return;
    }
    if (matches.length === before) deadEnds.add(key);
  }
  search(0, 0);
  return matches;
}

/** Match the complete saved text because separate queue drains can share a timestamp. */
export function savedQueueBatchDisplayText(
  text: string,
  queue: readonly QueuedMessage[],
): string | undefined {
  if (!text.startsWith(DRAINED_MESSAGES_PREFIX)) return undefined;
  const end = text.indexOf(')', DRAINED_MESSAGES_PREFIX.length);
  const count = Number(text.slice(DRAINED_MESSAGES_PREFIX.length, end));
  const header = drainedMessagesHeader(count);
  if (!Number.isSafeInteger(count) || count < 1 || !text.startsWith(header)) return text;

  const groups = Map.groupBy(
    queue,
    (message) => message.deliveredTo?.implementer ?? message.drainedAt,
  );
  const body = text.slice(header.length);
  let match: QueuedMessage[] | undefined;
  for (const [deliveredAt, messages] of groups) {
    if (deliveredAt === undefined || messages.length < count) continue;
    const [batch, another] = matchingBatches(messages, body, count);
    if (batch === undefined) continue;
    if (match !== undefined || another !== undefined) return text;
    match = batch;
  }
  return match === undefined ? text : formatDrainedMessages(match, 'displayText').trim();
}

export function findDrainedMessages(
  formatted: string,
  messages: readonly QueuedMessage[],
): QueuedMessage[] | undefined {
  if (!formatted.startsWith(DRAINED_MESSAGES_PREFIX)) return undefined;
  const count = Number(
    formatted.slice(DRAINED_MESSAGES_PREFIX.length).match(/^[1-9]\d*(?=\):\n)/)?.[0],
  );
  if (!Number.isInteger(count) || count > messages.length) return undefined;
  const batches = new Map<string, QueuedMessage[]>();
  for (const message of messages) {
    if (message.drainedAt === undefined || message.deliveredMidCall) continue;
    const batch = batches.get(message.drainedAt);
    if (batch === undefined) batches.set(message.drainedAt, [message]);
    else batch.push(message);
  }
  for (const batch of batches.values()) {
    for (let index = 0; index + count <= batch.length; index += 1) {
      const selection = batch.slice(index, index + count);
      if (formatDrainedMessages(selection).trim() === formatted) return selection;
    }
  }
  return undefined;
}
