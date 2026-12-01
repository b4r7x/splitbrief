import { Box } from 'ink';
import {
  layoutPanelNotice,
  PANEL_NOTICE_ROWS,
  PanelNotice,
  panelNoticeRows,
} from '../../../components/notice.js';
import {
  preparationHint,
  preparationNotice,
  type PreparationProblem,
} from '../../../components/preparation-problem.js';
import { OverlayPanel } from '../../../components/overlays/panel.js';
import { ListViewport } from '../../../components/pickers/list-viewport.js';
import { ThemeText as Text, useTheme } from '../../../components/theme.js';
import { crewRowKey } from '../../../core/crew/rows.js';
import { type OverlayDensity, overlayRect } from '../../../core/navigation/overlay-rect.js';
import { cliSignInStep } from '../../../core/readiness/cli-remediation.js';
import type { Config } from '../../../core/schemas/config.js';
import { SOFT_SEP } from '../../../core/separators.js';
import { useFilterableList } from '../../../hooks/use-filterable-list.js';
import { configStore } from '../../../stores/project/config.js';
import { feedbackStore } from '../../../stores/ui/feedback.js';
import { overlayStore, selectHasOverlay } from '../../../stores/ui/overlay.js';
import { terminalSizeStore } from '../../../stores/ui/terminal-size.js';
import { wrapPathAware } from '../../../utils/display-text/wrap.js';
import { crewActivate } from '../rows.js';
import { crewRowModel, CrewVerdictLine } from '../row-view.js';
import { useCrew } from '../use-rows.js';
import { ListEntry } from '../../../components/list-row/rows.js';
import { planListRows } from '../../../components/list-row/plan.js';
import { formatPickerStatusLabel } from '../../../core/readiness/cli-remediation.js';
import {
  CONTINUE_SECTION,
  crewKeysHint,
  planSetupList,
  sectionOf,
  type SetupItem,
} from './list-plan.js';
import { useSeatAvailability } from './use-seat-availability.js';

export const CREW_PANEL_DENSITY: OverlayDensity = 'wide';
/** The hint with the blank line above it. */
const HINT_ROWS = 2;
const TITLE = 'Set up your crew';
const NO_CONFIG_NOTE = 'No config. Setup saves .splitbrief/config.yaml.';

/** The lines of a note and the blank line under it. */
function noteRows(text: string): number {
  return text.split('\n').length + 1;
}

interface CrewStepProps {
  noConfig: boolean;
  /** A start that could not prepare: its notice stands under the list, its keys take the hint. */
  preparation?: PreparationProblem | null | undefined;
  note?: string | undefined;
  /** The preparation status while one runs; without one the panel names the focused row's keys. */
  status?: string | undefined;
  /** While the crew is being prepared the list takes no keys, so esc means cancel that attempt. */
  inert?: boolean;
  onContinue: (config: Config) => void;
  onExit: () => void;
}

