import { Box } from 'ink';
import { PanelRow } from '../../../../components/overlays/row.js';
import { ThemeText as Text, useTheme } from '../../../../components/theme.js';
import { listRowLead } from '../../../../components/list-row/lead.js';
import { LIST_ROW_END, LIST_ROW_GAP } from '../../../../components/list-row/fit.js';
import { scrollMark } from '../../../../components/list-row/plan.js';
import { getTerminalCellWidth } from '../../../../utils/display-text/width.js';
import { ListViewport } from '../../../../components/pickers/list-viewport.js';
import { TextSpans } from '../../../../components/text-spans.js';
import type { ConversationRowSegment } from '../../conversation-rows/types.js';

export function DocumentRows({
  options,
  selectedIndex,
  cursor,
  rowBudget,
  width,
  end,
}: {
  options: readonly { readonly parts: readonly (readonly ConversationRowSegment[])[] }[];
  selectedIndex: number;
  cursor: 'focused' | 'draft' | 'none';
  rowBudget: number;
  width: number;
  /** False when the list stands alone in the panel, so a row's mark ends at its highlight edge. */
  end: boolean;
}) {
  const t = useTheme();
  const endCells = end ? LIST_ROW_END : 0;
  // The window counts terminal rows, so a wrapped action is one list item per row.
  const lines = options.flatMap(({ parts }, row) =>
    parts.map((line, index) => ({ row, index, line })),
  );
  return (
    <ListViewport
      items={lines}
      selectedIndex={lines.findIndex((line) => line.row === selectedIndex)}
      getKey={(line) => `${line.row}:${line.index}`}
      rowBudget={rowBudget}
      width={width}
      barColumn="padding"
      renderItem={({ row, index, line }, { contentWidth, inlineIndicator }) => {
        const selected = cursor !== 'none' && row === selectedIndex;
        const lead = listRowLead(selected && index === 0 ? 'active' : 'default');
        // The mark takes the room the action leaves, so a whole action is not cut for its words.
        const mark =
          inlineIndicator &&
          scrollMark(
            inlineIndicator,
            contentWidth,
            endCells + getTerminalCellWidth(lead + line.map((part) => part.text).join('')),
          );
        return (
          <PanelRow active={selected && cursor === 'focused'} width="100%">
            <Box flexGrow={1} minWidth={0}>
              <Text color={selected ? t.accent : t.textDim} wrap="truncate-end">
                {lead}
                <TextSpans parts={line} selected={selected} />
              </Text>
            </Box>
            {mark && (
              <Box flexShrink={0} paddingRight={endCells}>
                <Text color={t.textDim}>{' '.repeat(LIST_ROW_GAP) + mark}</Text>
              </Box>
            )}
          </PanelRow>
        );
      }}
    />
  );
}
