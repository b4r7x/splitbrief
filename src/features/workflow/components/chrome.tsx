import { useEffect, type ComponentProps, type ReactNode } from 'react';
import type { DraftSubmission } from '../../../core/composer/submission.js';
import { Box, useInput } from 'ink';
import type { RuntimeCommandDef } from '../../../core/runtime/commands/types.js';
import type { InputMode } from '../../../core/navigation/types.js';
import { Composer } from '../../../components/composer/view.js';
import type { ComposerEditor } from '../../../components/composer/use-editor.js';
import type { ComposerInputProps } from '../../../components/composer/use-input-rows.js';
import { Header } from './header.js';
import { FeedbackRow } from './feedback-row.js';
import { InputFooter } from './input-footer.js';
import { Divider } from '../../../components/divider.js';
import { terminalSizeStore } from '../../../stores/ui/terminal-size.js';
import { queuePlaceholder, type ComposerBoxHintOverride } from '../input-hints.js';
import type { RailStageState } from '../../../core/phases/rail.js';
import type { SeatLineSpan } from '../../../core/crew/seat-line/collapse.js';
import { getChromeContentWidth, WORKFLOW_GUTTER_X, type RailForm } from '../layout/chrome-rows.js';
import type { readClipboardImage as readSystemClipboardImage } from '../../../core/attachments/clipboard-image.js';
import type { listProjectFiles as listFiles } from '../../../lib/fs/listing.js';
import { lifecycleStore } from '../../../stores/workflow/lifecycle/state.js';
import { runViewStore } from '../../../stores/workflow/run-view.js';
import { stopStore } from '../../../stores/workflow/stop.js';
import { requestSteer } from '../run-requests/stop-resume.js';
import { composerDraftStore } from '../../../stores/ui/composer-draft.js';
import { feedbackStore } from '../../../stores/ui/feedback.js';
import { overlayStore } from '../../../stores/ui/overlay.js';
import { settleSlashHandoff, startSlashHandoff } from '../slash-handoff.js';
import type { NoticeLayout } from '../../../components/notice.js';

export function WorkflowHeader({
  scrollAboveLabel = '',
  selected,
  railForm,
  buildBlockShown,
  stages,
  seatLine,
  crewRows,
  children,
}: {
  scrollAboveLabel?: string;
  selected?: ComponentProps<typeof Header>['selected'];
  railForm?: RailForm | undefined;
  buildBlockShown?: boolean | undefined;
  /** A run at rest names its own stages and the crew that actually ran it. */
  stages?: readonly RailStageState[] | undefined;
  seatLine?: readonly SeatLineSpan[] | undefined;
  crewRows: readonly (readonly SeatLineSpan[])[];
  /** Chrome rows that belong above the divider, so the body starts at one boundary. */
  children?: ReactNode;
}) {
  const cols = terminalSizeStore.use((s) => s.cols);
  // The rail row and the build block sit inside the gutter; the divider under them bleeds edge to
  // edge.
  return (
    <Box flexDirection="column" width="100%">
      <Box flexDirection="column" paddingX={WORKFLOW_GUTTER_X}>
        <Header
          selected={selected}
          railForm={railForm}
          crewRows={crewRows}
          buildBlockShown={buildBlockShown}
          {...(stages !== undefined && { stages })}
          {...(seatLine !== undefined && { seatLine })}
        />
        {children}
      </Box>
      <Divider width={cols} label={scrollAboveLabel} tone="textDim" />
    </Box>
  );
}

/**
 * The composer's box on the run screen. The screen counts the box's rows from these values before
 * it lays out its body, and the footer paints the box from them.
 */
export function useWorkflowComposerInput({
  mode,
  inputHint,
  compactInput = false,
  disabled,
  menuFocused = false,
  questionPanelFocused = false,
  keepPlaceholderWhileFocused,
  boxHintOverride,
}: {
  mode: InputMode;
  inputHint: string;
  compactInput?: boolean | undefined;
  disabled: boolean;
  menuFocused?: boolean | undefined;
  questionPanelFocused?: boolean | undefined;
  keepPlaceholderWhileFocused?: boolean | undefined;
  boxHintOverride?: ComposerBoxHintOverride | undefined;
}): { input: ComposerInputProps; maxRows: number } {
  const cols = terminalSizeStore.use((s) => s.cols);
  const phase = runViewStore.use((state) => state.phase);
  const running = lifecycleStore.use((state) => state.status === 'running');
  const steerableSeat = lifecycleStore.use((state) => state.steerableCall?.seat ?? null);
  const reader = runViewStore.use((state) => state.messageReader);
  const stopping = stopStore.use((state) => state.intent !== 'none');
  const parked = stopStore.use((state) => state.phase === 'parked');
  const stopSheetOpen = overlayStore.use((state) => state.active === 'stop-sheet');
  const compactRows = parked && stopSheetOpen ? 2 : 1;
  const placeholder = queuePlaceholder({
    phase,
    inputMode: mode,
    running,
    stopping,
    reader,
    steerableSeat,
  });
  return {
    input: {
      mode,
      // The width the composer box actually renders at — the terminal inside the gutter — so the
      // input's own wrap math budgets the same cells the box paints.
      width: getChromeContentWidth(cols),
      hint: inputHint === '' ? (placeholder ?? '') : inputHint,
      disabled: disabled || menuFocused || questionPanelFocused,
      keepPlaceholderWhileFocused,
      inputPaddingX: 1,
      boxHints: { keys: boxHintOverride?.keys ?? '' },
    },
    maxRows: compactInput ? compactRows : 6,
  };
}

