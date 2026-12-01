import { ThemeText as Text, useTheme } from '../theme.js';
import { useEffect, useLayoutEffect } from 'react';
import { Box, type Key, useStdout } from 'ink';
import { MultilineInput } from '../input/field.js';
import type { InputEdit } from '../input/atoms.js';
import { useCommandCompletion } from './completion/command/hook.js';
import { useReferenceCompletion } from './completion/reference/hook.js';
import { CompletionOverlay } from './completion/overlay.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { useTerminalKeyboardActive } from '../../stores/ui/terminal-output.js';
import { inputHistoryStore } from '../../stores/ui/input-history.js';
import { completionStore } from '../../stores/ui/completion.js';
import { feedbackStore } from '../../stores/ui/feedback.js';
import { configStore } from '../../stores/project/config.js';
import { useStores } from '../../stores/use-many.js';
import type { Screen } from '../../core/navigation/types.js';
import type { RuntimeCommandDef } from '../../core/runtime/commands/types.js';
import { useHistory } from './use-history.js';
import { createDraftDocument, draftLength } from '../../core/composer/document.js';
import type { DraftSubmission } from '../../core/composer/submission.js';
import { borderStyleFor, glyph } from '../../lib/glyphs.js';
import { deriveHomeHintLine, layoutHomeNotice } from './home-hint.js';
import { promptColorForMode } from './prompt-mode.js';
import { HomeHintRow } from './home-hint-row.js';
import type { NoticeMessage } from '../notice.js';
import { legendSegments } from '../key-legend.js';
import { preparationHintSegments, type PreparationProblem } from '../preparation-problem.js';
import { useFeedbackDetailsKey } from '../../hooks/use-feedback-details-key.js';
import { useProjectFiles } from './use-project-files.js';
import { sessionDraftOwner, type ComposerEditor } from './use-editor.js';
import { useComposerInputFrame, type ComposerInputProps } from './use-input-rows.js';
import { useReviewKeys } from './use-review-keys.js';
import { useDraftSync } from './use-draft-sync.js';
import { useAttachImage } from './use-attach-image.js';
import { useImagePaste } from './use-image-paste.js';
import { useSend } from './use-send.js';
import { COMMANDS_ONLY_NOTICE, gateComposerKey } from './key-gate.js';
import { lifecycleStore } from '../../stores/workflow/lifecycle/state.js';
import { composerLiveStore } from '../../stores/ui/composer-live.js';
import { composerDraftStore } from '../../stores/ui/composer-draft.js';
import { stopStore } from '../../stores/workflow/stop.js';
import { readClipboardImage as readSystemClipboardImage } from '../../core/attachments/clipboard-image.js';
import { routerStore } from '../../stores/navigation/router.js';
import type { listProjectFiles } from '../../lib/fs/listing.js';

interface ComposerProps extends ComposerInputProps {
  /** The screen's editor of the draft; its owner starts the composer again. */
  editor: ComposerEditor;
  /** The input rows the screen laid its body out around, from `useComposerInputRows`. */
  inputRows: number;
  onSubmit?: ((submission: Extract<DraftSubmission, { ok: true }>) => void) | undefined;
  onSendNow?: ((submission: Extract<DraftSubmission, { ok: true }>) => boolean) | undefined;
  onRuntimeCommand: (command: string) => void;
  commands: RuntimeCommandDef[];
  currentScreen: Screen;
  submitKeepsDraft?: boolean;
  /** A record of a finished run takes commands, not work: plain text is refused, not queued. */
  commandsOnly?: boolean | undefined;
  promptGlyph?: string | undefined;
  homeHint?: string | undefined;
  /** What the screen is waiting on. It takes the reserved row for as long as it lasts. */
  homeStatus?: string | undefined;
  /** Dim words that take the hint line while no notice stands. */
  homeNotice?: string | undefined;
  /** A notice that stands until its state changes; feedback shows over it while it lasts. */
  homeStandingNotice?: NoticeMessage | undefined;
  /** A start that could not prepare: its notice stands over the others, its keys take the line. */
  homePreparation?: PreparationProblem | undefined;
  onEmptySubmit?: (() => void) | undefined;
  /** A question mode whose empty answer means nothing refuses it here and keeps the focus. */
  emptyAnswerNotice?: string | undefined;
  onTab?: (() => void) | undefined;
  onEditShortcut?: (() => void) | undefined;
  onReviewBoundaryNavigate?: ((direction: 'up' | 'down') => boolean | undefined) | undefined;
  onReviewInteraction?: (() => void) | undefined;
  questionEpoch?: number | undefined;
  readClipboardImage?: typeof readSystemClipboardImage | undefined;
  listProjectFiles?: typeof listProjectFiles | undefined;
  /** Home lays its body out around the home row and its message rows, which the composer reports. */
  onHintRowsChange?: ((rows: number) => void) | undefined;
}