export function CrewStep({
  noConfig,
  note,
  status,
  preparation,
  inert = false,
  onContinue,
  onExit,
}: CrewStepProps) {
  const t = useTheme();
  const config = configStore.useConfig();
  const { rows: crewRows, verdict, presets, signedOut } = useCrew();
  const { cols, rows: terminalRows } = terminalSizeStore.use((state) => state);
  const hasOverlay = overlayStore.use(selectHasOverlay);
  const feedback = feedbackStore.use((state) => state);
  const { seatStatuses, canContinue } = useSeatAvailability(config);

  const { innerWidth, innerRows } = overlayRect({
    cols,
    rows: terminalRows,
    density: CREW_PANEL_DENSITY,
  });
  const seatLines = (width: number) =>
    planListRows(
      crewRows.map((row) =>
        crewRowModel(
          row,
          width,
          t,
          formatPickerStatusLabel({ state: seatStatuses.get(row.id) ?? 'ready' }),
        ),
      ),
      { width },
    );
  const title = wrapPathAware(TITLE, innerWidth);
  // One sentence names the signed-out tools and their step, so the ready-made crews keep their rows.
  const signIn =
    signedOut.length === 0
      ? undefined
      : wrapPathAware(cliSignInStep(signedOut.join(', '), 'setup'), innerWidth);
  const signInRows = signIn === undefined ? 0 : signIn.split('\n').length;
  const noConfigNote = noConfig ? wrapPathAware(NO_CONFIG_NOTE, innerWidth) : undefined;
  const standingNotice = preparation ? preparationNotice(preparation) : undefined;
  const layoutUnder = (notesRows: number) => {
    const listRoom = innerRows - noteRows(title) - HINT_ROWS - notesRows - signInRows;
    // The notice takes only the rows the seat lines and Continue leave, past the blank row above
    // it: the list keeps a row for each of them.
    const notice = layoutPanelNotice(
      feedback.message === null && standingNotice ? standingNotice : feedback,
      {
        width: innerWidth,
        maxRows: standingNotice
          ? PANEL_NOTICE_ROWS
          : Math.min(PANEL_NOTICE_ROWS, listRoom - (seatLines(innerWidth).length + 1) - 1),
      },
    );
    return { notice, budget: listRoom - panelNoticeRows(notice) };
  };
  const listInput = { seatLines, verdict, presets, signIn: signIn !== undefined, innerWidth };
  // A note keeps its rows only while the whole list fits under it, so it never pushes a seat or
  // Continue out of view. The No config note gives way first.
  const fitsUnder = (notesRows: number) =>
    planSetupList({
      ...listInput,
      focusedPresetId: undefined,
      budget: layoutUnder(notesRows).budget,
    }).fits;
  const keptNoteRows = note !== undefined && fitsUnder(noteRows(note)) ? noteRows(note) : 0;
  const keepNoConfig =
    noConfigNote !== undefined && fitsUnder(keptNoteRows + noteRows(noConfigNote));
  const { notice, budget } = layoutUnder(
    keptNoteRows + (keepNoConfig ? noteRows(noConfigNote) : 0),
  );
  const items: SetupItem[] = [
    ...presets.map((preset): SetupItem => ({ kind: 'preset', preset, key: `preset:${preset.id}` })),
    ...crewRows.map((row): SetupItem => ({ kind: 'crew', row, key: crewRowKey(row) })),
    { kind: 'continue', key: 'continue' },
  ];
  const list = useFilterableList<SetupItem>({
    items,
    getKey: (item) => item.key,
    filterFn: () => true,
    shouldAppendChar: () => false,
    customKeys: (_input, key) => key.backspace || key.delete,
    initialKey: 'seat:plan',
    isActive: !hasOverlay && !inert,
    pageSize: budget,
    onClose: onExit,
    onSelect: (item) => {
      if (item.kind === 'continue') {
        onContinue(config);
        return;
      }
      if (item.kind === 'preset' && item.preset.notReady.length > 0) return;
      crewActivate({ target: item, config });
    },
  });
  const focusedItem = list.filtered[list.selectedIndex];
  const {
    layout,
    presetPlan,
    seatLines: seats,
    showHeaders,
    showGaps,
  } = planSetupList({
    ...listInput,
    focusedPresetId: focusedItem?.kind === 'preset' ? focusedItem.preset.id : undefined,
    budget,
  });
  const presetEntries = Map.groupBy(presetPlan.lines, (line) => line.row);
  const seatEntries = Map.groupBy(seats, (line) => line.row);
  const listBudget = budget - presetPlan.spareRows;

  const keys =
    focusedItem?.kind === 'continue' && !canContinue
      ? 'change unavailable seats'
      : crewKeysHint(focusedItem);
  const hint = preparation
    ? preparationHint(
        preparation,
        innerWidth,
        'setup',
        feedback.message === null && (notice?.omittedRows ?? 0) > 0,
      )
    : (status ?? `↑↓ select${SOFT_SEP}${keys}${SOFT_SEP}esc quit`);

  return (
    <OverlayPanel title={title} density={CREW_PANEL_DENSITY} hint={hint}>
      {keepNoConfig && (
        <Box marginBottom={1}>
          <Text color={t.textDim}>{noConfigNote}</Text>
        </Box>
      )}
      {keptNoteRows > 0 && (
        <Box marginBottom={1}>
          <Text color={t.textDim} wrap="truncate-end">
            {note}
          </Text>
        </Box>
      )}
      {signIn !== undefined && (
        <Box marginBottom={showGaps ? 1 : 0}>
          <Text color={t.warning}>{signIn}</Text>
        </Box>
      )}
      <ListViewport
        highlightCursor
        barColumn="padding"
        width={innerWidth}
        items={list.filtered}
        selectedIndex={list.selectedIndex}
        getKey={(item) => item.key}
        itemHeight={(item, index) =>
          item.kind === 'preset'
            ? (presetEntries.get(index)?.length ?? 1)
            : item.kind === 'crew'
              ? (seatEntries.get(index - presets.length)?.length ?? 1)
              : 1
        }
        rowBudget={listBudget}
        section={{
          by: sectionOf,
          gapBetweenSections: showGaps,
          headerFor: (label) => showHeaders && label !== CONTINUE_SECTION,
        }}
        decorations={{
          hasAfter: (item, index) =>
            layout.verdict && item.kind === 'crew' && list.filtered[index + 1]?.kind !== 'crew',
          renderAfter: (_item, ctx) =>
            verdict === undefined ? null : (
              <CrewVerdictLine verdict={verdict} width={ctx.contentWidth} />
            ),
        }}
        prepareItems={(width) => {
          const name = 'Continue' + (canContinue ? '' : SOFT_SEP + 'choose ready seats');
          const active = focusedItem?.kind === 'continue' && canContinue;
          const continueLines = planListRows(
            [
              {
                name,
                nameParts: [{ text: name, color: active ? t.accent : t.textDim, bold: active }],
              },
            ],
            { width },
          );
          return (item, { globalIndex, isCursor, clippedRows, inlineIndicator }) => (
            <ListEntry
              lines={
                item.kind === 'preset'
                  ? (presetEntries.get(globalIndex) ?? [])
                  : item.kind === 'crew'
                    ? (seatEntries.get(globalIndex - presets.length) ?? [])
                    : continueLines
              }
              selected={isCursor}
              clippedRows={clippedRows}
              inlineIndicator={inlineIndicator}
              width={width}
            />
          );
        }}
      />
      {presetPlan.spareRows > 0 && <Box height={presetPlan.spareRows} />}
      {notice !== null && <PanelNotice notice={notice} />}
    </OverlayPanel>
  );
}
