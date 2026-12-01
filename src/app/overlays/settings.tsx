import { useEffect } from 'react';
import { ThemeText as Text, useTheme } from '../../components/theme.js';
import { Box } from 'ink';
import { OverlayPanel } from '../../components/overlays/panel.js';
import { detailFits, overlayDetailRows } from '../../components/overlays/detail.js';
import { configStore } from '../../stores/project/config.js';
import { detectionStore } from '../../stores/discovery/detection.js';
import { overlayStore } from '../../stores/ui/overlay.js';
import { feedbackStore } from '../../stores/ui/feedback.js';
import { overlayListRows } from '../../components/pickers/scroll-offset.js';
import { ListViewport } from '../../components/pickers/list-viewport.js';
import { SETTINGS_DEFS } from '../../core/settings/catalog.js';
import { buildSettingsItems, type SettingsItem } from '../../features/settings/items.js';
import { settingsHelpLines } from '../../features/settings/help.js';
import { settingsListWindow } from '../../features/settings/list-window.js';
import { settingRowModel } from '../../features/settings/components/setting-row.js';
import { parseSettingsFocus } from '../../features/settings/focus.js';
import { useCrewDisplayNames } from '../../hooks/use-crew-display-names.js';
import { resolveSeatDisplayName } from '../../engine/providers/model/display-names.js';
import { modelCacheStore } from '../../stores/discovery/model-cache/state.js';
import { hintFor } from '../../features/settings/presentation.js';
import { useSettingsEditor } from '../../features/settings/hooks/use-settings-editor.js';
import { crewRowModel, CrewVerdictLine } from '../../features/crew/row-view.js';
import { fallbackRowModel } from '../../features/crew/fallback-row.js';
import { ListEntry, planListEntries } from '../../components/list-row/rows.js';
import { planSeatBlock } from '../../features/crew/format.js';
import { crewActivate, crewVerdict, fallbackActivate } from '../../features/crew/rows.js';
import { CREW_SEAT_LABELS } from '../../core/crew/identity.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { type OverlayDensity, overlayRect } from '../../core/navigation/overlay-rect.js';
import { useStores } from '../../stores/use-many.js';
import { FilterInput } from '../../components/filter-input.js';
import { layoutPanelNotice, PANEL_NOTICE_ROWS, Notice } from '../../components/notice.js';
import { SOFT_SEP } from '../../core/separators.js';
import {
  CANCEL_HINT,
  CLOSE_HINT,
  CONFIRM_HINT,
  formatKeyHints,
  selectHint,
} from '../../components/key-legend.js';

const HEADER_ROWS = 2;
const FORM_DENSITY: OverlayDensity = 'roomy';
/** The `Crew` header above the block and the scroll indicator under it. */
const CREW_BLOCK_RESERVED_ROWS = 2;