export function WorkflowFooter({
  editor,
  inputRows,
  handleInput,
  onEmptySubmit,
  submitKeepsDraft = false,
  emptyAnswerNotice,
  onRuntimeCommand,
  commands,
  mode,
  inputHint,
  feedbackHint,
  notice,
  panelOwnsLegend = false,
  feedbackDetailsHint,
  preparationNoticeCut,
  boxHintOverride,
  commandsOnly,
  byline,
  disabled,
  compactInput = false,
  beforeComposer,
  onEditShortcut,
  onReviewBoundaryNavigate,
  onReviewInteraction,
  questionEpoch,
  waitingForUser = false,
  buildBlockShown = false,
  menuFocused = false,
  onToggleMenu,
  panelHoldsKeys = false,
  keepPlaceholderWhileFocused,
  questionPanelFocused = false,
  onReturnToQuestion,
  readClipboardImage,
  listProjectFiles,
}: {
  /** The screen's editor of the draft, from `useComposerEditor`. */
  editor: ComposerEditor;
  /** The input rows the screen laid its body out around, from `useComposerInputRows`. */
  inputRows: number;
  handleInput: (submission: Extract<DraftSubmission, { ok: true }>) => void;
  onEmptySubmit?: (() => void) | undefined;
  submitKeepsDraft?: boolean | undefined;
  emptyAnswerNotice?: string | undefined;
  onRuntimeCommand: (command: string) => void;
  commands: RuntimeCommandDef[];
  mode: InputMode;
  inputHint: string;
  feedbackHint?: string | undefined;
  notice?: NoticeLayout | null | undefined;
  panelOwnsLegend?: boolean;
  feedbackDetailsHint?: string | null | undefined;
  preparationNoticeCut?: boolean | undefined;
  boxHintOverride?: ComposerBoxHintOverride | undefined;
  /** A stopped run that cannot be resumed has nothing to take but commands. */
  commandsOnly?: boolean | undefined;
  /** The byline of a run at rest, which has no live status to derive one from. */
  byline?: Parameters<typeof InputFooter>[0]['byline'];
  disabled: boolean;
  compactInput?: boolean | undefined;
  beforeComposer?: ReactNode;
  onEditShortcut?: (() => void) | undefined;
  onReviewBoundaryNavigate?: ((direction: 'up' | 'down') => boolean | undefined) | undefined;
  onReviewInteraction?: (() => void) | undefined;
  questionEpoch?: number | undefined;
  waitingForUser?: boolean | undefined;
  /** The build block is on screen above the body, and its freshness line states the silence. */
  buildBlockShown?: boolean | undefined;
  questionPanelFocused?: boolean | undefined;
  onReturnToQuestion?: (() => void) | undefined;
  menuFocused?: boolean | undefined;
  onToggleMenu?: (() => void) | undefined;
  /** A panel holds the keys; a typed slash still goes to the composer as a command. */
  panelHoldsKeys?: boolean | undefined;
  /** The placeholder names what the composer takes on either side of the menu toggle, so focus keeps it. */
  keepPlaceholderWhileFocused?: boolean | undefined;
  readClipboardImage?: typeof readSystemClipboardImage | undefined;
  listProjectFiles?: typeof listFiles | undefined;
}) {
  const composer = useWorkflowComposerInput({
    mode,
    inputHint,
    compactInput,
    disabled,
    menuFocused,
    questionPanelFocused,
    keepPlaceholderWhileFocused,
    boxHintOverride,
  });
  // A slash typed while a panel holds the keys is a command: the composer takes the whole read, so
  // a pasted `/settings` arrives in one piece, and the screen moves the keys to it.
  useInput((input) => {
    if (!panelHoldsKeys || !input.startsWith('/')) return;
    startSlashHandoff();
    composerDraftStore.requestCommand(input);
  });
  useEffect(() => {
    settleSlashHandoff();
  });
  const footer = (
    <Box flexDirection="column" paddingX={WORKFLOW_GUTTER_X}>
      <FeedbackRow
        notice={notice}
        keyHint={feedbackHint ?? undefined}
        inputHint={inputHint}
        panelOwnsLegend={panelOwnsLegend}
      />
      {beforeComposer}
      <Composer
        {...composer.input}
        editor={editor}
        inputRows={inputRows}
        onSubmit={handleInput}
        submitKeepsDraft={submitKeepsDraft}
        onSendNow={(submission) => {
          const refusal = requestSteer(submission.message);
          if (refusal !== undefined) feedbackStore.setWarning(refusal);
          return refusal === undefined;
        }}
        readClipboardImage={readClipboardImage}
        listProjectFiles={listProjectFiles}
        onEmptySubmit={onEmptySubmit}
        emptyAnswerNotice={emptyAnswerNotice}
        onRuntimeCommand={onRuntimeCommand}
        commands={commands}
        commandsOnly={commandsOnly}
        currentScreen="workflow"
        {...((onReturnToQuestion ?? onToggleMenu) !== undefined
          ? { onTab: onReturnToQuestion ?? onToggleMenu }
          : {})}
        questionEpoch={questionEpoch}
        {...(onEditShortcut ? { onEditShortcut } : {})}
        {...(onReviewBoundaryNavigate ? { onReviewBoundaryNavigate } : {})}
        {...(onReviewInteraction ? { onReviewInteraction } : {})}
      />
      <InputFooter
        waiting={waitingForUser}
        feedbackDetailsHint={feedbackDetailsHint}
        preparationNoticeCut={preparationNoticeCut}
        buildBlockShown={buildBlockShown}
        {...(byline !== undefined && { byline })}
      />
    </Box>
  );
  return footer;
}
