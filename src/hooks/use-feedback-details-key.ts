import { useInput } from 'ink';
import { overlayStore } from '../stores/ui/overlay.js';

/** A cut notice and the key that opens it whole: alt+d while a preparation problem holds ctrl+d. */
export interface FeedbackDetails {
  key: 'ctrl' | 'alt';
  message: string;
}

export function useFeedbackDetailsKey(
  details: FeedbackDetails | null | undefined,
  isActive: boolean,
): void {
  useInput(
    (input, key) => {
      if (
        details &&
        input === 'd' &&
        key.ctrl === (details.key === 'ctrl') &&
        key.meta === (details.key === 'alt')
      ) {
        overlayStore.open('feedback-details', details.message);
      }
    },
    { isActive: isActive && details != null },
  );
}
