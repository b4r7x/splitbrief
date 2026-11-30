import { INLINE_LABEL_GAP } from '../../conversation-rows/row-format/label-card.js';
import { ThemeText as Text, useTheme } from '../../../../components/theme.js';
import { Box } from 'ink';
import type { ConversationViewportWindow } from '../../conversation-rows/viewport.js';
import { rowLeadingCells } from '../../conversation-rows/row-format/markers.js';
import { ConversationRowView } from './row-view.js';
import { ConversationTranscriptRows } from './hover-rows.js';
import { routerStore } from '../../../../stores/navigation/router.js';
import { routeBriefMark } from '../../at-rest.js';

export function ConversationFlow({
  height,
  width,
  view,
}: {
  height: number;
  width: number;
  view: ConversationViewportWindow;
}) {
  const t = useTheme();
  const restMark = routerStore.use(routeBriefMark);
  const { queued } = view;
  return (
    <Box flexDirection="column" height={height} width={width} overflow="hidden" flexShrink={0}>
      <Box
        width={width}
        height={view.transcriptHeight}
        flexDirection="column"
        overflow="hidden"
        flexShrink={0}
      >
        <Box width="100%" flexDirection="column" flexShrink={0}>
          {view.showsEmptyState && (
            <Box marginLeft={rowLeadingCells('message')}>
              <Text color={t.textDim}>no events yet</Text>
            </Box>
          )}
          <ConversationTranscriptRows
            rows={view.rows}
            visibleActiveRowKey={view.visibleActiveRowKey}
            activeTaskHeaderKey={view.activeTaskHeaderKey}
            restMark={restMark}
          />
        </Box>
      </Box>
      {queued.rows > 0 && (
        <Box flexDirection="column" width={width} flexShrink={0} overflow="hidden">
          {/* One pad row and the heading — the two rows the viewport split charges this block as
              its chrome. A bare run of circles under a stretch of blank rows announces nothing;
              the air belongs above the label and the label belongs against its rows. */}
          <Box height={1} width={width} flexShrink={0} />
          <Box
            height={1}
            width={width}
            overflow="hidden"
            flexShrink={0}
            marginLeft={rowLeadingCells('message')}
          >
            <Text
              color={t.textDim}
            >{`Pending${INLINE_LABEL_GAP}${queued.shown.length + queued.hidden}`}</Text>
          </Box>
          {queued.shown.map((queuedRow) => (
            <Box key={queuedRow.key} height={1} width={width} flexShrink={0}>
              <ConversationRowView row={queuedRow} lifecycle="queued" />
            </Box>
          ))}
          {queued.hidden > 0 && queued.rows > 1 && (
            <Box
              height={1}
              width={width}
              overflow="hidden"
              flexShrink={0}
              marginLeft={rowLeadingCells('message')}
            >
              <Text color={t.textDim}>{`+${queued.hidden} more`}</Text>
            </Box>
          )}
        </Box>
      )}
    </Box>
  );
}
