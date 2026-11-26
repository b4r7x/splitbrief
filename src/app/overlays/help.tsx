import { preparationStore } from '../../stores/navigation/preparation.js';
import { useState } from 'react';
import { useInput, useStdout } from 'ink';
import { overlayListRows } from '../../components/pickers/scroll-offset.js';
import { OverlayPanel } from '../../components/overlays/panel.js';
import { computeListDisplayWindow } from '../../components/pickers/scroll-window.js';
import type { ListLine } from '../../components/list-row/plan.js';
import { ListRows, planViewportRows } from '../../components/list-row/rows.js';
import { CLOSE_HINT, formatKeyHints, scrollHint } from '../../components/key-legend.js';
import { buildCommandItems } from '../../features/palette/sources.js';
import { getAvailableShortcutKey, getShortcutsForScreen } from '../../core/keybindings/registry.js';
import {
  resolveScrollKey,
  type ScrollLineKeyMode,
  scrollReach,
  stepForScrollAction,
} from '../../core/keybindings/scroll.js';
import { overlayRect, type OverlayDensity } from '../../core/navigation/overlay-rect.js';
import type { Screen } from '../../core/navigation/types.js';
import { plannerSupportsImages } from '../../engine/providers/capabilities.js';
import { COMMAND_CATEGORIES, COMMAND_CATEGORY_LABELS } from '../../core/runtime/commands/types.js';
import type { CommandGuardContext, RuntimeCommandDef } from '../../core/runtime/commands/types.js';
import { modelCacheStore } from '../../stores/discovery/model-cache/state.js';
import {
  isApplyUnfinishedAtRest,
  isOpenRunAtRest,
  routerStore,
} from '../../stores/navigation/router.js';
import { configStore } from '../../stores/project/config.js';
import { controlsStore } from '../../stores/ui/controls.js';
import { useTerminalKeyboardActive } from '../../stores/ui/terminal-output.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { useWorkflowDiffHint } from '../../features/workflow/layout/frame.js';
import { runViewStore } from '../../stores/workflow/run-view.js';
import { activeApply } from '../../engine/orchestrator/session-lifecycle/shutdown.js';

const PANEL_DENSITY: OverlayDensity = 'roomy';
// Below this budget a header costs more rows than it organises, so the 60x18 help keeps the
// category order but drops the labels (§Target frames).
const SECTION_HEADER_MIN_ROWS = 13;
const SHORTCUTS_SECTION = 'Keyboard shortcuts';
const LINE_KEYS: ScrollLineKeyMode = 'plain';

interface HelpRow {
  key: string;
  label: string;
  description: string;
  /** The argument grammar, a cell of its own so the row can drop it whole rather than cut it. */
  hint: string | null;
  shortcut: string | null;
  section: string;
}

interface HelpOverlayProps {
  currentScreen: Screen;
  commands: RuntimeCommandDef[];
}

export function HelpOverlay({ currentScreen, commands }: HelpOverlayProps) {
  const [offset, setOffset] = useState(0);
  const { stdout } = useStdout();
  const keyboardActive = useTerminalKeyboardActive(stdout);
  const cols = terminalSizeStore.use((s) => s.cols);
  const rows = terminalSizeStore.use((s) => s.rows);
  const inputMode = controlsStore.use((s) => s.inputMode);
  const config = configStore.use((s) => s.config);
  const phase = runViewStore.use((s) => s.phase);
  const openRunAtRest = routerStore.use(isOpenRunAtRest);
  const applyUnfinished = routerStore.use(isApplyUnfinishedAtRest);

  const guardContext: CommandGuardContext = {
    screen: currentScreen,
    phase,
    plannerSupportsImages: plannerSupportsImages(config, modelCacheStore),
    openRunAtRest,
    applyUnfinished,
    applying: activeApply() !== undefined,
  };
  const commandItems = buildCommandItems({
    commands,
    onRuntimeCommand: () => {},
    guardContext,
  });
  const hasPreparationDetails = preparationStore.use(
    (state) => state.kind === 'failed' || state.kind === 'blocked',
  );
  const hasTranscriptDetails = useWorkflowDiffHint();
  const shortcuts = getShortcutsForScreen(currentScreen, {
    inputMode,
    keyboardActive,
    preparationDetails: hasPreparationDetails,
  }).filter((shortcut) => shortcut.id !== 'toggle-diff' || hasTranscriptDetails);
  const shortcutContext = { screen: currentScreen, inputMode, keyboardActive };

  const helpRows: HelpRow[] = [
    ...COMMAND_CATEGORIES.flatMap((category) =>
      commandItems
        .filter((item) => item.category === category)
        .map((item) => ({
          key: `command:${item.label}`,
          label: item.label,
          description: item.description,
          hint: item.hint,
          shortcut: getAvailableShortcutKey(item.shortcutId, shortcutContext),
          section: COMMAND_CATEGORY_LABELS[category],
        })),
    ),
    ...shortcuts.map((shortcut) => ({
      key: `shortcut:${shortcut.id}`,
      label: shortcut.key,
      description: shortcut.description,
      hint: null,
      shortcut: null,
      section: SHORTCUTS_SECTION,
    })),
  ];

  const { innerRows, innerWidth } = overlayRect({ cols, rows, density: PANEL_DENSITY });
  const listBudget = overlayListRows(innerRows, 1);
  const section =
    listBudget >= SECTION_HEADER_MIN_ROWS ? (i: number) => helpRows[i]?.section ?? '' : undefined;
  const lines = planViewportRows(
    helpRows.map((row) => ({
      name: row.label,
      description: row.description,
      hint: row.hint,
      badge: row.shortcut,
      nameTruncate: row.section === SHORTCUTS_SECTION ? 'shortcut' : undefined,
      group: row.section === SHORTCUTS_SECTION ? 'shortcuts' : 'commands',
    })),
    innerWidth,
    listBudget,
    section,
  );

  const window = computeListDisplayWindow<ListLine>({
    items: lines,
    selectedIndex: -1,
    scrollOffset: offset,
    rowBudget: listBudget,
    ...(section && { section: { by: (line) => section(line.row) } }),
  });
  const pageStep = Math.max(1, listBudget - 2);
  const scroll = scrollHint(LINE_KEYS, scrollReach(window.scrollOffset, window.lastScrollOffset));

  useInput((input, key) => {
    const action = resolveScrollKey({ input, key, lineKeys: LINE_KEYS });
    if (action === null) return;
    setOffset((position) =>
      stepForScrollAction({
        action,
        position: Math.min(position, window.lastScrollOffset),
        page: pageStep,
        last: window.lastScrollOffset,
      }),
    );
  });

  return (
    <OverlayPanel
      title="Help · commands & shortcuts"
      hint={formatKeyHints([scroll, CLOSE_HINT].filter((hint) => hint !== undefined))}
      titleSpacing="tight"
      density={PANEL_DENSITY}
    >
      <ListRows
        lines={lines}
        selectedIndex={-1}
        window={window}
        focused={false}
        getKey={(i) => helpRows[i]?.key ?? ''}
        rowBudget={listBudget}
        width={innerWidth}
        showRemainingCount
        section={section}
      />
    </OverlayPanel>
  );
}
