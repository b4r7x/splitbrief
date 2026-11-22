import { conversationScrollStore } from '../../../stores/workflow/conversation-scroll.js';
import { computeScrollMaxOffset } from '../layout/scroll-window.js';
import { readWorkflowConversationFrame } from '../layout/frame.js';

/**
 * Flips one fold of the transcript. A fold in the run's own events keeps the view where it is. A
 * block at the tail opens with its header on the first row of the view when its rows do not fit
 * the view, and it closes onto the last row.
 */
export function toggleFoldedRows(key: string): void {
  const frame = readWorkflowConversationFrame();
  if (frame === null) return;
  const { tail } = frame;
  const index = tail.findIndex((block) => block.key === key);
  const block = tail[index];
  if (block?.toggledRowCount !== undefined) {
    conversationScrollStore.scrollToBottom(frame.renderableCount);
    const rowsBelow = tail.slice(index + 1).reduce((sum, next) => sum + next.rowCount, 0);
    const step = block.toggledRowCount + rowsBelow - frame.viewportHeight;
    if (!conversationScrollStore.get().expandedActivityBatches.has(key) && step > 0) {
      const totalHeight = frame.totalHeight - block.rowCount + block.toggledRowCount;
      conversationScrollStore.scrollUp({
        renderableCount: frame.renderableCount,
        totalHeight,
        step,
        maxOffset: computeScrollMaxOffset({ totalHeight, viewportHeight: frame.viewportHeight }),
      });
    }
  }
  conversationScrollStore.toggleActivityBatch(key);
}
