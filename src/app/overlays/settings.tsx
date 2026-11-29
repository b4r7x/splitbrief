import { useEffect } from 'react';
import { ThemeText as Text, useTheme } from '../../components/theme.js';
import { Box } from 'ink';
import { OverlayPanel } from '../../components/overlays/panel.js';
import { configStore } from '../../stores/project/config.js';
import { detectionStore } from '../../stores/discovery/detection.js';
import { overlayStore } from '../../stores/ui/overlay.js';
import { feedbackStore } from '../../stores/ui/feedback.js';
import { overlayListRows } from '../../components/pickers/scroll-offset.js';
import { ListViewport } from '../../components/pickers/list-viewport.js';
import { SETTINGS_DEFS } from '../../core/settings/catalog.js';
import { buildSettingsItems, type SettingsItem } from '../../features/settings/items.js';
import { helpTextRows, settingsHelpLines } from '../../features/settings/help.js';
import { settingsListWindow } from '../../features/settings/list-window.js';
import { settingRowModel } from '../../features/settings/components/setting-row.js';
import { HelpBlock } from '../../features/settings/components/help-block.js';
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

const DESCRIPTION_MIN_TERMINAL_ROWS = 19;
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
  const showDescription = rows >= DESCRIPTION_MIN_TERMINAL_ROWS;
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
  function layoutFor(item: SettingsItem | undefined) {
    const helpLines =
      showDescription && item ? helpTextRows(settingsHelpLines(item, config), rect.innerWidth) : [];
    const detailRows = helpLines.length > 0 ? 1 + helpLines.length : 0;
    const listBudget = overlayListRows(
      rect.innerRows,
      HEADER_ROWS,
      detailRows + (notice?.height ?? 0),
    );
    const layout = planSeatBlock({
      rows: crewRows,
      verdict,
      innerWidth: rect.innerWidth,
      rowBudget: listBudget - CREW_BLOCK_RESERVED_ROWS,
    });
    const listWindow = settingsListWindow({
      items,
      rowBudget: listBudget,
      verdict: layout.verdict,
    });
    return { listBudget, listWindow, helpLines };
  }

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
    pageSize: (ctx) => layoutFor(ctx.filtered[ctx.selectedIndex]).listWindow.pageSize(ctx),
    canActOnIndex: (list, index) => layoutFor(list[index]).listWindow.canActOnIndex(list, index),
    showDescription,
  });

  const { listBudget, listWindow, helpLines } = layoutFor(selectedItem);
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
          return (_item, { isCursor, globalIndex }) => (
            <ListEntry lines={entries.get(globalIndex) ?? []} selected={isCursor} width={width} />
          );
        }}
      />

      {filtered.length === 0 && <Text color={t.textDim}>No settings match filter</Text>}
    </>
  );

  return (
    <OverlayPanel title="Settings" hint={hintText} titleSpacing="tight" density={FORM_DENSITY}>
      <Box flexShrink={0}>
        <FilterInput filter={filter} />
      </Box>
      <Box height={1} flexShrink={1} />

      {listBody}

      {helpLines.length > 0 && helpLabel && (
        <>
          <Box height={1} flexShrink={1} />
          <HelpBlock label={helpLabel} lines={helpLines} width={rect.innerWidth} />
        </>
      )}

      {notice !== null && <Notice layout={notice} />}
    </OverlayPanel>
  );
}
