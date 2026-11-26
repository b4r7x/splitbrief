import { useEffect } from 'react';
import { Box } from 'ink';
import type { ConversationRowBlock } from '../conversation-rows/types.js';
import { ConversationFlow } from './conversation-flow/flow.js';
import { Sidebar } from './sidebar/panel.js';
import type { RecordedCrew } from '../closed/view-model.js';
import { ReviewView } from './review/view.js';
import type { UseInputModeResult } from '../hooks/use-input-mode.js';
import { showsReviewDocument, WORKFLOW_SIDEBAR_GAP } from '../layout/rect.js';
import type { WorkflowFrameDraft } from '../layout/frame.js';
import { WORKFLOW_GUTTER_X } from '../layout/chrome-rows.js';

export function WorkflowBody({
  frame,
  showSidebar,
  sidebarWidth,
  inputMode,
  reviewFilePath,
  reviewKeysActive,
  contentHeight,
  contentWidth,
  onScrollAbove,
  onScrollBelow,
  transcriptTail,
  recordedCrew,
}: {
  frame?: WorkflowFrameDraft | undefined;
  showSidebar: boolean;
  sidebarWidth: number;
  inputMode: UseInputModeResult;
  reviewFilePath: string | null | undefined;
  /** Whether the keys that scroll the review document act now; the document names them only then. */
  reviewKeysActive: boolean;
  contentHeight: number;
  contentWidth: number;
  onScrollAbove?: (label: string) => void;
  onScrollBelow?: (label: string) => void;
  /** Blocks that follow the last event the run wrote; a closed run's ledger is the only one. */
  transcriptTail?: readonly ConversationRowBlock[] | undefined;
  /** The crew the run's record names; the sidebar names it instead of today's crew. */
  recordedCrew?: RecordedCrew | undefined;
}) {
  const showReview = showsReviewDocument(inputMode.mode, reviewFilePath, contentHeight);
  useEffect(() => {
    if (!showReview) return;
    onScrollAbove?.('');
    onScrollBelow?.('');
  }, [showReview, onScrollAbove, onScrollBelow]);

  // The transcript spends the gutter as its own lead, so the pane starts at column 0; the sidebar is
  // a box, and it stands on the gutter line the transcript's marks do.
  return (
    <Box
      flexDirection="row"
      flexGrow={1}
      paddingLeft={showSidebar ? WORKFLOW_GUTTER_X : 0}
      paddingRight={WORKFLOW_GUTTER_X}
    >
      {showSidebar && (
        <Sidebar
          width={sidebarWidth}
          height={contentHeight}
          {...(recordedCrew !== undefined && { recordedCrew })}
        />
      )}
      {showSidebar && <Box width={WORKFLOW_SIDEBAR_GAP} flexShrink={0} />}
      <Box flexDirection="column" flexGrow={1} minWidth={0} overflow="hidden">
        {showReview ? (
          <ReviewView
            height={contentHeight}
            width={contentWidth}
            frame={frame}
            keysActive={reviewKeysActive}
          />
        ) : (
          <ConversationFlow
            frame={frame}
            sidebarShowsTasks={showSidebar}
            height={contentHeight}
            conversationWidth={contentWidth}
            contentWidth={contentWidth}
            onScrollAbove={onScrollAbove}
            onScrollBelow={onScrollBelow}
            {...(transcriptTail !== undefined && { tail: transcriptTail })}
          />
        )}
      </Box>
    </Box>
  );
}
