import { routerStore } from '../../../stores/navigation/router.js';
import { createStore } from '../../../stores/create.js';
import type { ConversationRowAction } from '../conversation-rows/row-actions/build.js';
import type {
  ConversationRow,
  ConversationRowBlock,
  StageRowPositions,
} from '../conversation-rows/types.js';
import type { RailStageZone } from './hit-test.js';
import type { WorkflowContentRect } from './rect.js';
import type { ConversationScrollMetrics } from '../../../stores/workflow/conversation-scroll.js';

export interface ConversationFrame extends ConversationScrollMetrics {
  kind: 'conversation';
  rows: readonly ConversationRow[];
  queuedRows: number;
  scrollOffset: number;
  stageOffsets: StageRowPositions;
  tail: readonly ConversationRowBlock[];
  latestDiffKey: string | null;
  rowActions: () => ReadonlyMap<string, ConversationRowAction>;
}

export interface ReviewFrame {
  kind: 'review';
  ownerToken: number;
  visibleHeight: number;
  lineCount: number;
}

export type WorkflowViewport = ConversationFrame | ReviewFrame;

export interface WorkflowFrameDraft {
  owner: symbol;
  selection: number;
  visible: boolean;
  contentRect: WorkflowContentRect;
  railZones: readonly RailStageZone[];
  viewport: WorkflowViewport | null;
}

export type WorkflowFrame = WorkflowFrameDraft & { viewport: WorkflowViewport };

const committed = createStore<{
  draft: WorkflowFrameDraft;
  viewport: WorkflowViewport | null;
} | null>(null);

export function publishWorkflowFrame(draft: WorkflowFrameDraft): void {
  committed.set({ draft, viewport: draft.viewport });
}

export function publishWorkflowViewport(
  draft: WorkflowFrameDraft,
  viewport: WorkflowViewport | null,
): void {
  if (committed.get()?.draft === draft) {
    committed.set({ draft, viewport });
  } else {
    draft.viewport = viewport;
  }
}

export function clearWorkflowFrame(owner: symbol): void {
  if (committed.get()?.draft.owner === owner) committed.set(null);
}

function currentFrame(frame: ReturnType<typeof committed.get>) {
  return frame !== null && routerStore.isCurrentSelection(frame.draft.selection) ? frame : null;
}

export function readWorkflowFrame(): WorkflowFrame | null {
  const frame = currentFrame(committed.get());
  if (!frame?.draft.visible || frame.viewport === null) return null;
  return { ...frame.draft, viewport: frame.viewport };
}

export function readWorkflowConversationFrame(): ConversationFrame | null {
  const viewport = readWorkflowFrame()?.viewport;
  return viewport?.kind === 'conversation' ? viewport : null;
}

function diffHint(frame: ReturnType<typeof committed.get>): string | null {
  const viewport = currentFrame(frame)?.viewport;
  return viewport?.kind === 'conversation' ? viewport.latestDiffKey : null;
}

export function readWorkflowDiffHint(): string | null {
  return diffHint(committed.get());
}

export function useWorkflowDiffHint(): boolean {
  return committed.use((frame) => diffHint(frame) !== null);
}
