import { closedByline, fitByline } from '../../src/features/workflow/closed/byline.js';
import { openRunByline as buildOpenRunByline } from '../../src/features/workflow/closed/open-byline.js';
import type { ConversationRowSegment } from '../../src/features/workflow/conversation-rows/types.js';

export function joinedByline(parts: readonly ConversationRowSegment[]): string {
  return parts.map((part) => part.text).join('');
}

export function bylineText(view: Parameters<typeof closedByline>[0], width: number): string {
  return joinedByline(fitByline(closedByline(view), width));
}

// A local noon, so a reset at 17:00 the same day reads as a bare clock.
export const NOW = new Date(2026, 9, 10, 12, 0, 0, 0).getTime();

export function openRunByline({
  width,
  ...input
}: Parameters<typeof buildOpenRunByline>[0] & { width: number }): string {
  return joinedByline(fitByline(buildOpenRunByline(input), width));
}