export function SettingsOverlay() {
  const t = useTheme();
  const config = configStore.useConfig();
  const displayNames = useCrewDisplayNames(config);
  const detectedContextLength = configStore.use((state) => state.detectedContextLength);
  const cliTools = detectionStore.use((state) => state.cliTools);
  // A catalog-only publication changes a fallback's route, so it rerenders the rows.
  detectionStore.use((state) => state.cliCatalogOutcomes);
  const [{ focus }, { cols, rows }, feedback] = useStores(
    overlayStore,
    terminalSizeStore,
    feedbackStore,
  );

  useEffect(() => configStore.reloadShownConfig(), []);

  const { initialKey, initialFilter } = parseSettingsFocus(focus);
  const rect = overlayRect({ cols, rows, density: FORM_DENSITY });
  // The list scrolls, so the notice takes its whole budget.
  const notice = layoutPanelNotice(feedback, {
    width: rect.innerWidth,
    maxRows: PANEL_NOTICE_ROWS,
  });
  const items = buildSettingsItems({
    config,
    defs: SETTINGS_DEFS,
    cliTools,
    cliCatalog: (tool) => modelCacheStore.getCliCatalogRuntime({ tool }),
    displayNames,
    seatDisplayName: (runner, role) => resolveSeatDisplayName(runner, role, modelCacheStore),
  });
  const crewRows = items.filter((item) => item.kind === 'crew').map((item) => item.row);
  const verdict = crewVerdict(crewRows);
  const helpOf = (item: SettingsItem) => settingsHelpLines(item, config).map((line) => line.text);
  // One help height for every row, so the help block does not move as the selection moves.
  const detailRows = overlayDetailRows(
    items.map(helpOf),
    rect.innerWidth,
    overlayListRows(rect.innerRows, HEADER_ROWS),
  );
  const listBudget = overlayListRows(
    rect.innerRows,
    HEADER_ROWS,
    detailRows + (notice?.height ?? 0),
  );
  const layout = planSeatBlock({
    seatRows: crewRows.length,
    verdict,
    innerWidth: rect.innerWidth,
    rowBudget: listBudget - CREW_BLOCK_RESERVED_ROWS,
  });
  const listWindow = settingsListWindow({
    items,
    rowBudget: listBudget,
    verdict: layout.verdict,
  });

  const {
    filter,
    filtered,
    effectiveIndex,
    editingId,
    editBuffer,
    selectedItem,
    getValue,
    activate,
  } = useSettingsEditor({
    config,
    items,
    initialKey,
    initialFilter,
    onClose: overlayStore.close,
    onActivateCrew: (item) => {
      crewActivate({ target: item, config });
    },
    onActivateFallback: (item) => {
      fallbackActivate({ row: item.row, config });
    },
    pageSize: listWindow.pageSize,
    canActOnIndex: listWindow.canActOnIndex,
    // The help of a read-only row is its reason, and a key or click selects the row it acts on.
    helpShows: (reason) => detailFits([reason], rect.innerWidth, detailRows - 1),
  });

  const actionable =
    selectedItem !== undefined &&
    listWindow.canActOnIndex(filtered, effectiveIndex) &&
    (selectedItem.kind !== 'setting' || selectedItem.def.lockedBy?.(config) === undefined);
  const actionHint = actionable ? hintFor(selectedItem) : '';
  const hintText = editingId
    ? formatKeyHints([CONFIRM_HINT, CANCEL_HINT])
    : [formatKeyHints([selectHint(filtered.length)]), actionHint, formatKeyHints([CLOSE_HINT])]
        .filter((part) => part !== '')
        .join(SOFT_SEP);

  const verdictLine =
    verdict === undefined ? null : <CrewVerdictLine verdict={verdict} width={rect.innerWidth} />;

  const helpLabel =
    selectedItem?.kind === 'crew'
      ? CREW_SEAT_LABELS[selectedItem.row.id]
      : selectedItem?.kind === 'fallback'
        ? `${CREW_SEAT_LABELS[selectedItem.row.id]} fallback`
        : selectedItem && (selectedItem.def.readLabel?.(config) ?? selectedItem.def.label);
  const detail =
    detailRows > 0 && selectedItem !== undefined && helpLabel !== undefined
      ? { label: helpLabel, text: helpOf(selectedItem), rows: detailRows }
      : undefined;

  const listBody = (
    <>
      <ListViewport
        highlightCursor
        barColumn="padding"
        width={rect.innerWidth}
        items={filtered}
        selectedIndex={effectiveIndex}
        getKey={(item) => item.key}
        rowBudget={listBudget}
        onRowActivate={activate}
        pinnedHead={listWindow.pinnedHead}
        section={listWindow.section}
        decorations={{
          hasAfter: listWindow.decorations.after,
          renderAfter: () => verdictLine,
        }}
        prepareItems={(width) => {
          const models = filtered.map((item) => {
            if (item.kind === 'crew') return crewRowModel(item.row, width, t);
            if (item.kind === 'fallback') return fallbackRowModel(item.row, width);
            const { def } = item;
            return settingRowModel({
              def,
              label: def.readLabel?.(config) ?? def.label,
              value: getValue(def),
              editBuffer: editingId === def.id ? editBuffer : undefined,
              detectedContextLength,
            });
          });
          const entries = planListEntries(models, { width });
          return (_item, { isCursor, globalIndex, inlineIndicator }) => (
            <ListEntry
              lines={entries.get(globalIndex) ?? []}
              selected={isCursor}
              width={width}
              inlineIndicator={inlineIndicator}
            />
          );
        }}
      />

      {filtered.length === 0 && <Text color={t.textDim}>No settings match filter</Text>}
    </>
  );

  return (
    <OverlayPanel
      title="Settings"
      hint={hintText}
      detail={detail}
      titleSpacing="tight"
      density={FORM_DENSITY}
    >
      <Box flexShrink={0}>
        <FilterInput filter={filter} />
      </Box>
      <Box height={1} flexShrink={1} />

      {listBody}

      {notice !== null && <Notice layout={notice} />}
    </OverlayPanel>
  );
}
