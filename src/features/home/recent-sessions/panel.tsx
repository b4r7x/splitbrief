import { planListRows } from '../../../components/list-row/plan.js';
import { useSharedClock } from '../../../hooks/use-shared-clock.js';
import { ThemeText as Text, useTheme } from '../../../components/theme.js';
import { Box } from 'ink';
import { sessionsStore } from '../../../stores/project/sessions.js';
import { SessionRow, sessionRowModel } from '../../../components/session-row.js';
import type { Session } from '../../../core/schemas/session.js';
import { RecentSessionsList } from './list.js';
import { RecentSessionsShell } from './shell.js';
import { MARK_SLOT_CELLS } from '../../../components/row-leading.js';

interface RecentSessionsProps {
  limit?: number | undefined;
  showHiddenCount?: boolean | undefined;
  focused?: boolean | undefined;
  onSelect?: ((session: Session) => void) | undefined;
  onClose?: (() => void) | undefined;
  onRowCount?: ((rows: number | null) => void) | undefined;
  hasOverlay?: boolean | undefined;
  width: number;
}

export function RecentSessions({
  limit,
  showHiddenCount = true,
  focused,
  onSelect,
  onClose,
  onRowCount,
  hasOverlay,
  width,
}: RecentSessionsProps) {
  const sessions = sessionsStore.use((s) => s.sessions);
  const totalCount = sessionsStore.use((s) => s.totalCount);
  const theme = useTheme();

  const now = useSharedClock({ active: () => !focused && sessions.length > 0 });
  const shouldLoad = Boolean(focused) || limit === undefined || limit > 0;
  if (!shouldLoad) return null;

  // A first run has no history, and a heading over an empty list is a row that states an absence.
  if (sessions.length === 0) return null;

  const visibleSessions = sessions.slice(0, limit ?? sessions.length);
  const hiddenCount = totalCount - visibleSessions.length;

  if (focused && onSelect && onClose && onRowCount) {
    return (
      <RecentSessionsList
        sessions={sessions}
        hasOverlay={hasOverlay ?? false}
        onSelect={onSelect}
        onClose={onClose}
        onRowCount={onRowCount}
        maxVisible={limit}
        // The shell insets by MARK_SLOT_CELLS on both sides, so the list gets what is left.
        width={Math.max(1, width - 2 * MARK_SLOT_CELLS)}
      />
    );
  }

  const lines = planListRows(
    visibleSessions.map((session) => sessionRowModel(session, now, theme)),
    {
      width: width - 2 * MARK_SLOT_CELLS,
      marker: false,
    },
  );
  return (
    <RecentSessionsShell>
      <Box flexDirection="column">
        {lines.map((line) => (
          <SessionRow key={visibleSessions[line.row]?.id} line={line} />
        ))}
        {showHiddenCount && hiddenCount > 0 && (
          <Box>
            <Text color={theme.textDim}>{hiddenCount} more</Text>
          </Box>
        )}
      </Box>
    </RecentSessionsShell>
  );
}
