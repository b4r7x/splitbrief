import { formatRecordedSeatChangeIdentities } from '../display/recorded-seat-identity.js';
import { CREW_SEAT_ROLES } from '../../../core/crew/seats.js';
import { seatForRunningCall } from '../../../core/runners/seat-roles.js';
import type { CrewSeatId } from '../../../core/crew/identity.js';
import { eventPhase } from '../../../core/phases/of-event.js';
import { phaseStage, type RailStage } from '../../../core/phases/rail.js';
import type { Section } from '../../../core/sections/types.js';
import type { EngineEvent } from '../../../engine/events/types.js';
import type {
  ConversationRowInputs,
  ConversationRowsProjection,
  ConversationRowBlock,
  RowBuildContext,
} from './types.js';
import { wrapWidthFor } from './row-format/markers.js';
import { activityBatchKey } from './activity/batch-key.js';
import { buildActivityBatchViewModel } from './activity/batch-model.js';
import {
  getCachedActivityBatchBlock,
  getCachedEventRowBlock,
  pruneActivityBatchBlocks,
  rememberActivityBatchBlock,
  rememberEventRowBlock,
  type EventBlockCacheKey,
} from './cache/block.js';
import { eventRowBlock } from './event-rows/dispatch.js';
import { recoveryRowBlock } from './event-rows/recovery.js';
import { checkoutFoldKey } from './blocks/callout.js';
import { checkGroupKey, checkGroupRowBlock } from './blocks/check-group.js';
import { diffToggleKey } from './row-actions/build.js';
import { joinsCheckList } from './check-list-spacing.js';
import { isPlannerTextRenderedAsMarkdown } from './event-rows/planner-text.js';
import { runnerActivityBatchRowBlock } from './activity/rows.js';
import {
  beginMarkdownConversationRowsProjectionPass,
  markdownConversationRowsCacheKey,
} from './markdown-rows/cache.js';
import { settledRowBlock } from './blocks/settled-row.js';
import { stageHeadingParts } from '../components/conversation-flow/stage-summary.js';
import { isTranscriptRowlessEvent } from '../../../stores/workflow/events/visibility.js';
import { isRunnerCallTranscriptRowSuppressed } from './runner-call-classification.js';
import { rowsBlock, sectionSpacerBlock } from './blocks/compose.js';
import { segmentedRow } from './row-format/rows.js';
import { sectionsWithoutReplayMarkers, walkTranscript } from './transcript-walk/walk.js';
import type { SettledTranscriptSection, TranscriptWalkStep } from './transcript-walk/types.js';

import { settledQueueMessages } from './event-rows/queue.js';

const MIN_ROW_WIDTH = 1;

export function buildConversationRowsProjection(
  inputs: ConversationRowInputs,
): ConversationRowsProjection {
  const ctx: RowBuildContext = {
    closed: inputs.closed,
    settledMessages: settledQueueMessages(inputs.sections),
    width: Math.max(MIN_ROW_WIDTH, inputs.cols),
    viewportRows: inputs.viewportHeight,
    streaming: inputs.streaming,
  };
  const markdownWidth = wrapWidthFor('message', ctx.width);
  const endMarkdownProjectionPass = beginMarkdownConversationRowsProjectionPass(
    markdownProjectionCacheKeys(inputs.sections, markdownWidth),
  );

  try {
    return buildConversationRowsProjectionWithContext(inputs, ctx);
  } finally {
    endMarkdownProjectionPass();
  }
}