export function Composer(props: ComposerProps) {
  return <ComposerInput key={props.editor.key} {...props} />;
}

function ComposerInput({
  editor,
  inputRows,
  onSubmit,
  onSendNow,
  onRuntimeCommand,
  commands,
  mode,
  currentScreen,
  disabled,
  submitKeepsDraft,
  commandsOnly,
  promptGlyph,
  homeHint,
  homeStatus,
  homeNotice,
  homeStandingNotice,
  homePreparation,
  onEmptySubmit,
  emptyAnswerNotice,
  onTab,
  onEditShortcut,
  onReviewBoundaryNavigate,
  onReviewInteraction,
  questionEpoch,
  readClipboardImage = readSystemClipboardImage,
  listProjectFiles,
  onHintRowsChange,
  ...inputProps
}: ComposerProps) {
  const theme = useTheme();
  const { stdout } = useStdout();
  const keyboardActive = useTerminalKeyboardActive(stdout);
  const shortcutContext = { screen: currentScreen, inputMode: mode, keyboardActive };
  const rows = terminalSizeStore.use((state) => state.rows);
  const [{ projectDir, config }] = useStores(configStore);
  const [feedback] = useStores(feedbackStore);
  const frame = useComposerInputFrame({ mode, disabled, ...inputProps });
  const { document, view, sessionRef } = editor;
  // The held draft is back in the box: the lists stay closed over it until an edit.
  const holdIfBack = (back: boolean) => {
    if (back) holdMenus();
    return back;
  };
  const {
    inputEpoch,
    bumpEpoch,
    handleBoundaryNavigate,
    resetHistory,
    noteEdit,
    holdMenus,
    menusHeld,
  } = useHistory({
    disabled,
    document,
    setDocument: (next) => holdIfBack(editor.replaceDocument(next)),
    currentScreen,
  });

  const handleChange = (_value: string, edit: InputEdit) => {
    onReviewInteraction?.();
    const { back, range, inserted } = editor.applyEdit(edit);
    imagePaste.followEdit(range, inserted);
    if (holdIfBack(back)) bumpEpoch();
    // Last, so the lists open over a draft that this edit brought back, as after any edit.
    noteEdit();
  };
  const setText = (next: string) => {
    imagePaste.cancel();
    noteEdit();
    if (holdIfBack(editor.setText(next))) bumpEpoch();
  };
  const { clearDraft } = useDraftSync({
    mode,
    questionEpoch,
    inputEpoch,
    actions: {
      setDocument: (next) => holdIfBack(editor.replaceDocument(next)),
      holdDocument: (front) => holdIfBack(editor.holdDocument(front)),
      prependDocument: (front) => holdIfBack(editor.prependDocument(front)),
      insertImage: editor.insertImage,
      resetHistory,
      holdMenus,
      bumpEpoch,
    },
  });
  const projectFiles = useProjectFiles(projectDir, listProjectFiles);

  // The one exit of a command, typed or run from the list; `send` is the one exit of a text.
  const runCommand = (line: string): void => {
    inputHistoryStore.pushDocumentSubmission(createDraftDocument(line), { currentScreen });
    onRuntimeCommand(line);
  };

  // A command runs from an answer too, so its list opens there.
  const command = useCommandCompletion({
    commands,
    shortcutContext,
    value: mode === 'review' ? '' : view.text,
    setValue: setText,
    onRuntimeCommand: runCommand,
    disabled,
    suppressed: menusHeld,
  });

  const reference = useReferenceCompletion({
    files: projectFiles,
    value: mode === 'normal' ? view.text : '',
    setValue: setText,
    disabled,
    suppressed: menusHeld,
  });

  const showCommandSuggestions = command.showSuggestions;
  const showReferenceSuggestions = reference.showSuggestions && !showCommandSuggestions;
  const completionOpen = showCommandSuggestions || showReferenceSuggestions;
  const acceptCompletion = showCommandSuggestions
    ? command.acceptReturn
    : showReferenceSuggestions
      ? reference.acceptReturn
      : undefined;

  const { supportsImages, canAttachImage, handleFileDrop } = useAttachImage({
    config,
    projectDir,
    currentCaret: editor.currentCaret,
    onReviewInteraction,
    noteEdit,
    insertImage: editor.insertImage,
    bumpEpoch,
  });

  const insertPastedText = (text: string, at: number): number => {
    noteEdit();
    const length = editor.insertText(text, at);
    bumpEpoch();
    return length;
  };

  const imagePaste = useImagePaste({
    readClipboardImage,
    inputEpoch,
    mode,
    questionEpoch,
    disabled,
    commandsOnly,
    currentCaret: editor.currentCaret,
    canAttachImage,
    attachImage: handleFileDrop,
    insertText: insertPastedText,
  });

  const lifecycleRunning = lifecycleStore.use((state) => state.status === 'running');
  const parked = stopStore.use((state) => state.phase === 'parked');
  const runActive = lifecycleRunning || parked;
  const { submit, sendNow } = useSend({
    projectDir,
    supportsImages,
    shortcutContext,
    runActive,
    document,
    commandsOnly,
    submitKeepsDraft,
    emptyAnswerNotice,
    completionOpen,
    onSubmit,
    onSendNow,
    onEmptySubmit,
    refuseSubmit: imagePaste.refuseSubmit,
    clearDraft,
    runCommand,
  });

  const textDraftEmpty = draftLength(document) === 0;

  const reviewCommenting = useReviewKeys({ mode, disabled, draftEmpty: textDraftEmpty });

  const isEditShortcut = (input: string, key: Key): boolean =>
    mode === 'review' && key.ctrl && input === 'e';

  const handleInputBoundaryNavigate = (direction: 'up' | 'down') => {
    if (showCommandSuggestions || showReferenceSuggestions) return;
    if (mode !== 'normal') {
      if (mode === 'review' && !reviewCommenting) onReviewBoundaryNavigate?.(direction);
      return;
    }
    handleBoundaryNavigate(direction);
  };

  const reserveHomeHint = currentScreen === 'home';
  const homeActive =
    reserveHomeHint &&
    homeHint !== undefined &&
    !showCommandSuggestions &&
    !showReferenceSuggestions;
  // Feedback shows over a standing notice while it lasts; then the standing notice comes back.
  const notice = homeActive
    ? layoutHomeNotice(feedback, homeStandingNotice, homePreparation ?? null, frame.boxWidth)
    : null;
  useFeedbackDetailsKey(notice?.details, homeActive);
  // An affordance never rides a status, so the drop invitation stands down while one shows.
  const homeHintLine = deriveHomeHintLine({
    active: homeActive,
    homeHint,
    status: homeStatus,
    notice: homePreparation
      ? preparationHintSegments(homePreparation, 'composer', {
          noticeCut: feedback.message === null && (notice?.layout.omittedRows ?? 0) > 0,
        })
      : homeNotice === undefined
        ? undefined
        : legendSegments(homeNotice),
    noticeShown: notice !== null,
    details: notice?.details ? `${notice.details.key}+d details` : undefined,
    width: frame.boxWidth,
    dropEnabled: homeStatus === undefined && !disabled && supportsImages && commandsOnly !== true,
  });
  const hintRows = Math.max(1, (notice?.layout.height ?? 0) + (homeHintLine === null ? 0 : 1));

  useEffect(() => {
    onHintRowsChange?.(hintRows);
  }, [hintRows, onHintRowsChange]);

  // The app-level esc ladder decides between the stop sheet and a protected draft, and it reads
  // keys outside this component, so what is typed here has to be published. It is a layout
  // effect so that a panel opening in the same commit reads this draft and not the last screen's.
  useLayoutEffect(() => {
    composerLiveStore.setDraft(document);
  }, [document]);

  useLayoutEffect(() => {
    if (disabled || (currentScreen !== 'home' && sessionRef === null)) return;
    return composerDraftStore.bindOwnedClear(() => {
      const route = routerStore.get();
      if (route.screen !== currentScreen) return false;
      if (route.screen === 'home') {
        if (configStore.get().projectDir !== projectDir) return false;
      } else {
        const owner = sessionDraftOwner(route);
        if (
          owner === null ||
          sessionRef === null ||
          owner.sessionId !== sessionRef.sessionId ||
          owner.projectDir !== sessionRef.projectDir
        )
          return false;
      }
      imagePaste.cancel();
      clearDraft();
      // Clearing a prefilled command brings back the held draft. Discard that draft too.
      if (draftLength(editor.keptDocument()) > 0) clearDraft();
      return true;
    });
  });

  useEffect(() => {
    completionStore.setOpen(completionOpen);
    return () => completionStore.setOpen(false);
  }, [completionOpen]);

  return (
    <Box flexDirection="column" width="100%" flexShrink={0} overflow="visible">
      {reserveHomeHint && (
        <HomeHintRow height={hintRows} notice={notice?.layout ?? null} hintLine={homeHintLine} />
      )}
      <Box flexDirection="column" width="100%" overflow="visible">
        <Box
          borderStyle={borderStyleFor('round')}
          borderColor={!disabled ? theme.accent : theme.border}
          paddingX={frame.paddingX}
          width="100%"
          minHeight={3}
          flexShrink={0}
        >
          <Text color={promptColorForMode(mode, theme)}>
            {`${promptGlyph ?? glyph('prompt')} `}
          </Text>
          <Box flexGrow={1} flexBasis={0} overflow="hidden">
            <MultilineInput
              resetKey={`${command.inputKey}:${reference.inputKey}:${inputEpoch}`}
              value={view.text}
              atoms={view.atoms}
              cursorIndex={editor.caret}
              onCursorChange={editor.setCaret}
              onChange={handleChange}
              onSubmit={acceptCompletion ?? submit}
              onPaste={(text) => {
                if (!supportsImages || commandsOnly === true) return false;
                imagePaste.enqueue(editor.currentCaret(), text);
                return true;
              }}
              {...(commandsOnly === true ? {} : { onFileDrop: handleFileDrop })}
              columns={frame.columns}
              focus={frame.focus}
              shouldHandleInput={(input, key) => {
                const action = gateComposerKey(input, key, {
                  mode,
                  hasSendNow: onSendNow !== undefined,
                  runActive,
                  hasTab: onTab !== undefined,
                  completionOpen,
                });
                if (action === 'send-now') (acceptCompletion ?? sendNow)();
                else if (action === 'tab') onTab?.();
                else if (action === 'paste-image') imagePaste.pasteImage();
                return action === 'input';
              }}
              shouldStart={
                commandsOnly
                  ? (text) => {
                      if (text.startsWith('/')) return true;
                      feedbackStore.setInfo(COMMANDS_ONLY_NOTICE);
                      return false;
                    }
                  : undefined
              }
              placeholder={frame.placeholder}
              keepPlaceholderWhileFocused={frame.keepPlaceholderWhileFocused}
              rows={inputRows}
              maxRows={inputRows}
              keyBindings={{
                submitOnEnter: true,
                ...(onEditShortcut ? { shortcut: isEditShortcut } : {}),
              }}
              {...(onEditShortcut ? { onShortcut: onEditShortcut } : {})}
              onBoundaryNavigate={handleInputBoundaryNavigate}
            />
          </Box>
          {frame.hintKeys.length > 0 && (
            <Box flexShrink={0} marginLeft={2}>
              <Text color={theme.textDim}>{frame.hintKeys}</Text>
            </Box>
          )}
        </Box>
        <CompletionOverlay
          width={frame.boxWidth}
          command={command}
          reference={reference}
          showCommand={showCommandSuggestions}
          showReference={showReferenceSuggestions}
          rows={rows}
          visibleRows={inputRows}
        />
      </Box>
    </Box>
  );
}
