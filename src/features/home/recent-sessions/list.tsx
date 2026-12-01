import { planListRows, withScrollMark } from '../../../components/list-row/plan.js';
import { useSharedClock } from '../../../hooks/use-shared-clock.js';
import { ThemeText as Text, useTheme } from '../../../components/theme.js';
import { Box } from 'ink';
import { useLayoutEffect } from 'react';
import type { Session } from '../../../core/schemas/session.js';
import { SessionRow, sessionRowModel } from '../../../components/session-row.js';
import { RecentSessionsShell } from './shell.js';
import { FilterInput } from '../../../components/filter-input.js';
import { ListViewport } from '../../../components/pickers/list-viewport.js';
import { ROW_ZONE_Z_SCREEN } from '../../../components/pickers/row-zone.js';
import { useFilterableList } from '../../../hooks/use-filterable-list.js';
import { filterSession } from '../../../core/sessions/search.js';
import { borderStyleFor } from '../../../lib/glyphs.js';
import { MARK_SLOT_CELLS } from '../../../components/row-leading.js';
import { copyToClipboard } from '../../../lib/clipboard/copy.js';
import { isUnmodifiedYInput } from '../../../lib/terminal/text-entry.js';

interface RecentSessionsListProps {
  sessions: Session[];
  hasOverlay: boolean;
  onSelect: (session: Session) => void;
  onClose: () => void;
  /** The rows the filter leaves, for the key legend outside the list; `null` once it closes. */
  onRowCount: (rows: number | null) => void;
  maxVisible?: number | undefined;
  width: number;
}

export function RecentSessionsList({
  sessions,
  hasOverlay,
  onSelect,
  onClose,
  onRowCount,
  maxVisible,
  width,
}: RecentSessionsListProps) {
  const theme = useTheme();
  const now = useSharedClock({ active: () => true });
  const pageSize = maxVisible === undefined ? sessions.length : Math.max(0, maxVisible);
  const list = useFilterableList({
    items: sessions,
    getKey: (session) => session.id,
    filterFn: filterSession,
    isActive: !hasOverlay,
    pageSize,
    onSelect,
    onItemAction: (session) => {
      void copyToClipboard(session.feature);
    },
    onClose,
    upAtStart: 'close',
    customKeys: (input, key, { runSelectedItemAction }) => {
      if (!isUnmodifiedYInput(input, key)) return false;
      runSelectedItemAction();
      return true;
    },
  });
  const { filter, filtered, selectedIndex, selectItem } = list;
  useLayoutEffect(() => {
    onRowCount(filtered.length);
    return () => onRowCount(null);
  }, [filtered.length, onRowCount]);

  return (
    <RecentSessionsShell>
      {/* The shell insets its text by the mark slot; a frame belongs on the column the composer's
          own box stands on, so the filter takes that inset back. */}
      <Box
        marginLeft={-MARK_SLOT_CELLS}
        borderStyle={borderStyleFor('round')}
        borderColor={theme.border}
        paddingX={1}
        marginBottom={1}
      >
        <FilterInput filter={filter} />
      </Box>
      <Box flexDirection="column">
        <ListViewport
          items={filtered}
          selectedIndex={selectedIndex}
          getKey={(session) => session.id}
          rowBudget={pageSize}
          width={width}
          showRemainingCount
          rowZonePrefix="recent-session"
          rowZoneZ={ROW_ZONE_Z_SCREEN}
          {...(hasOverlay
            ? {}
            : {
                onRowActivate: (index: number) => {
                  const session = filtered[index];
                  if (session !== undefined) selectItem(session);
                },
              })}
          placeholder={<Text color={theme.textDim}>No matching sessions</Text>}
          prepareItems={(contentWidth) => {
            const lines = planListRows(
              filtered.map((session) => sessionRowModel(session, now, theme)),
              { width: contentWidth, marker: false },
            );
            return (_session, { globalIndex, isCursor, inlineIndicator }) => {
              const line = lines[globalIndex];
              return (
                line && (
                  <SessionRow
                    line={withScrollMark(line, inlineIndicator, contentWidth, false)}
                    cursor={{ kind: 'outdent', isCursor }}
                  />
                )
              );
            };
          }}
        />
      </Box>
    </RecentSessionsShell>
  );
}
