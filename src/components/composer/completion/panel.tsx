import { ThemeText as Text, useTheme } from '../../theme.js';
import { fitKeyLegend, legendSegments } from '../../key-legend.js';
import { useRef, type ReactNode } from 'react';
import { Box } from 'ink';
import { PanelSurface } from '../../overlays/surface.js';
import { PanelRow } from '../../overlays/row.js';
import { borderStyleFor, glyph } from '../../../lib/glyphs.js';
import { getScrollbarThumb, scrollbarCell } from '../../scrollbar.js';
import { terminalSizeStore } from '../../../stores/ui/terminal-size.js';
import { keepInViewWindow } from '../../pickers/scroll-offset.js';

export function CompletionPanel<T>({
  items,
  selectedIndex,
  maxVisible,
  footer,
  isOpen,
  width,
  above,
  entryIndex,
  itemKey,
  renderRow,
  renderEmpty,
}: {
  items: T[];
  selectedIndex: number;
  maxVisible: number;
  footer: string;
  isOpen?: boolean | undefined;
  width?: number | undefined;
  /** Opens upward from where it stands, by its own height. */
  above?: boolean | undefined;
  entryIndex: (item: T, index: number) => number;
  itemKey: (item: T) => string;
  renderRow: (opts: {
    item: T;
    globalIndex: number;
    isSelected: boolean;
    /** The last line in view of an entry the window cuts. */
    clipped: boolean;
  }) => ReactNode;
  renderEmpty?: (() => ReactNode) | undefined;
}) {
  const t = useTheme();
  const cols = terminalSizeStore.use((s) => s.cols);
  const panelWidth = width ?? cols;
  const offsetRef = useRef(0);
  if (!(isOpen ?? items.length > 0)) return null;

  // The window holds whole entries, so the counts name every entry it hides. Only an entry taller
  // than the rows is cut, and its last line in view says so.
  const entries = items.map(entryIndex);
  const starts = entries.flatMap((entry, line) =>
    line === 0 || entry !== entries[line - 1] ? [line] : [],
  );
  const { first, end } = keepInViewWindow({
    previous: offsetRef.current,
    index: starts.findIndex((start) => entries[start] === selectedIndex),
    heights: starts.map((start, entry) => (starts[entry + 1] ?? items.length) - start),
    rowBudget: maxVisible,
  });
  offsetRef.current = first;
  const scrollOffset = starts[first] ?? 0;
  const entriesEnd = starts[end] ?? items.length;
  const visibleSlice = items.slice(scrollOffset, Math.min(entriesEnd, scrollOffset + maxVisible));
  const clippedLine =
    scrollOffset + visibleSlice.length < entriesEnd ? visibleSlice.length - 1 : -1;
  const overflow = visibleSlice.length < items.length;
  const upLabel = first > 0 ? `↑${first}` : '';
  const downLabel = end < starts.length ? `↓${starts.length - end}` : '';
  // A single constant-width gutter for every visible row: the count column is sized from the whole
  // list (not the labels the current window happens to show) so neither the description nor the bar
  // moves as the window scrolls, and it is padded on both sides so the counter never touches the
  // description or the bar. Arrows and digits are one cell wide, so string length is cell width.
  const countWidth = String(starts.length).length + 1;
  const thumb = getScrollbarThumb({
    offset: scrollOffset,
    lineCount: items.length,
    visibleHeight: visibleSlice.length,
  });
  const emptyRow = renderEmpty?.();

  const rows: ReactNode[] = [];
  for (const [i, item] of visibleSlice.entries()) {
    const globalIndex = scrollOffset + i;
    const isSelected = entries[globalIndex] === selectedIndex;
    const onThumb = scrollbarCell(i, thumb);
    const isFirst = i === 0;
    const isLast = i === visibleSlice.length - 1;
    const countLabel = isFirst && upLabel ? upLabel : isLast ? downLabel : '';
    rows.push(
      <PanelRow active={isSelected} key={itemKey(item)} width="100%" height={1} overflow="hidden">
        <Box flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">
          {renderRow({ item, globalIndex, isSelected, clipped: i === clippedLine })}
        </Box>
        {overflow ? (
          <Box flexShrink={0}>
            <Text color={t.scrollIndicator}>{` ${countLabel.padStart(countWidth)} `}</Text>
            <Text color={onThumb ? t.accent : t.scrollIndicator}>
              {onThumb ? glyph('scrollThumb') : glyph('scrollTrack')}
            </Text>
          </Box>
        ) : null}
      </PanelRow>,
    );
  }
  if (emptyRow) {
    rows.push(
      <Box key="empty" width="100%" height={1} overflow="hidden">
        {emptyRow}
      </Box>,
    );
  }
  rows.push(
    <Box key="divider" width="100%" height={1} overflow="hidden">
      <Text color={t.border}>{glyph('divider').repeat(Math.max(0, panelWidth - 4))}</Text>
    </Box>,
  );
  rows.push(
    <Box key="footer" width="100%" height={1} overflow="hidden">
      <Text color={t.textDim}>{fitKeyLegend(legendSegments(footer), panelWidth - 4).text}</Text>
    </Box>,
  );

  const height = rows.length + 2;
  const panel = (
    <Box flexDirection="column" width={width ?? '100%'}>
      <OcclusionBackplate rows={height} width={Math.max(0, panelWidth)} />
      <PanelSurface
        flexDirection="column"
        width="100%"
        paddingX={1}
        borderStyle={borderStyleFor('round')}
        borderColor={t.border}
      >
        {rows}
      </PanelSurface>
    </Box>
  );
  return above ? (
    <Box position="absolute" width="100%" marginTop={-height}>
      {panel}
    </Box>
  ) : (
    panel
  );
}

// Opaque space-fill behind the entire bordered footprint (outer width times all rows plus the two border
// lines). Background color alone is dropped under NO_COLOR/FORCE_COLOR=0, which would let the
// transcript bleed through the popup; literal spaces occlude on every host. Painted first so the
// bordered card renders on top. It starts one cell left of the card, as it already runs past the
// right border, so a rule the card covers stops short of both borders instead of butting into one.
function OcclusionBackplate({ rows, width }: { rows: number; width: number }) {
  const line = ' '.repeat(width + 2);
  const block = Array.from({ length: rows }, () => line).join('\n');
  return (
    <Box position="absolute" marginLeft={-1} width={width + 2} height={rows}>
      <Text>{block}</Text>
    </Box>
  );
}
