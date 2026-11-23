import { useLayoutEffect } from 'react';
import { onTestFinished } from 'vitest';
import { routeRunRef, routerStore } from '../../src/stores/navigation/router.js';
import { controlsStore } from '../../src/stores/ui/controls.js';
import { terminalSizeStore } from '../../src/stores/ui/terminal-size.js';
import { inputHeightStore } from '../../src/stores/ui/input-height.js';
import { conversationScrollStore } from '../../src/stores/workflow/conversation-scroll.js';
import { lifecycleStore } from '../../src/stores/workflow/lifecycle/state.js';
import { runViewStore } from '../../src/stores/workflow/run-view.js';
import { streamingOutputStore } from '../../src/stores/workflow/streaming-output.js';
import { eventsStore } from '../../src/stores/workflow/events/state.js';
import { reviewStore } from '../../src/stores/workflow/review.js';
import { questionPromptStore } from '../../src/stores/prompts/question.js';
import { readWorkflowSections } from '#testing/helpers/workflow-sections.js';
import {
  clearWorkflowFrame,
  publishWorkflowFrame,
  readWorkflowFrame,
  type WorkflowFrameDraft,
  type ConversationFrame,
} from '../../src/features/workflow/layout/frame.js';
import { useStores } from '../../src/stores/use-many.js';
import { routeClosedAtRest } from '../../src/features/workflow/at-rest.js';
import { conversationViewportWindow } from '../../src/features/workflow/conversation-rows/viewport.js';
import { buildConversationRowActions } from '../../src/features/workflow/conversation-rows/row-actions/build.js';
import type { ConversationRowBlock } from '../../src/features/workflow/conversation-rows/types.js';
import type { RailStageZone } from '../../src/features/workflow/layout/hit-test.js';
import { workflowScreenLayout } from '../../src/features/workflow/layout/screen.js';
import {
  getReviewContentLayout,
  REVIEW_FRAME_ROWS,
  showsReviewDocument,
  WORKFLOW_SIDEBAR_GAP,
} from '../../src/features/workflow/layout/rect.js';
import {
  getContentTopRow,
  WORKFLOW_GUTTER_X,
} from '../../src/features/workflow/layout/chrome-rows.js';
import { getQuestionPromptRows } from '../../src/features/workflow/prompt-rows/question.js';

const owner = Symbol();

export function workflowInputFrame(
  tail: readonly ConversationRowBlock[] = [],
  railZones: readonly RailStageZone[] = readWorkflowFrame()?.railZones ?? [],
) {
  const route = routerStore.get();
  const { cols, rows } = terminalSizeStore.get();
  const { inputMode, sidebarVisible } = controlsStore.get();
  const { phase, halt } = runViewStore.get();
  const { cancelled, status } = lifecycleStore.get();
  const review = reviewStore.get();
  const question = questionPromptStore.get();
  const inputRows = inputHeightStore.get().rows;
  const atRest = route.screen === 'workflow' && route.execution.kind === 'at-rest';
  const requestedPromptRows =
    inputMode === 'review' && phase === 'reviewing-plan'
      ? 4
      : inputMode === 'question' && question.hint !== null
        ? getQuestionPromptRows(question.hint, cols, question.questions, question.index)
        : 0;
  const layout = workflowScreenLayout({
    cols,
    rows,
    inputRows,
    feedbackRows: 1,
    sidebarVisible,
    requestedPromptRows,
    phase,
    cancelled,
    halted: halt !== null,
    atRest,
    parked: false,
  });
  const top = getContentTopRow() + layout.progressRows;
  const left =
    1 +
    (layout.sidebarWidth > 0 ? WORKFLOW_GUTTER_X + layout.sidebarWidth + WORKFLOW_SIDEBAR_GAP : 0);
  const contentRect = {
    top,
    left,
    height: layout.contentHeight,
    width: layout.contentWidth,
    right: left + Math.max(0, layout.contentWidth - 1),
    bottom: top + Math.max(0, layout.contentHeight - 1),
  };
  const scroll = conversationScrollStore.get();
  const inputs = {
    runRef: routeRunRef(route),
    closed: routeClosedAtRest(route),
    height: layout.contentHeight,
    pendingTasks: [],
    isRunning: status === 'running',
    sections: readWorkflowSections(),
    expandedDiffs: scroll.expandedDiffs,
    expandedActivityBatches: scroll.expandedActivityBatches,
    cols: layout.contentWidth,
    rawScrollOffset: scroll.scrollOffset,
    renderableCountAtScroll: scroll.renderableCountAtScroll,
    heightAtScroll: scroll.heightAtScroll,
    streaming: streamingOutputStore.get(),
    tail,
  };
  const view = conversationViewportWindow(inputs);
  const conversation: ConversationFrame = {
    kind: 'conversation',
    ...view,
    queuedRows: 0,
    totalHeight: view.totalDynamicHeight,
    tail,
    rowActions: () =>
      buildConversationRowActions({ ...inputs, viewportHeight: view.viewportHeight }),
  };
  const reviewHeight = getReviewContentLayout(
    Math.max(0, layout.contentHeight - REVIEW_FRAME_ROWS),
    review.renderedLineCount,
  ).contentHeight;
  const draft: WorkflowFrameDraft = {
    owner,
    selection: routerStore.currentSelection(),
    visible: true,
    contentRect,
    railZones,
    viewport: showsReviewDocument(inputMode, review.filePath, layout.contentHeight)
      ? {
          kind: 'review',
          ownerToken: review.ownerToken,
          visibleHeight: reviewHeight,
          lineCount: review.renderedLineCount,
        }
      : conversation,
  };
  return { draft, conversation, reviewHeight };
}

export function commitWorkflowInputFrame(
  tail?: readonly ConversationRowBlock[],
  railZones: readonly RailStageZone[] = [],
) {
  const { draft } = workflowInputFrame(tail, railZones);
  publishWorkflowFrame(draft);
  onTestFinished(() => clearWorkflowFrame(owner));
  return draft;
}

export function useWorkflowInputFrame() {
  useStores(
    controlsStore,
    terminalSizeStore,
    inputHeightStore,
    conversationScrollStore,
    lifecycleStore,
    runViewStore,
    streamingOutputStore,
    eventsStore,
    reviewStore,
    questionPromptStore,
  );
  const { draft } = workflowInputFrame([], []);
  useLayoutEffect(() => {
    publishWorkflowFrame(draft);
  });
  useLayoutEffect(() => () => clearWorkflowFrame(owner), []);
  return draft;
}
