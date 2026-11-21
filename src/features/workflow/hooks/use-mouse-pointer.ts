import { routeRunRef, routerStore } from '../../../stores/navigation/router.js';
import { routeClosedAtRest } from '../at-rest.js';
import type { MouseAction, MouseEvent } from '../../../lib/terminal/filtered-stdin/types.js';
import { clickAt } from '../../../lib/terminal/mouse-zones.js';
import { overlayStore } from '../../../stores/ui/overlay.js';
import { hoverStore } from '../../../stores/ui/hover.js';
import { controlsStore } from '../../../stores/ui/controls.js';
import { completionStore } from '../../../stores/ui/completion.js';
import { conversationScrollStore } from '../../../stores/workflow/conversation-scroll.js';
import { reviewStore } from '../../../stores/workflow/review.js';
import { streamingOutputStore } from '../../../stores/workflow/streaming-output.js';
import { getSections } from '../../../stores/workflow/actions/sections.js';
import { PROMPT_ZONE_Z } from '../components/approval-prompt/confirm.js';
import type { RailStage } from '../../../core/phases/rail.js';
import { hitRailStage, hitTranscriptRow } from '../layout/hit-test.js';
import { showsReviewDocument } from '../layout/rect.js';
import {
  readConversationHoverSnapshot,
  readConversationScrollSnapshot,
  readRailSnapshot,
  type ConversationHoverSnapshot,
} from '../layout/snapshot.js';
import { readConversationRowActions } from '../conversation-rows/row-actions/read.js';
import { computeConversationRowScroll } from '../conversation-rows/scroll.js';
import { toggleFoldedRows } from '../conversation-rows/toggle-folded-rows.js';
import { readTranscriptTail } from '../conversation-rows/transcript-tail.js';
import { promptOwnsInput } from './use-mouse-scroll.js';

const HOVER_THROTTLE_MS = 16;
let lastHoverAt = 0;

export function _resetHoverThrottle(): void {
  lastHoverAt = 0;
}

type WorkflowHit =
  | { surface: 'rail'; stage: RailStage }
  | { surface: 'conversation'; index: number };

function resolveWorkflowHit(
  sgrX: number,
  sgrY: number,
  hoverSnapshot: ConversationHoverSnapshot,
): WorkflowHit | null {
  const stage = hitRailStage(readRailSnapshot().zones, sgrX, sgrY);
  if (stage !== null) return { surface: 'rail', stage };
  // The review owns the body; nothing under it is a transcript row.
  if (controlsStore.get().inputMode === 'review') return null;
  const visibleCount = hoverSnapshot.viewportHeight;
  const index = hitTranscriptRow({
    rect: hoverSnapshot.contentRect,
    sgrX,
    sgrY,
    visibleCount,
  });
  return index === null ? null : { surface: 'conversation', index };
}

function readRailStageScroll(stage: RailStage) {
  if (
    routerStore.get().screen !== 'workflow' ||
    overlayStore.get().active !== 'none' ||
    completionStore.get().open ||
    promptOwnsInput()
  ) {
    return undefined;
  }

  const snapshot = readConversationScrollSnapshot();
  const offset = snapshot.stageOffsets[stage];
  if (
    offset === undefined ||
    snapshot.transcriptViewportHeight === 0 ||
    showsReviewDocument(
      controlsStore.get().inputMode,
      reviewStore.get().filePath,
      snapshot.contentRect.height,
    )
  ) {
    return undefined;
  }
  return { snapshot, offset };
}

function readRailStagePress(stage: RailStage): MouseAction | undefined {
  if (readRailStageScroll(stage) === undefined) return undefined;
  const selection = routerStore.currentSelection();
  return () => {
    if (!routerStore.isCurrentSelection(selection)) return;
    const target = readRailStageScroll(stage);
    if (target === undefined) return;
    const { snapshot, offset } = target;
    conversationScrollStore.scrollToBottom(snapshot.renderableCount);
    if (offset > 0) conversationScrollStore.scrollUp({ ...snapshot, step: offset });
  };
}

function handleHover(sgrX: number, sgrY: number): void {
  const hoverSnapshot = readConversationHoverSnapshot();
  const hit = resolveWorkflowHit(sgrX, sgrY, hoverSnapshot);
  if (!hit || hit.surface === 'rail') {
    hoverStore.clear();
    return;
  }

  const now = Date.now();
  if (now - lastHoverAt < HOVER_THROTTLE_MS) return;
  lastHoverAt = now;

  hoverStore.set(hit.index);
}

/** The key of the transcript row that the frame on screen shows at `windowIndex`. */
function drawnConversationRowKey(windowIndex: number): string | undefined {
  const snapshot = readConversationScrollSnapshot();
  const scroll = conversationScrollStore.get();
  const route = routerStore.get();
  const computed = computeConversationRowScroll({
    runRef: routeRunRef(route),
    sections: getSections(),
    expandedDiffs: scroll.expandedDiffs,
    expandedActivityBatches: scroll.expandedActivityBatches,
    cols: snapshot.conversationWidth,
    viewportHeight: snapshot.transcriptViewportHeight,
    closed: routeClosedAtRest(route),
    streaming: streamingOutputStore.get(),
    rawScrollOffset: scroll.scrollOffset,
    renderableCountAtScroll: scroll.renderableCountAtScroll,
    heightAtScroll: scroll.heightAtScroll,
    tail: readTranscriptTail(),
  });
  return windowIndex >= 0 ? computed.rows[windowIndex]?.key : undefined;
}

function activateConversationRow(rowKey: string): void {
  const action = readConversationRowActions().get(rowKey);
  if (action === undefined) return;
  if (action.type === 'toggle-diff') conversationScrollStore.toggleDiff(action.key);
  else toggleFoldedRows(action.key);
}

export function clearWorkflowHover(): void {
  hoverStore.clear();
}

export function handleWorkflowMouseMove(event: MouseEvent): void {
  if (completionStore.get().open) {
    hoverStore.clear();
    return;
  }
  handleHover(event.x, event.y);
}

export function handleWorkflowPromptMousePress(event: MouseEvent): MouseAction | undefined {
  return clickAt(event.x, event.y, { minZ: PROMPT_ZONE_Z });
}

/** Reads a press against the frame on screen; the action acts on what that frame showed there. */
export function handleWorkflowMousePress(event: MouseEvent): MouseAction | undefined {
  if (completionStore.get().open) return undefined;
  const click = clickAt(event.x, event.y);
  if (click) return click;
  const hit = resolveWorkflowHit(event.x, event.y, readConversationHoverSnapshot());
  if (!hit) return undefined;
  if (hit.surface === 'rail') return readRailStagePress(hit.stage);
  const rowKey = drawnConversationRowKey(hit.index);
  return rowKey === undefined ? undefined : () => activateConversationRow(rowKey);
}
