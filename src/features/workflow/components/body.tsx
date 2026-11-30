import { Box } from 'ink';
import type { ConversationViewportWindow } from '../conversation-rows/viewport.js';
import { ConversationFlow } from './conversation-flow/flow.js';
import { Sidebar } from './sidebar/panel.js';
import type { RecordedCrew } from '../closed/view-model.js';
import { ReviewView } from './review/view.js';
import { WORKFLOW_SIDEBAR_GAP } from '../layout/rect.js';
import type { WorkflowFrameDraft } from '../layout/frame.js';
import { WORKFLOW_GUTTER_X } from '../layout/chrome-rows.js';

export function WorkflowBody({
  frame,
  showSidebar,
  sidebarWidth,
  reviewKeysActive,
  contentHeight,
  contentWidth,
  conversation,
  recordedCrew,
}: {
  frame?: WorkflowFrameDraft | undefined;
  showSidebar: boolean;
  sidebarWidth: number;
  /** Whether the keys that scroll the review document act now; the document names them only then. */
  reviewKeysActive: boolean;
  contentHeight: number;
  contentWidth: number;
  conversation: ConversationViewportWindow | null;
  /** The crew the run's record names; the sidebar names it instead of today's crew. */
  recordedCrew?: RecordedCrew | undefined;
}) {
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
        {conversation === null ? (
          <ReviewView
            height={contentHeight}
            width={contentWidth}
            frame={frame}
            keysActive={reviewKeysActive}
          />
        ) : (
          <ConversationFlow height={contentHeight} width={contentWidth} view={conversation} />
        )}
      </Box>
    </Box>
  );
}
