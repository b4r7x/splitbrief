import { useInput, type Key } from 'ink';
import { questionPromptStore } from '../../../stores/prompts/question.js';
import { overlayStore } from '../../../stores/ui/overlay.js';
import { sessionSelectStore } from '../../../stores/navigation/session-select.js';
import { completionStore } from '../../../stores/ui/completion.js';
import { controlsStore } from '../../../stores/ui/controls.js';
import { reviewStore } from '../../../stores/workflow/review.js';
import { conversationScrollStore } from '../../../stores/workflow/conversation-scroll.js';
import { useStores } from '../../../stores/use-many.js';
import { assertNever } from '../../../utils/type-guards.js';
import { clamp } from '../../../utils/math.js';
import { resolveScrollKey, WORKFLOW_LINE_KEYS } from '../../../core/keybindings/scroll.js';
import { readConversationRowActions } from '../conversation-rows/row-actions/read.js';
import { toggleFoldedRows } from '../conversation-rows/toggle-folded-rows.js';
import {
  handleWorkflowCtrlChords,
  handleReviewScroll,
  handleConversationScroll,
  type WorkflowKeyAction,
} from '../keyboard.js';
import { readWorkflowFrame, type ReviewFrame, type ConversationFrame } from '../layout/frame.js';
import type { InputMode, OverlayType } from '../../../core/navigation/types.js';
import type { FeedbackDetails } from '../components/feedback-row.js';

function applyAction(action: WorkflowKeyAction, viewport: ReviewFrame | ConversationFrame) {
  switch (action.type) {
    case 'none':
      return;
    case 'toggle-diff':
      conversationScrollStore.toggleDiff(action.key);
      return;
    case 'toggle-activity-batch':
      toggleFoldedRows(action.key);
      return;
    case 'review-scroll':
      reviewStore.setScrollOffset(action.offset);
      return;
    case 'conversation-scroll-up':
      conversationScrollStore.scrollUp({
        renderableCount: action.renderableCount,
        totalHeight: action.totalHeight,
        step: action.step,
        maxOffset: action.maxOffset,
      });
      return;
    case 'conversation-scroll-down':
      if (viewport.kind === 'conversation') {
        conversationScrollStore.scrollDown({ ...viewport, step: action.step });
      }
      return;
    case 'conversation-scroll-bottom':
      conversationScrollStore.scrollToBottom(action.renderableCount);
      return;
    default:
      return assertNever(action);
  }
}

interface ReviewScrollContext {
  inputMode: InputMode;
  overlay: OverlayType;
  composerFocus: boolean;
}

function getReviewScrollAction(
  input: string,
  key: Key,
  context: ReviewScrollContext,
  frame: ReviewFrame,
): WorkflowKeyAction {
  const review = reviewStore.get();
  if (review.ownerToken !== frame.ownerToken) return { type: 'none' };
  const { lineCount, visibleHeight } = frame;
  const maxOffset = Math.max(0, lineCount - visibleHeight);
  return handleReviewScroll({
    input,
    key,
    inputMode: context.inputMode,
    overlay: context.overlay,
    composerFocus: context.composerFocus,
    focus: context.inputMode === 'review' ? 'review' : 'workflow',
    reviewScrollOffset: clamp(review.scrollOffset, 0, maxOffset),
    reviewLineCount: lineCount,
    visibleHeight,
  });
}

interface ConversationScrollContext {
  inputMode: InputMode;
  composerFocus: boolean;
}

function getConversationScrollAction(
  input: string,
  key: Key,
  context: ConversationScrollContext,
  frame: ConversationFrame,
): WorkflowKeyAction {
  if (
    frame.viewportHeight === 0 ||
    resolveScrollKey({ input, key, lineKeys: WORKFLOW_LINE_KEYS }) === null
  ) {
    return { type: 'none' };
  }

  const { maxOffset, renderableCount, totalHeight, viewportHeight } = frame;
  return handleConversationScroll({
    input,
    key,
    renderableCount,
    maxOffset,
    viewportHeight,
    totalHeight,
    inputMode: context.inputMode,
    composerFocus: context.composerFocus,
  });
}

export function useWorkflowKeys({
  isActive,
  feedbackDetails,
}: {
  isActive: boolean;
  feedbackDetails?: FeedbackDetails | null | undefined;
}) {
  const [overlay, completion] = useStores(overlayStore, completionStore);
  const { active: overlayActive } = overlay;
  const isOpen = overlayActive !== 'none';
  const preparationDetails = sessionSelectStore.use(
    ({ preparation }) => preparation.kind === 'failed' || preparation.kind === 'blocked',
  );

  const canReadNotice = !completion.open && (!isOpen || overlayActive === 'stop-sheet');
  const takesKeys = isActive && !isOpen && !completion.open;
  useInput(
    (input, key) => {
      if (
        feedbackDetails &&
        input === 'd' &&
        key.ctrl === (feedbackDetails.key === 'ctrl') &&
        key.meta === (feedbackDetails.key === 'alt')
      ) {
        overlayStore.open('feedback-details', feedbackDetails.message);
      }
    },
    { isActive: canReadNotice && feedbackDetails != null },
  );
  useInput(
    (input, key) => {
      if ((preparationDetails || feedbackDetails) && key.ctrl && input === 'd') return;
      const question = questionPromptStore.get();
      if (question.questions?.length && question.focus !== 'composer') return;
      const viewport = readWorkflowFrame()?.viewport;
      if (viewport === undefined) return;
      const inputMode = controlsStore.get().inputMode;
      const composerFocus = inputMode === 'normal' || inputMode === 'question';

      if (inputMode === 'normal' && viewport.kind === 'conversation') {
        const chord = handleWorkflowCtrlChords({
          input,
          key,
          inputMode,
          overlay: overlayActive,
          composerFocus,
          getRowActions: readConversationRowActions,
        });
        if (chord.type !== 'none') {
          applyAction(chord, viewport);
          return;
        }
      }

      if (viewport.kind === 'review') {
        applyAction(
          getReviewScrollAction(
            input,
            key,
            { inputMode, overlay: overlayActive, composerFocus },
            viewport,
          ),
          viewport,
        );
      } else if (inputMode === 'normal' || inputMode === 'question') {
        applyAction(
          getConversationScrollAction(input, key, { inputMode, composerFocus }, viewport),
          viewport,
        );
      }
    },
    { isActive: takesKeys },
  );
  return takesKeys;
}
