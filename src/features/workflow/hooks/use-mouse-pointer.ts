import type { MouseAction, MouseEvent } from '../../../lib/terminal/filtered-stdin/types.js';
import { clickAt } from '../../../lib/terminal/mouse-zones.js';
import { overlayStore } from '../../../stores/ui/overlay.js';
import { hoverStore } from '../../../stores/ui/hover.js';
import { controlsStore } from '../../../stores/ui/controls.js';
import { completionStore } from '../../../stores/ui/completion.js';
import { conversationScrollStore } from '../../../stores/workflow/conversation-scroll.js';
import { readWorkflowFrame, type WorkflowFrame } from '../layout/frame.js';
import { PROMPT_ZONE_Z } from '../components/approval-prompt/confirm.js';
import { hitRailStage, hitTranscriptRow } from '../layout/hit-test.js';
import { toggleFoldedRows } from '../conversation-rows/toggle-folded-rows.js';
import { promptOwnsInput } from './use-mouse-scroll.js';

const HOVER_THROTTLE_MS = 16;
let lastHoverAt = 0;

/** @internal */
export function _resetHoverThrottle(): void {
  lastHoverAt = 0;
}

function pointerBlocked(): boolean {
  return completionStore.get().open || overlayStore.get().active !== 'none' || promptOwnsInput();
}

function readPointerFrame(): WorkflowFrame | null {
  return pointerBlocked() ? null : readWorkflowFrame();
}

function hitConversationRow(frame: WorkflowFrame, { x, y }: MouseEvent) {
  if (frame.viewport.kind !== 'conversation' || controlsStore.get().inputMode === 'review') {
    return null;
  }
  return hitTranscriptRow({
    rect: frame.contentRect,
    sgrX: x,
    sgrY: y,
    visibleCount: frame.viewport.rows.length,
  });
}

export function clearWorkflowHover(): void {
  hoverStore.clear();
}

export function handleWorkflowMouseMove(event: MouseEvent): void {
  const frame = readWorkflowFrame();
  if (frame === null) return;
  const index = pointerBlocked() ? null : hitConversationRow(frame, event);
  if (index === null) {
    hoverStore.clear();
    return;
  }

  const now = Date.now();
  if (now - lastHoverAt < HOVER_THROTTLE_MS) return;
  lastHoverAt = now;
  hoverStore.set(index);
}

export function handleWorkflowPromptMousePress(event: MouseEvent): MouseAction | undefined {
  return clickAt(event.x, event.y, { minZ: PROMPT_ZONE_Z });
}

export function handleWorkflowMousePress(event: MouseEvent): MouseAction | undefined {
  const frame = readPointerFrame();
  if (frame === null) return undefined;

  const readCurrent = () => {
    const current = readPointerFrame();
    return current?.owner === frame.owner && current.selection === frame.selection ? current : null;
  };

  const click = clickAt(event.x, event.y);
  if (click !== undefined) {
    return () => {
      if (readCurrent() !== null) return click();
    };
  }

  const { viewport } = frame;
  if (viewport.kind !== 'conversation' || viewport.viewportHeight === 0) return undefined;

  const stage = hitRailStage(frame.railZones, event.x, event.y);
  if (stage !== null) {
    if (viewport.stageOffsets[stage] === undefined) return undefined;
    return () => {
      const current = readCurrent();
      if (
        current?.viewport.kind !== 'conversation' ||
        current.viewport.viewportHeight === 0 ||
        !current.railZones.some((zone) => zone.stage === stage)
      ) {
        return;
      }
      const offset = current.viewport.stageOffsets[stage];
      if (offset === undefined) return;
      conversationScrollStore.scrollToBottom(current.viewport.renderableCount);
      if (offset > 0) conversationScrollStore.scrollUp({ ...current.viewport, step: offset });
    };
  }

  const index = hitConversationRow(frame, event);
  const rowKey = index === null ? undefined : viewport.rows[index]?.key;
  if (rowKey === undefined) return undefined;
  const action = viewport.rowActions().get(rowKey);
  if (action === undefined) return undefined;

  return () => {
    const current = readCurrent()?.viewport;
    if (
      current?.kind !== 'conversation' ||
      controlsStore.get().inputMode === 'review' ||
      !current.rows.some((row) => row.key === rowKey)
    ) {
      return;
    }
    const target = current.rowActions().get(rowKey);
    if (target?.type !== action.type || target.key !== action.key) return;

    if (target.type === 'toggle-diff') conversationScrollStore.toggleDiff(target.key);
    else toggleFoldedRows(target.key);
  };
}
