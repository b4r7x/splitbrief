import type { QueuedMessage } from '../../../core/schemas/workflow/queue.js';
import type { UserMessageInput } from '../../../core/types/user-input.js';
import type { Attachment } from '../../../core/schemas/attachment.js';

export function imagesFromMessages(
  messages: readonly { images: readonly Attachment[] }[],
): Attachment[] {
  return [
    ...new Map(
      messages.flatMap((message) => message.images).map((image) => [image.id, image]),
    ).values(),
  ];
}

export function formatMessageInput(message: Pick<UserMessageInput, 'text' | 'images'>): string {
  if (message.images.length === 0) return message.text;
  const paths = message.images.map((image) => `[image:${image.id}] = ${image.path}`).join('\n');
  return `${message.text}\n\nAttached image paths:\n${paths}`;
}

export function formatMessage(m: QueuedMessage, messageText = m.text): string {
  const prefix = m.possibleDuplicate
    ? 'You may have seen this message already during your last call:\n'
    : '';
  const text = formatMessageInput({ text: messageText, images: m.images });
  if (m.origin === 'clarification' && m.question) {
    return `${prefix}[clarification answer during ${m.phase}]\nQ: ${m.question}\nA: ${text}\n[/clarification answer]`;
  }
  return `${prefix}[user also says during ${m.phase}]\n${text}\n[/user also says]`;
}

const DRAINED_MESSAGES_PREFIX = '---\n**User messages received while you were working** (';

function drainedMessagesHeader(count: number): string {
  return `${DRAINED_MESSAGES_PREFIX}${count}):\n\n`;
}

type MessageTextField = 'text' | 'displayText';

function drainedMessageEntry(
  message: QueuedMessage,
  index: number,
  field: MessageTextField,
): string {
  return `${index + 1}. ${formatMessage(message, message[field])}\n`;
}

export function formatDrainedMessages(
  messages: readonly QueuedMessage[],
  textField: MessageTextField = 'text',
): string {
  if (messages.length === 0) return '';
  const body = messages.map((message, index) => drainedMessageEntry(message, index, textField));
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
