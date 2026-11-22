import { imageLegend } from '../../attachments/references.js';
import type { QueuedMessage } from '../../schemas/workflow/queue.js';

export function removeSavedQueueLegend(message: QueuedMessage): QueuedMessage {
  const legend = imageLegend(message.images);
  if (legend === '' || !message.displayText.endsWith(legend)) return message;
  const displayText = message.displayText.slice(0, -legend.length);
  const text = message.text.startsWith(message.displayText)
    ? displayText + message.text.slice(message.displayText.length)
    : message.text;
  return { ...message, displayText, text };
}