function buildConversationRowsProjectionWithContext(
  inputs: ConversationRowInputs,
  ctx: RowBuildContext,
): ConversationRowsProjection {
  const blocks: ConversationRowBlock[] = [];
  const stageAnchors: Partial<Record<RailStage, number>> = {};
  let totalRows = 0;
  let applying = false;
  const activeTask = inputs.sections.find((section) => section.type === 'active-task');
  let activeTaskHeaderKey: string | null = null;
  let latestDiffKey: string | null = null;
  let renderableCount = 0;
  let lastAppendedType: EngineEvent['type'] | undefined;
  // A review heading's first row follows it directly; the blank row stands above the heading.
  let underReviewHeading = false;
  // The feature/prompt, captured from the first user_message so the planner's opening H1 echo of it
  // can be stripped (the prompt already renders as the first transcript row).
  let dedupTitle: string | undefined;

  const appendBlock = (
    stage: RailStage | undefined,
    block: ConversationRowBlock,
    eventType?: EngineEvent['type'],
    sectionBoundary = false,
  ): void => {
    if (block.rowCount === 0) return;
    const adjacentFiles = eventType === 'artifact_written' && lastAppendedType === eventType;
    if (
      totalRows > 0 &&
      (sectionBoundary ||
        !(underReviewHeading || adjacentFiles || joinsCheckList(lastAppendedType, eventType)))
    ) {
      const spacer = sectionSpacerBlock(block.key);
      blocks.push(spacer);
      totalRows += spacer.rowCount;
    }
    if (stage !== undefined) stageAnchors[stage] ??= totalRows;
    blocks.push(block);
    totalRows += block.rowCount;
    lastAppendedType = eventType;
    underReviewHeading = false;
    renderableCount += block.renderableUnits;
  };

  const switchedActivity = new Map<CrewSeatId, string>();
  const liveBatches = new Set<string>();
  let switchedBuild: string | undefined;
  const flushActivityBatch = ({
    batch,
    modelReport,
    callEnded,
    settledSection,
  }: Extract<TranscriptWalkStep, { kind: 'activity-batch' }>): void => {
    const batchKey = activityBatchKey(batch.firstIndex, batch.callId);
    liveBatches.add(batchKey);
    const { events } = batch;
    const expanded = inputs.expandedActivityBatches.has(batchKey);
    const seat = seatForRunningCall(batch.lastEvent);
    const switched = seat === null ? undefined : switchedActivity.get(seat);
    if (seat !== null) switchedActivity.delete(seat);
    const key = {
      batchKey,
      events,
      width: ctx.width,
      expanded,
      settled: settledSection !== undefined || callEnded,
      switched,
      modelReport,
    };
    let block = getCachedActivityBatchBlock(key);
    if (block === undefined) {
      const model = buildActivityBatchViewModel({ events, batchKey, expanded, modelReport });
      block = runnerActivityBatchRowBlock({
        model: model.headerRunner === switched ? { ...model, headerRunner: null } : model,
        width: ctx.width,
      });
      if (key.settled && block !== null) block = withoutActiveRow(block);
      rememberActivityBatchBlock(key, block);
    }
    if (block !== null) {
      const stage = stageForBlock(events[0], settledSection, applying);
      appendBlock(stage, block);
    }
  };

  for (const step of walkTranscript(inputs.sections)) {
    if (step.kind === 'review-heading') {
      if (
        step.items.every(
          (event) => isTranscriptRowlessEvent(event) || isRunnerCallTranscriptRowSuppressed(event),
        )
      )
        continue;
      const key = `review-${step.startIndex}`;
      const block = rowsBlock(key, [segmentedRow(key, stageHeadingParts(step.review), 'section')]);
      if (block === null) continue;
      appendBlock('review', block, undefined, true);
      underReviewHeading = true;
      continue;
    }
    if (step.kind === 'settled') {
      appendBlock(
        settledStage(step.section),
        settledRowBlock({ section: step.section, width: ctx.width, modelReport: step.modelReport }),
        undefined,
        true,
      );
      continue;
    }
    if (step.kind === 'settled-end') {
      appendBlock('review', settledRowBlock({ section: step.section, width: ctx.width }));
      continue;
    }
    if (step.kind === 'activity-batch') {
      flushActivityBatch(step);
      continue;
    }
    if (step.kind === 'check-group') {
      const block = checkGroupRowBlock({
        checks: step.checks,
        firstIndex: step.firstIndex,
        expanded: inputs.expandedActivityBatches.has(checkGroupKey(step.firstIndex)),
        width: ctx.width,
        open: step.open,
      });
      appendBlock(
        'review',
        step.settledSection === undefined ? block : withoutActiveRow(block),
        'full_suite',
      );
      continue;
    }
    const diffKey = diffToggleKey(step, ctx.width, inputs.runRef);
    const diffExpanded = diffKey !== null && inputs.expandedDiffs.has(diffKey);
    if (step.kind === 'recovery') {
      const block = recoveryRowBlock(
        `event-${step.recovery.firstIndex}-recovery`,
        step.recovery,
        ctx.width,
        diffExpanded,
      );
      if (block === null) continue;
      const { prompted, selected, resolved } = step.recovery;
      appendBlock(
        stageForBlock(prompted ?? selected ?? resolved, step.settledSection, applying),
        block,
      );
      latestDiffKey = diffKey ?? latestDiffKey;
      continue;
    }
    const { event, globalIndex } = step;
    if (event.type === 'apply_started' || event.type === 'apply_finished') {
      applying = event.type === 'apply_started';
    }
    if (event.type === 'seat_switched') {
      const { to } = formatRecordedSeatChangeIdentities(
        event.from,
        event.to,
        CREW_SEAT_ROLES[event.seat],
      );
      switchedActivity.set(event.seat, to);
      if (event.seat === 'build') switchedBuild = to;
    }
    const precedingCrew = event.type === 'task_started' ? switchedBuild : undefined;
    if (event.type === 'task_started') switchedBuild = undefined;

    if (event.type === 'user_message' && dedupTitle === undefined) {
      dedupTitle = event.text;
    }

    const expanded =
      event.type === 'warning' && event.checkout !== undefined
        ? inputs.expandedActivityBatches.has(checkoutFoldKey(globalIndex))
        : diffExpanded;
    const blockKey: EventBlockCacheKey = {
      width: ctx.width,
      viewportRows: ctx.viewportRows,
      expanded,
      keyPrefix: String(globalIndex),
      dedupTitle,
      settled: step.settledSection !== undefined,
    };
    const cacheable = event.type !== 'seat_switched' && event.type !== 'message_queued';
    let block = cacheable ? getCachedEventRowBlock(event, blockKey) : undefined;
    if (block === undefined) {
      block = eventRowBlock({
        event,
        globalIndex,
        ctx,
        expanded,
        dedupTitle,
        settledSection: step.settledSection,
        causeInRecovery: step.causeInRecovery,
        precedingCrew,
        modelReport: step.modelReport,
      });
      if (step.settledSection !== undefined && block !== null) block = withoutActiveRow(block);
      if (cacheable) rememberEventRowBlock(event, blockKey, block);
    }
    if (block === null) continue;
    latestDiffKey = diffKey ?? latestDiffKey;
    if (step.historicalTaskHeader === true) {
      const historical = withoutActiveRow(block);
      block = {
        ...historical,
        createRows: (start, end) =>
          historical.createRows(start, end).map((row) => ({
            ...row,
            kind: 'section',
            segments: row.segments.map((segment) => ({ ...segment, tone: 'textDim', bold: false })),
          })),
      };
    }
    if (event.type === 'task_started' && activeTask?.items.includes(event)) {
      activeTaskHeaderKey = block.activeRowKey ?? null;
    }
    appendBlock(stageForBlock(event, step.settledSection, applying), block, event.type);
  }

  pruneActivityBatchBlocks(liveBatches);
  return { blocks, renderableCount, totalRows, activeTaskHeaderKey, latestDiffKey, stageAnchors };
}

