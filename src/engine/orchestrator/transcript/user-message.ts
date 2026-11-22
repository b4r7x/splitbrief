import { randomUUID } from 'node:crypto';
import type { Phase } from '../../../core/schemas/enums.js';
import type { AnsweredQuestion, ClarificationQuestion } from '../../../core/schemas/question.js';
import { boundSessionLogString } from '../../../core/payload-bounds.js';
import type { SessionLogMessageEntry } from '../../../core/schemas/session-log.js';
import type { QueuedMessage } from '../../../core/schemas/workflow/queue.js';
import { createSessionLogAppender } from '../../../core/sessions/log/writer.js';
import type { SessionRef } from '../../../core/types/session-ref.js';
import type { UserMessageInput } from '../../../core/types/user-input.js';
import { nowIso } from '../../../utils/format/time.js';
import type { EventBus } from '../../events/types.js';
import { publishUserMessage } from '../publish/notice.js';
import { recordResumeUserMessage } from '../state-ops/corrections.js';

export const OPENING_REQUEST_ID = 'opening-request';

export function recordUserMessage(
  scope: SessionRef & { bus: EventBus; phase: Phase },
  message: UserMessageInput,
  details: {
    qa?: AnsweredQuestion[];
    /** The round a reply in the user's own words answers. */
    questions?: readonly ClarificationQuestion[];
    queuedMessage?: Pick<QueuedMessage, 'id' | 'queuedAt'>;
    answerIndex?: number;
    messageId?: string;
  } = {},
): string {
  const messageId = details.messageId ?? details.queuedMessage?.id ?? randomUUID();
  const qa = details.qa?.map(({ question, answer }) => ({ question, answer }));
  const entry: SessionLogMessageEntry = {
    kind: 'message',
    ts: nowIso(),
    role: 'user',
    phase: scope.phase,
    text: message.displayText,
    messageId,
    ...(message.images.length > 0 && { images: message.images }),
    ...(qa !== undefined && { qa }),
    ...(details.queuedMessage !== undefined && {
      queueMessageId: details.queuedMessage.id,
      queuedAt: details.queuedMessage.queuedAt,
    }),
  };
  if (details.queuedMessage === undefined) {
    // The log keeps the bounded display text; a resumed planner gets the whole text from here.
    recordResumeUserMessage(scope, {
      ts: entry.ts,
      phase: scope.phase,
      displayText: boundSessionLogString(message.displayText),
      text: message.text,
      ...(details.answerIndex !== undefined && { answerIndex: details.answerIndex }),
    });
  }
  createSessionLogAppender(scope)(entry);
  publishUserMessage(scope, message.displayText, {
    attachedInputs: message.attachedInputs,
    ...(qa !== undefined && { qa }),
    ...(details.questions !== undefined && { questions: details.questions }),
  });
  return messageId;
}
