import {
  routeClosedAtRest,
  routeRunRef,
  routerStore,
} from '../../../../stores/navigation/router.js';
import { approvalPromptStore } from '../../../../stores/prompts/approval.js';
import { controlsStore } from '../../../../stores/ui/controls.js';
import { useStores } from '../../../../stores/use-many.js';
import { useSections } from '../../../../stores/workflow/actions/sections.js';
import { conversationScrollStore } from '../../../../stores/workflow/conversation-scroll.js';
import { lifecycleStore } from '../../../../stores/workflow/lifecycle/state.js';
import { runViewStore } from '../../../../stores/workflow/run-view.js';
import { streamingOutputStore } from '../../../../stores/workflow/streaming-output.js';
import { queuedBriefs } from '../../conversation-rows/queued-briefs.js';
import { buildConversationRowActions } from '../../conversation-rows/row-actions/build.js';
import type { ConversationRowBlock } from '../../conversation-rows/types.js';
import { conversationViewportWindow } from '../../conversation-rows/viewport.js';
import { deriveWorkflowDisplay } from '../../display/workflow-status.js';
import type { ConversationFrame } from '../../layout/frame.js';

export function useConversationViewport({
  height,
  sidebarShowsTasks,
  conversationWidth,
  tail = [],
  showReview = false,
}: {
  height: number;
  sidebarShowsTasks: boolean;
  conversationWidth: number;
  tail?: readonly ConversationRowBlock[] | undefined;
  showReview?: boolean;
}) {
  const [
    {
      scrollOffset: rawScrollOffset,
      expandedDiffs,
      expandedActivityBatches,
      renderableCountAtScroll,
      heightAtScroll,
    },
    streaming,
    lifecycle,
    controls,
    approval,
    runView,
  ] = useStores(
    conversationScrollStore,
    streamingOutputStore,
    lifecycleStore,
    controlsStore,
    approvalPromptStore,
    runViewStore,
  );
  const runRef = routerStore.use(routeRunRef);
  const closedAtRest = routerStore.use(routeClosedAtRest);
  const sections = useSections();
  if (showReview) return null;

  const { animate: isRunning } = deriveWorkflowDisplay({
    status: lifecycle.status,
    cancelled: lifecycle.cancelled,
    pendingQuestion: controls.inputMode !== 'normal',
    pendingRecovery: runView.halt !== null,
    pendingApproval: approval.status === 'pending',
  });
  const pendingTasks = queuedBriefs({
    tasks: runView.briefs,
    phase: runView.phase,
    sidebarShowsTasks,
    closed: closedAtRest,
  });
  const viewportInput = {
    runRef,
    closed: closedAtRest,
    height,
    pendingTasks,
    isRunning,
    sections,
    expandedDiffs,
    expandedActivityBatches,
    cols: conversationWidth,
    rawScrollOffset,
    renderableCountAtScroll,
    heightAtScroll,
    streaming: { active: streaming.active, taskId: streaming.taskId, lines: streaming.lines },
    tail,
  };
  const view = conversationViewportWindow(viewportInput);
  let actions: ReturnType<typeof buildConversationRowActions> | undefined;
  const viewport: ConversationFrame = {
    kind: 'conversation',
    rows: view.rows,
    queuedRows: view.queued.rows,
    viewportHeight: view.viewportHeight,
    scrollOffset: view.scrollOffset,
    maxOffset: view.maxOffset,
    stageOffsets: view.stageOffsets,
    totalHeight: view.totalDynamicHeight,
    renderableCount: view.renderableCount,
    latestDiffKey: view.latestDiffKey,
    tail,
    rowActions: () =>
      (actions ??= buildConversationRowActions({
        ...viewportInput,
        viewportHeight: view.viewportHeight,
      })),
  };
  return { view, viewport };
}
