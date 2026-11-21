import { RAIL_STAGES, type RailStage } from '../../../core/phases/rail.js';
import { clamp } from '../../../utils/math.js';
import { computeScrollMaxOffset, getScrollWindowState } from '../layout/scroll-window.js';
import {
  getConversationRowsProjection,
  getConversationRowsWindowProjection,
} from './cache/projection.js';
import type {
  ConversationRowBlock,
  ConversationRowsProjection,
  ConversationRowScrollComputation,
  ConversationRowScrollInputs,
} from './types.js';

interface AnchoredScrollOffsetInput {
  rawScrollOffset: number;
  heightAtScroll: number;
  totalDynamicHeight: number;
  maxOffset: number;
}

function computeAnchoredScrollOffset(input: AnchoredScrollOffsetInput): number {
  const { rawScrollOffset, heightAtScroll, totalDynamicHeight, maxOffset } = input;
  if (rawScrollOffset <= 0 || heightAtScroll <= 0) {
    return clamp(rawScrollOffset, 0, maxOffset);
  }

  const heightDelta = totalDynamicHeight - heightAtScroll;
  return clamp(rawScrollOffset + heightDelta, 0, maxOffset);
}

function findLastActiveRowKey(blocks: ConversationRowsProjection['blocks']): string | null {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const activeRowKey = blocks[i]?.activeRowKey;
    if (activeRowKey !== undefined) return activeRowKey;
  }
  return null;
}

export function computeConversationRowsWindowFromProjection(input: {
  projection: ConversationRowsProjection;
  viewportHeight: number;
  rawScrollOffset: number;
  renderableCountAtScroll: number;
  heightAtScroll: number;
}): Omit<ConversationRowScrollComputation, 'viewportHeight'> {
  const { projection, viewportHeight } = input;
  const renderableCount = projection.renderableCount;
  const newEventCount =
    input.rawScrollOffset > 0 ? Math.max(0, renderableCount - input.renderableCountAtScroll) : 0;
  const totalDynamicHeight = projection.totalRows;
  const maxOffset = computeScrollMaxOffset({ totalHeight: totalDynamicHeight, viewportHeight });
  const scrollOffset = computeAnchoredScrollOffset({
    rawScrollOffset: input.rawScrollOffset,
    heightAtScroll: input.heightAtScroll,
    totalDynamicHeight,
    maxOffset,
  });
  const stageOffsets: Partial<Record<RailStage, number>> = {};
  for (const stage of [...RAIL_STAGES, 'apply'] as const) {
    const anchor = projection.stageAnchors[stage];
    if (anchor !== undefined) stageOffsets[stage] = clamp(maxOffset - anchor, 0, maxOffset);
  }
  const windowState = getScrollWindowState({
    totalHeight: totalDynamicHeight,
    viewportHeight,
    scrollOffset,
  });
  const windowProjection = getConversationRowsWindowProjection({
    projection,
    windowStart: windowState.windowStart,
    windowEnd: windowState.windowEnd,
  });

  return {
    activeTaskHeaderKey: projection.activeTaskHeaderKey,
    activeRowKey: findLastActiveRowKey(projection.blocks),
    maxOffset,
    newEventCount,
    renderableCount,
    rows: windowProjection.rows,
    scrollOffset,
    stageOffsets,
    totalDynamicHeight,
    windowEnd: windowState.windowEnd,
    windowStart: windowState.windowStart,
  };
}

export function computeConversationRowScroll(
  inputs: ConversationRowScrollInputs,
): ConversationRowScrollComputation {
  const scrollViewportHeight = Math.max(0, inputs.viewportHeight);
  const projectionInput = {
    runRef: inputs.runRef,
    closed: inputs.closed,
    sections: inputs.sections,
    expandedDiffs: inputs.expandedDiffs,
    expandedActivityBatches: inputs.expandedActivityBatches,
    cols: inputs.cols,
    viewportHeight: scrollViewportHeight,
    streaming: inputs.streaming,
  };
  const projection = withTailBlocks(
    getConversationRowsProjection(projectionInput),
    inputs.tail ?? [],
  );
  const windowResult = computeConversationRowsWindowFromProjection({
    projection,
    viewportHeight: scrollViewportHeight,
    rawScrollOffset: inputs.rawScrollOffset,
    renderableCountAtScroll: inputs.renderableCountAtScroll,
    heightAtScroll: inputs.heightAtScroll,
  });

  return {
    ...windowResult,
    viewportHeight: scrollViewportHeight,
  };
}

/**
 * Blocks that come after the run's own events, folded onto the cached projection rather than into
 * it: the events cache stays keyed on the events alone, and a tail that changes every render never
 * rebuilds the transcript above it.
 */
function withTailBlocks(
  projection: ConversationRowsProjection,
  tail: readonly ConversationRowBlock[],
): ConversationRowsProjection {
  if (tail.length === 0) return projection;
  return {
    ...projection,
    blocks: [...projection.blocks, ...tail],
    renderableCount:
      projection.renderableCount + tail.reduce((sum, block) => sum + block.renderableUnits, 0),
    totalRows: projection.totalRows + tail.reduce((sum, block) => sum + block.rowCount, 0),
  };
}
