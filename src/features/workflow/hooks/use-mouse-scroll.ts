import type { MouseEvent } from '../../../lib/terminal/filtered-stdin/types.js';
import { controlsStore } from '../../../stores/ui/controls.js';
import { completionStore } from '../../../stores/ui/completion.js';
import { approvalPromptStore } from '../../../stores/prompts/approval.js';
import { reviewStore } from '../../../stores/workflow/review.js';
import { conversationScrollStore } from '../../../stores/workflow/conversation-scroll.js';
import { readWorkflowFrame } from '../layout/frame.js';
import { clamp } from '../../../utils/math.js';

const WHEEL_STEP = 1;

export function promptOwnsInput(): boolean {
  return modalPromptOwnsInput() || controlsStore.get().inputMode === 'question';
}

// Question prompts keep the transcript scrollable, so the wheel only yields to the modal approval
// selector; presses still route via promptOwnsInput.
export function modalPromptOwnsInput(): boolean {
  return approvalPromptStore.get().status === 'pending';
}

export function handleWorkflowMouseWheel(event: MouseEvent): void {
  if (event.type !== 'wheel-up' && event.type !== 'wheel-down') return;
  if (completionStore.get().open || modalPromptOwnsInput()) return;
  const viewport = readWorkflowFrame()?.viewport;
  if (viewport === undefined) return;

  const direction = event.type === 'wheel-up' ? -1 : 1;

  if (viewport.kind === 'review') {
    const review = reviewStore.get();
    if (viewport.ownerToken !== review.ownerToken) return;
    const maxOffset = Math.max(0, viewport.lineCount - viewport.visibleHeight);
    const visibleOffset = clamp(review.scrollOffset, 0, maxOffset);
    const nextOffset = clamp(visibleOffset + direction * WHEEL_STEP, 0, maxOffset);
    reviewStore.setScrollOffset(nextOffset);
    return;
  }

  if (controlsStore.get().inputMode === 'review' || viewport.viewportHeight === 0) return;
  if (direction < 0) {
    conversationScrollStore.scrollUp({
      ...viewport,
      step: WHEEL_STEP,
    });
    return;
  }

  conversationScrollStore.scrollDown({ ...viewport, step: WHEEL_STEP });
}
