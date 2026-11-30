import { ThemeText as Text, useTheme } from '../theme.js';
import type { ReactNode } from 'react';
import { Box } from 'ink';
import { glyph } from '../../lib/glyphs.js';
import {
  getScrollbarThumb,
  getScrollViewportContentWidth,
  hasScrollbarOverflow,
  scrollbarCell,
  type ScrollbarColumn,
} from '../scrollbar.js';
import { ScrollIndicator } from '../scroll-indicator.js';
import { computeListDisplayWindow, type ListDisplayWindow } from './scroll-window.js';
import { RowZone, ROW_ZONE_Z_OVERLAY } from './row-zone.js';
import { ListGroupHeader } from '../list-row/row.js';
import { PanelRow } from '../overlays/row.js';

export interface ListSectionConfig<T> {
  by: (item: T) => string;
  gapBetweenSections?: boolean | undefined;
  headerFor?: ((section: string) => boolean) | undefined;
}

interface ListRowContext {
  isCursor: boolean;
  globalIndex: number;
  /** The row's available width, narrowed to leave room for the scrollbar when one is drawn. */
  contentWidth: number;
  clippedRows?: number | undefined;
  inlineIndicator?: ListDisplayWindow<unknown>['inlineIndicator'];
}

export interface ListDecorationsConfig<T> {
  hasBefore?: ((item: T, index: number) => boolean) | undefined;
  renderBefore?: ((item: T, ctx: ListRowContext) => ReactNode) | undefined;
  hasAfter: (item: T, index: number) => boolean;
  renderAfter: (item: T, ctx: ListRowContext) => ReactNode;
}

interface ListViewportBaseProps<T> {
  items: T[];
  selectedIndex: number;
  highlightCursor?: boolean | undefined;
  /** The horizontal space the list occupies; required for a right-edge scrollbar to be placed. */
  width?: number | undefined;
  /** Where the bar sits relative to `width`; `padding` rides the enclosing frame's padding column. */
  barColumn?: ScrollbarColumn | undefined;
  getKey: (item: T) => string;
  placeholder?: ReactNode;
  section?: ListSectionConfig<T>;
  decorations?: ListDecorationsConfig<T> | undefined;
  pinnedHead?: number | undefined;
  itemHeight?: ((item: T, index: number) => number) | undefined;
  window?: ListDisplayWindow<T> | undefined;
  onRowActivate?: ((globalIndex: number) => void) | undefined;
  rowZonePrefix?: string | undefined;
  rowZoneZ?: number | undefined;
  showRemainingCount?: boolean | ((lastVisibleIndex: number) => number) | undefined;
}

type ListViewportExplicitBudgetProps = {
  rowBudget: number;
  rows?: never;
  chromeRows?: never;
  maxVisible?: never;
  listFloor?: never;
};

type ListViewportTerminalBudgetProps = {
  rows: number;
  chromeRows: number;
  maxVisible?: number | undefined;
  listFloor?: number | undefined;
  rowBudget?: never;
};

type RenderItem<T> = (item: T, ctx: ListRowContext) => ReactNode;
type ListViewportProps<T> = ListViewportBaseProps<T> &
  (
    | { renderItem: RenderItem<T>; prepareItems?: never }
    | { prepareItems: (width: number) => RenderItem<T>; width: number; renderItem?: never }
  ) &
  (ListViewportExplicitBudgetProps | ListViewportTerminalBudgetProps);

