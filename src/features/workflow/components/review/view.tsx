import { ThemeText as Text, useTheme } from '../../../../components/theme.js';
import { Box } from 'ink';
import { useEffect, useLayoutEffect } from 'react';
import { renderReviewRows } from './rows-cache.js';
import { getTerminalCellWidth } from '../../../../utils/display-text/width.js';
import { SOFT_SEP } from '../../../../core/separators.js';
import { scrollReach, WORKFLOW_LINE_KEYS } from '../../../../core/keybindings/scroll.js';
import { formatKeyHints, scrollHint } from '../../../../components/key-legend.js';
import { getScrollViewportContentWidth } from '../../../../components/scrollbar.js';
import { ScrollIndicator } from '../../../../components/scroll-indicator.js';
import { ScrollableDocument } from '../../../../components/scrollable-document/document.js';
import {
  clampScrollableDocumentOffset,
  getScrollableDocumentLineCount,
} from '../../../../components/scrollable-document/window.js';
import { Divider } from '../../../../components/divider.js';
import { FramePanel } from '../../../../components/frame-panel.js';
import {
  getReviewColumnWidth,
  getReviewContentLayout,
  REVIEW_FRAME_ROWS,
} from '../../layout/rect.js';
import { WORKFLOW_GUTTER_X } from '../../layout/chrome-rows.js';
import { normalizeScrollRows } from '../../layout/scroll-window.js';
import { useReviewContent } from '../../hooks/use-review-content.js';
import { reviewStore } from '../../../../stores/workflow/review.js';
import { publishWorkflowViewport, type WorkflowFrameDraft } from '../../layout/frame.js';
import { configStore } from '../../../../stores/project/config.js';
import { useStores } from '../../../../stores/use-many.js';
import { workflowMarkdownRenderSegments } from '../../conversation-rows/markdown-rows/review-segments.js';

interface ReviewViewProps {
  frame?: WorkflowFrameDraft | undefined;
  height?: number;
  width?: number;
  /** The workflow key handler's own flag: while it is off, no key moves the document. */
  keysActive: boolean;
}

export function ReviewView({ height, width, frame, keysActive }: ReviewViewProps) {
  const t = useTheme();
  const [{ source, scrollOffset: offset, ownerToken }] = useStores(reviewStore);
  const content = useReviewContent(source);
  const containerHeight = normalizeScrollRows(height ?? 20);
  const documentWidth = Math.max(1, getReviewColumnWidth(width ?? 80));
  const frameInnerWidth = Math.max(1, documentWidth - 4);
  const scrollableWidth = Math.max(1, documentWidth - 2);
  const bodyWidth = Math.max(1, getScrollViewportContentWidth(scrollableWidth));
  const innerHeight = Math.max(0, containerHeight - REVIEW_FRAME_ROWS);
  const projectDir = configStore.get().projectDir;
  const rows = renderReviewRows({
    source: content,
    width: bodyWidth,
    theme: t,
    decorateSegment: workflowMarkdownRenderSegments,
    projectDir,
  });
  const renderedLineCount = getScrollableDocumentLineCount(rows);
  const { contentHeight, showFooter } = getReviewContentLayout(innerHeight, renderedLineCount);
  const clampedOffset = clampScrollableDocumentOffset({
    offset,
    lineCount: renderedLineCount,
    height: contentHeight,
  });

  useEffect(() => {
    reviewStore.setRenderedLineCount(source ? renderedLineCount : 0);
  }, [source, renderedLineCount]);

  useLayoutEffect(() => {
    if (frame === undefined) return;
    publishWorkflowViewport(
      frame,
      source
        ? { kind: 'review', ownerToken, visibleHeight: contentHeight, lineCount: renderedLineCount }
        : null,
    );
  });

  if (!source) return null;

  const reviewLabel = source.kind === 'file' ? source.filePath : 'Custom planner artifact';

  const remaining = Math.max(0, renderedLineCount - clampedOffset - contentHeight);
  const footerLead = remaining > 0 ? ` ↓ ${remaining} more` : 'End of file';
  // Plain ↑↓ move the gate menu under the document; the shifted arrows and home/end scroll it.
  const reach = scrollReach(clampedOffset, Math.max(0, renderedLineCount - contentHeight));
  const scroll = keysActive ? scrollHint(WORKFLOW_LINE_KEYS, reach) : undefined;
  const scrollKeys = scroll === undefined ? '' : formatKeyHints([scroll]);
  const endKeys = reach.up && reach.down ? 'home/end ends' : reach.up ? 'home top' : 'end bottom';
  const footerKeys = `${scrollKeys}${SOFT_SEP}${endKeys}`;
  const showScrollHint =
    scroll !== undefined &&
    getTerminalCellWidth(footerLead) + getTerminalCellWidth(footerKeys) + 2 <= frameInnerWidth;

  // The frame is a box, so its border stands on the gutter line the transcript's marks do.
  return (
    <Box
      flexDirection="column"
      height={containerHeight}
      width={width}
      paddingLeft={WORKFLOW_GUTTER_X}
      overflow="hidden"
    >
      <FramePanel
        filePath={reviewLabel}
        // A document too short for its footer still says what is below it and how to get there.
        aside={
          !showFooter && remaining > 0
            ? `↓ ${remaining} more${scrollKeys === '' ? '' : SOFT_SEP + scrollKeys}`
            : undefined
        }
        width={documentWidth}
        height={containerHeight}
      >
        {contentHeight > 0 && (
          <ScrollableDocument
            rows={rows}
            height={contentHeight}
            width={scrollableWidth}
            isActive={false}
            scrollOffset={offset}
            onScrollOffsetChange={reviewStore.setScrollOffset}
            showScrollbar
            showScrollIndicators={false}
          />
        )}
        {showFooter && (
          <>
            <Divider width={frameInnerWidth} />
            <Box height={1} width={frameInnerWidth} overflow="hidden">
              {remaining > 0 ? (
                <ScrollIndicator show direction="down" count={remaining} />
              ) : (
                <Text color={t.textDim}>End of file</Text>
              )}
              <Box flexGrow={1} />
              {showScrollHint && <Text color={t.textDim}>{footerKeys}</Text>}
            </Box>
          </>
        )}
      </FramePanel>
    </Box>
  );
}
