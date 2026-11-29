import { ThemeText as Text, useTheme } from '../../components/theme.js';
import { useEffect } from 'react';

import { sessionsStore } from '../../stores/project/sessions.js';
import { configStore } from '../../stores/project/config.js';
import { useStores } from '../../stores/use-many.js';
import { FilterableList } from '../../components/pickers/filterable-list.js';
import { useSharedClock } from '../../hooks/use-shared-clock.js';
import { sessionRowModel } from '../../components/session-row.js';
import { SOFT_SEP } from '../../core/separators.js';
import {
  CLOSE_HINT,
  formatKeyHints,
  rowActionHint,
  selectHint,
} from '../../components/key-legend.js';
import {
  handleSessionSelect,
  sessionSelectStore,
  type SessionSelectDeps,
} from '../../stores/navigation/session-select.js';
import { filterSession } from '../../core/sessions/search.js';
import { sessionSelectDeps } from '../prepare-resume.js';

const sessionPickerHint = (rowCount: number) =>
  formatKeyHints([
    selectHint(rowCount),
    { key: 'type', verb: 'filter' },
    rowActionHint(rowCount > 0, { key: '⏎', verb: 'open' }),
    CLOSE_HINT,
  ]);

export function SessionsPicker({ deps = sessionSelectDeps }: { deps?: SessionSelectDeps } = {}) {
  const t = useTheme();
  const now = useSharedClock({ active: () => true });
  const selectionError = sessionSelectStore.use((s) => s.error);
  const [{ projectDir }, { sessions }] = useStores(configStore, sessionsStore);

  // Another process can end or finish a run, so the list is read again whenever it opens.
  useEffect(() => {
    sessionsStore.refresh();
    sessionSelectStore.clearError();
    return () => sessionSelectStore.clearError();
  }, []);

  return (
    <FilterableList
      items={sessions}
      filterFn={filterSession}
      getKey={(session) => session.id}
      onConfirm={(session) => handleSessionSelect(session, projectDir, deps)}
      title={`Sessions${SOFT_SEP}${sessions.length}`}
      hint={sessionPickerHint}
      notice={selectionError}
      density="roomy"
      placeholder={
        <Text color={t.textDim}>
          {sessions.length === 0
            ? 'No sessions yet — run a task to start one'
            : 'No matching sessions'}
        </Text>
      }
      rowModel={(session) => sessionRowModel(session, now, t)}
    />
  );
}