export function ListViewport<T>(props: ListViewportProps<T>) {
  const {
    items,
    selectedIndex,
    highlightCursor = false,
    width,
    barColumn = 'inside',
    getKey,
    placeholder,
    section,
    decorations,
    pinnedHead,
    itemHeight,
    onRowActivate,
    rowZonePrefix = 'list-row',
    rowZoneZ = ROW_ZONE_Z_OVERLAY,
    showRemainingCount = false,
  } = props;
  const t = useTheme();
  const rowBudgetInput =
    props.rowBudget !== undefined
      ? { rowBudget: props.rowBudget }
      : {
          terminalRows: props.rows,
          chromeRows: props.chromeRows,
          maxVisible: props.maxVisible,
          listFloor: props.listFloor,
        };
  const {
    rowBudget: resolvedRows,
    visibleSlots,
    totalSlots,
    scrollOffset,
    contentRows,
    height,
    inlineIndicator,
  } = props.window ??
  computeListDisplayWindow({
    items,
    selectedIndex,
    ...rowBudgetInput,
    ...(section
      ? {
          section: {
            by: section.by,
            gapBetweenSections: section.gapBetweenSections,
            headerFor: section.headerFor,
          },
        }
      : {}),
    ...(decorations
      ? { decorations: { before: decorations.hasBefore, after: decorations.hasAfter } }
      : {}),
    ...(pinnedHead === undefined ? {} : { pinnedHead }),
    itemHeight,
  });
  if (resolvedRows <= 0) return null;

  const visibleItems = visibleSlots.filter((slot) => slot.kind === 'item');
  const lastVisibleItemIndex = visibleItems.at(-1)?.itemIndex ?? -1;
  const remainingBelow =
    typeof showRemainingCount === 'function'
      ? showRemainingCount(lastVisibleItemIndex)
      : Math.max(0, items.length - lastVisibleItemIndex - 1);

  const overflows =
    width !== undefined &&
    contentRows > 1 &&
    hasScrollbarOverflow({ lineCount: totalSlots, visibleHeight: contentRows });
  const contentWidth =
    width === undefined
      ? undefined
      : Math.max(1, overflows ? getScrollViewportContentWidth(width, barColumn) : width);
  const rowContentWidth = contentWidth ?? Number.POSITIVE_INFINITY;
  const renderItem = props.prepareItems ? props.prepareItems(rowContentWidth) : props.renderItem;
  const thumb = getScrollbarThumb({
    offset: scrollOffset,
    lineCount: totalSlots,
    visibleHeight: contentRows,
  });
  // Keep an indivisible section heading with its first row. The rows it leaves stand above the
  // bottom scroll marker, so the first row stays on the viewport's top edge as the selection moves.
  const spareRows =
    totalSlots > resolvedRows && (section !== undefined || decorations !== undefined)
      ? resolvedRows - height
      : 0;

  const content = (
    <Box flexDirection="column" width={contentWidth} flexShrink={0}>
      {visibleSlots.map((slot, i) => {
        switch (slot.kind) {
          case 'indicator':
            return (
              <Box
                key={`indicator-${slot.direction}-${i}`}
                marginTop={slot.direction === 'down' ? spareRows : 0}
              >
                <ScrollIndicator
                  show
                  direction={slot.direction}
                  {...(showRemainingCount && remainingBelow > 0 && slot.direction !== 'up'
                    ? { count: remainingBelow }
                    : {})}
                />
              </Box>
            );
          case 'header':
            return (
              <Box key={`header-${slot.section}-${slot.itemIndex}`}>
                <ListGroupHeader label={slot.section} />
              </Box>
            );
          case 'gap':
            return <Box key={`gap-${slot.itemIndex}-${i}`} height={1} />;
          case 'before':
          case 'after': {
            const item = items[slot.itemIndex];
            if (item === undefined || decorations === undefined) return null;
            const ctx = {
              isCursor: slot.itemIndex === selectedIndex,
              globalIndex: slot.itemIndex,
              contentWidth: rowContentWidth,
            };
            return (
              <Box key={`${slot.kind}-${slot.itemIndex}`}>
                {slot.kind === 'before'
                  ? (decorations.renderBefore?.(item, ctx) ?? null)
                  : decorations.renderAfter(item, ctx)}
              </Box>
            );
          }
          case 'item': {
            const isCursor = slot.itemIndex === selectedIndex;
            const body = renderItem(slot.item, {
              isCursor,
              globalIndex: slot.itemIndex,
              contentWidth: rowContentWidth,
              clippedRows: slot.clippedRows,
              inlineIndicator,
            });
            const rendered = highlightCursor ? (
              <PanelRow active={isCursor} width="100%">
                {body}
              </PanelRow>
            ) : (
              body
            );
            const itemIndex = slot.itemIndex;
            return onRowActivate ? (
              <RowZone
                key={getKey(slot.item)}
                zoneId={`${rowZonePrefix}:${getKey(slot.item)}`}
                z={rowZoneZ}
                onActivate={() => onRowActivate(itemIndex)}
              >
                {rendered}
              </RowZone>
            ) : (
              <Box key={getKey(slot.item)}>{rendered}</Box>
            );
          }
          default: {
            const _exhaustive: never = slot;
            return _exhaustive;
          }
        }
      })}
      {items.length === 0 && placeholder}
    </Box>
  );

  return (
    <Box
      flexDirection="row"
      flexShrink={0}
      height={spareRows > 0 ? resolvedRows : undefined}
      width={overflows && barColumn === 'padding' && width !== undefined ? width + 1 : undefined}
    >
      {content}
      {overflows && (
        <Box
          flexDirection="column"
          flexShrink={0}
          marginLeft={1}
          marginTop={Number(visibleSlots[0]?.kind === 'indicator')}
        >
          {Array.from({ length: contentRows }, (_, rowIndex) => {
            const onThumb = scrollbarCell(rowIndex, thumb);
            return (
              <Text key={`scrollbar-${rowIndex}`} color={onThumb ? t.accent : t.scrollIndicator}>
                {onThumb ? glyph('scrollThumb') : glyph('scrollTrack')}
              </Text>
            );
          })}
        </Box>
      )}
    </Box>
  );
}