function settledStage(section: SettledTranscriptSection): RailStage {
  return section.type === 'completed-task' ? 'build' : section.summary.stage;
}

function stageForBlock(
  event: EngineEvent | undefined,
  section: SettledTranscriptSection | undefined,
  applying: boolean,
): RailStage | undefined {
  if (event?.type === 'workflow_complete' && event.review === 'none') return 'review';
  if (event?.type === 'turn_interrupted' && event.step?.kind === 'apply') return 'apply';
  if (event?.type === 'warning' && event.code === 'apply_override_unconfirmed') {
    return 'apply';
  }
  // Apply announces a changed merge after transitioning it back to final-review.
  if (applying && event?.type === 'planner_text' && event.phase === 'final-review') {
    return 'apply';
  }
  if (
    (event?.type === 'recovery_prompted' ||
      event?.type === 'recovery_action_selected' ||
      event?.type === 'recovery_action_failed' ||
      event?.type === 'recovery_resolved') &&
    (event.reason === 'apply-conflict' || event.reason === 'apply-partial')
  ) {
    return 'apply';
  }
  if (section !== undefined) return settledStage(section);
  if (event === undefined) return undefined;
  const phase = eventPhase(event);
  if (applying && (phase === 'complete' || phase === undefined)) return 'apply';
  return phase === undefined ? undefined : (phaseStage(phase) ?? undefined);
}

function withoutActiveRow(block: ConversationRowBlock): ConversationRowBlock {
  return {
    key: block.key,
    rowCount: block.rowCount,
    renderableUnits: block.renderableUnits,
    ...(block.foldRowKey !== undefined && { foldRowKey: block.foldRowKey }),
    createRows: block.createRows,
  };
}

function markdownProjectionCacheKeys(
  sections: readonly Section<EngineEvent>[],
  width: number,
): string[] {
  const keys: string[] = [];
  for (const section of sectionsWithoutReplayMarkers(sections)) {
    for (const [index, event] of section.items.entries()) {
      if (event.type !== 'planner_text' || !isPlannerTextRenderedAsMarkdown(event)) continue;
      const keyPrefix = `event-${section.startIndex + index}-${event.type}`;
      keys.push(
        markdownConversationRowsCacheKey({
          keyPrefix,
          width,
        }),
      );
      if (event.role === 'implementer') {
        keys.push(
          markdownConversationRowsCacheKey({ keyPrefix: `${keyPrefix}-narration-0`, width }),
        );
      }
    }
  }
  return keys;
}
