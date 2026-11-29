import type { ReactNode } from 'react';
import { Box } from 'ink';
import type { ListRowState } from './lead.js';
import { ListRow } from './row.js';
import { ListViewport } from '../pickers/list-viewport.js';
import { PanelRow } from '../overlays/row.js';
import { planListRows, type ListFrame, type ListLine, type ListRowModel } from './plan.js';
import { computeListDisplayWindow, type ListDisplayWindow } from '../pickers/scroll-window.js';
import { fitKeyLegend } from '../key-legend.js';
import { getScrollViewportContentWidth } from '../scrollbar.js';

/** Lists with their own sections, input fields or selection markers still plan all entries together. */
export function planListEntries(rows: readonly ListRowModel[], frame: ListFrame) {
  return Map.groupBy(planListRows(rows, frame), (line) => line.row);
}

export function ListEntry({
  lines,
  selected,
  width,
  state,
  clippedRows,
}: {
  lines: readonly ListLine[];
  selected: boolean;
  width: number;
  state?: ListRowState | undefined;
  clippedRows?: number | undefined;
}) {
  return (
    <Box flexDirection="column" width={width}>
      {lines.slice(0, clippedRows).map((line, index) => (
        <ListRow
          key={line.part}
          line={line}
          selected={selected}
          state={state}
          width={width}
          clipped={clippedRows === index + 1}
        />
      ))}
    </Box>
  );
}

export function planViewportRows(
  rows: readonly ListRowModel[],
  width: number,
  rowBudget: number,
  section?: (index: number) => string,
  gapBetweenSections?: boolean,
) {
  const lines = planListRows(rows, { width });
  const slots = section
    ? computeListDisplayWindow({
        items: lines,
        selectedIndex: 0,
        rowBudget,
        section: { by: (line) => section(line.row), gapBetweenSections },
      }).totalSlots
    : lines.length;
  return slots > rowBudget
    ? planListRows(rows, { width: getScrollViewportContentWidth(width, 'padding') })
    : lines;
}

export function ListRows({
  lines,
  selectedIndex,
  window,
  focused,
  rowBudget,
  width,
  getKey,
  section,
  gapBetweenSections,
  placeholder,
  onActivate,
  rowZonePrefix,
  rowZoneZ,
  showRemainingCount,
}: {
  lines: ListLine[];
  selectedIndex: number;
  window?: ListDisplayWindow<ListLine> | undefined;
  focused: boolean;
  rowBudget: number;
  width: number;
  getKey: (index: number) => string;
  section?: ((row: number) => string) | undefined;
  gapBetweenSections?: boolean | undefined;
  placeholder?: ReactNode;
  onActivate?: ((index: number) => void) | undefined;
  rowZonePrefix?: string | undefined;
  rowZoneZ?: number | undefined;
  showRemainingCount?: boolean | undefined;
}) {
  return (
    <ListViewport
      items={lines}
      selectedIndex={lines.findIndex((line) => line.row === selectedIndex)}
      window={window}
      width={width}
      barColumn="padding"
      rowBudget={rowBudget}
      getKey={(line) => (line.part === 0 ? getKey(line.row) : `${getKey(line.row)}:${line.part}`)}
      {...(section && {
        section: { by: (line: ListLine) => section(line.row), gapBetweenSections },
      })}
      placeholder={placeholder}
      showRemainingCount={
        showRemainingCount && ((last) => (lines.at(-1)?.row ?? -1) - (lines[last]?.row ?? -1))
      }
      rowZonePrefix={rowZonePrefix}
      rowZoneZ={rowZoneZ}
      {...(onActivate && {
        onRowActivate: (index: number) => {
          const line = lines[index];
          if (line) onActivate(line.row);
        },
      })}
      renderItem={(line, ctx) => {
        const selected = focused && line.row === selectedIndex;
        const arrow =
          ctx.inlineIndicator === 'both' ? '↑↓' : ctx.inlineIndicator === 'up' ? '↑' : '↓';
        const trailing =
          ctx.inlineIndicator === undefined
            ? ''
            : fitKeyLegend(
                [{ text: `${arrow} more`, short: arrow }],
                ctx.contentWidth - 5 - line.end,
              ).text;
        return (
          <PanelRow active={selected} width="100%">
            <ListRow
              line={
                trailing ? { ...line, trailing, trailingGap: '  ', trailingParts: undefined } : line
              }
              selected={selected}
              width={ctx.contentWidth}
              clipped={ctx.clippedRows !== undefined}
            />
          </PanelRow>
        );
      }}
    />
  );
}
