import { plainUserMessage } from '../../core/types/user-input.js';
import { SOFT_SEP } from '../../core/separators.js';
import { useLayoutEffect, useState } from 'react';
import { Box } from 'ink';
import { resultMenuFrame, resultMenuLayout } from '../../features/workflow/result/options.js';
import { stopSheetFrame } from '../../features/workflow/stop/sheet.js';
import { useStopMenuRows } from '../../features/workflow/stop/use-menu-rows.js';
import { conversationScrollStore } from '../../stores/workflow/conversation-scroll.js';
import { completionStore } from '../../stores/ui/completion.js';
import { overlayStore } from '../../stores/ui/overlay.js';
import { stopStore } from '../../stores/workflow/stop.js';
import type { RuntimeCommandDef } from '../../core/runtime/commands/types.js';
import { ScreenShell } from '../../components/screen-shell.js';
import { Divider } from '../../components/divider.js';
import { WorkflowBody } from '../../features/workflow/components/body.js';
import {
  useWorkflowComposerInput,
  WorkflowFooter,
  WorkflowHeader,
} from '../../features/workflow/components/chrome.js';
import { useComposerEditor } from '../../components/composer/use-editor.js';
import { useComposerInputRows } from '../../components/composer/use-input-rows.js';
import { PanelSlot } from '../../features/workflow/components/panel-slot.js';
import { PromptRegion } from '../../features/workflow/components/prompt-region.js';
import {
  useWorkflowScreen,
  type WorkflowScreenDeps,
} from '../../features/workflow/hooks/workflow-screen/use-model.js';
import { useReviewSelection } from '../../features/workflow/hooks/workflow-screen/use-review-selection.js';
import { useQuestionAnswer } from '../../features/workflow/hooks/workflow-screen/use-question-answer.js';
import {
  usePanelKeys,
  usePanels,
} from '../../features/workflow/hooks/workflow-screen/use-panels.js';
import { useWorkflowKeys } from '../../features/workflow/hooks/use-keys.js';
import { useAtRestByline } from '../../features/workflow/hooks/workflow-screen/use-at-rest-byline.js';
import { useConversationViewport } from '../../features/workflow/hooks/workflow-screen/use-conversation-viewport.js';
import { closedBlockKey } from '../../features/workflow/closed/block.js';
import { transcriptTail } from '../../features/workflow/conversation-rows/blocks/tail.js';
import { recordedCrewHeader } from '../../features/workflow/closed/header.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { useSessionPreparationTakesPage } from '../session-preparation.js';
import { controlsStore } from '../../stores/ui/controls.js';
import { composerDockRows } from '../../components/composer/dock-rows.js';
import { reviewStore } from '../../stores/workflow/review.js';
import { useStores } from '../../stores/use-many.js';
import {
  getReviewPanelBudget,
  getWorkflowTranscript,
  showsReviewDocument,
  WORKFLOW_SIDEBAR_GAP,
} from '../../features/workflow/layout/rect.js';
import {
  clearWorkflowFrame,
  publishWorkflowFrame,
  type WorkflowFrameDraft,
} from '../../features/workflow/layout/frame.js';
import { routerStore } from '../../stores/navigation/router.js';
import { lifecycleStore } from '../../stores/workflow/lifecycle/state.js';
import { getRailStageZones, resolveRailFraction } from '../../features/workflow/layout/hit-test.js';
import { SelectedRail } from '../../features/workflow/components/rail.js';
import {
  getContentTopRow,
  railVariant,
  selectRailFormAndLine,
  WORKFLOW_GUTTER_X,
} from '../../features/workflow/layout/chrome-rows.js';
import { workflowScreenLayout } from '../../features/workflow/layout/screen.js';
import { wrappedHeaderCrew } from '../../features/workflow/display/header-seat-lines.js';
import { useHeaderSeatLines } from '../../features/workflow/hooks/use-header-seat-lines.js';
import { seatLineText } from '../../core/crew/seat-line/collapse.js';
import { getTerminalCellWidth } from '../../utils/display-text/width.js';
import { BuildProgressBlock } from '../../features/workflow/components/build-progress.js';
import { useRailCells, useRailStages } from '../../features/workflow/hooks/use-rail-cells.js';
import { getWorkflowPromptRows } from '../../features/workflow/prompt-rows/workflow.js';
import { composerHintFor } from '../../features/workflow/input-hints.js';
import { recoveryNoticeStore } from '../../stores/workflow/recovery-notice.js';
import { runViewStore } from '../../stores/workflow/run-view.js';
import { haltReadsNoWords } from '../../core/run-view/halt.js';
import { RECOVERY_EMPTY_ENTER_NOTICE } from '../../features/workflow/recovery/actions.js';
import { sessionSelectDeps } from '../prepare-resume.js';
import type { readClipboardImage } from '../../core/attachments/clipboard-image.js';
import type { listProjectFiles } from '../../lib/fs/listing.js';
import { draftRefusalStore } from '../../stores/ui/session-drafts.js';
import { feedbackStore } from '../../stores/ui/feedback.js';
import {
  retrySessionPreparation,
  sessionSelectStore,
} from '../../stores/navigation/session-select.js';
import { observePreparationCleanup } from '../../features/start-preparation/observe-cleanup.js';
import { panelModel } from '../../components/preparation-problem.js';
import {
  getFeedbackRows,
  layoutWorkflowFeedback,
  workflowNoticeBudget,
} from '../../features/workflow/components/feedback-row.js';

interface WorkflowScreenProps {
  commands: RuntimeCommandDef[];
  onRuntimeCommand: (command: string, sentBy?: 'row' | 'answer') => void;
  deps?: WorkflowScreenDeps | undefined;
  readClipboardImage?: typeof readClipboardImage | undefined;
  listProjectFiles?: typeof listProjectFiles | undefined;
}

export function WorkflowScreen({
  commands,
  onRuntimeCommand,
  deps,
  readClipboardImage,
  listProjectFiles,
}: WorkflowScreenProps) {
  const [terminal] = useStores(terminalSizeStore);
  const { cols, rows } = terminal;
  useStores(stopStore, runViewStore);
  const stopMenuOpen = overlayStore.use((state) => state.active === 'stop-sheet');
  const stopMenu = useStopMenuRows();
  const parked = stopStore.use((state) => state.phase === 'parked');
  const sidebarVisible = controlsStore.use((s) => s.sidebarVisible);
  const [frameOwner] = useState(() => Symbol());
  const reviewConfirms = reviewStore.use((state) => state.confirms);
  const recoveryIssue = runViewStore.use((view) => view.halt?.issue ?? null);
  const recoveryStepReadsNone = runViewStore.use(haltReadsNoWords);
  const recoveryAsking = recoveryNoticeStore.use((state) => state.asking);
  const preparation = sessionSelectStore.use((snapshot) => snapshot.preparation);
  const problem = panelModel(preparation);
  const feedback = feedbackStore.use((state) => state);

  const model = useWorkflowScreen({
    onRuntimeCommand,
    // Continuing a run at rest re-prepares its tools through the app's own preparation root,
    // which is where every other seat preparation in the TUI already goes.
    deps: { ...deps, sessionSelect: deps?.sessionSelect ?? sessionSelectDeps },
  });
  const review = useReviewSelection(model);
  const question = useQuestionAnswer(model);
  const plannerQuestions = question.state.questions;

  const questionHint = model.inputMode.mode === 'question' ? model.inputMode.hint : null;
  const recoveryPromptOpen = recoveryIssue !== null && recoveryAsking && questionHint !== null;
  const recoveryFocusKey = recoveryIssue?.id ?? '';
  const ready =
    model.atRestRecord?.status.kind === 'ready-to-apply' ? model.atRestRecord : undefined;
  const gateRequest =
    model.approvalPromptState.status === 'pending' ? model.approvalPromptState.request : undefined;
  const panels = usePanels({
    recovery: { key: recoveryFocusKey, open: recoveryPromptOpen },
    ready,
    stopMenuOpen,
    gate: {
      key: `${gateRequest?.taskId ?? ''}:${gateRequest?.actionDescription ?? ''}`,
      open: model.promptPending,
    },
  });
  const { resultMenuOpen } = panels;
  const resultLayout = resultMenuOpen ? resultMenuLayout(panels.resultMenu, cols) : undefined;
  const completing = completionStore.use((state) => state.open);
  const panelBelow = stopMenuOpen || resultMenuOpen;
  const panelOwnsLegend = panelBelow || recoveryPromptOpen;
  const displayedSeatLines = useHeaderSeatLines();
  const railStages = useRailStages(model.railStages);
  const shortStageCells = useRailCells({
    form: 'C',
    short: true,
    buildBlockShown: false,
    stages: railStages,
  });
  const crewRows = wrappedHeaderCrew(
    cols,
    shortStageCells,
    displayedSeatLines,
    model.atRestRecord?.status.kind === 'closed',
  );
  const covered = useSessionPreparationTakesPage();
  const keys = usePanelKeys({
    model,
    panels,
    review,
    question: { structured: question.structured, focus: question.state.focus },
    stopMenuOpen,
    recoveryPromptOpen,
    readyToApply: ready !== undefined,
    covered,
  });
  const composerMode = review.waits ? 'normal' : model.inputMode.mode;
  const keepComposerPlaceholder =
    recoveryPromptOpen || model.atRestRecord !== undefined || model.applying;
  const composerHint = {
    stopMenuOpen,
    recovery:
      recoveryPromptOpen && recoveryIssue !== null
        ? {
            issue: recoveryIssue,
            menuFocused: panels.recovery.focused,
            stepReadsNone: recoveryStepReadsNone,
          }
        : null,
    resultMenuFocused: panels.result.focused,
    questionPanelFocused: question.panelFocused,
    structuredQuestion: question.structured,
    plannerAsked: plannerQuestions !== undefined,
    inputModeHint: model.inputMode.hint,
    inputHint: model.inputHint,
  };
  const editor = useComposerEditor({
    currentScreen: 'workflow',
    mode: composerMode,
    reviewEpoch: model.inputMode.mode === 'review' ? review.ownerToken : undefined,
  });
  // The body is laid out around the composer's rows of this render. The result menu's details
  // page, which the layout decides, changes only the hint of a box held to one row.
  const composer = useWorkflowComposerInput({
    ...keys.footer,
    mode: composerMode,
    inputHint: composerHintFor(composerHint),
    compactInput: panelBelow,
    questionPanelFocused: question.panelFocused,
    keepPlaceholderWhileFocused: keepComposerPlaceholder,
  });
  const inputRows = useComposerInputRows(editor, composer.input, composer.maxRows);
  const dockRows = composerDockRows(0, inputRows);
  const bodyRows = rows - crewRows.length;
  const noticeBudget = workflowNoticeBudget(
    cols,
    bodyRows,
    dockRows,
    review.artifact,
    reviewConfirms,
  );
  const notice = layoutWorkflowFeedback(feedback, cols, problem, noticeBudget);
  const feedbackRows = getFeedbackRows({
    notice: notice?.layout ?? null,
    panelOwnsLegend,
  });
  const reviewBudgetRows = getReviewPanelBudget({
    rows: bodyRows,
    inputRows: dockRows,
    feedbackRows,
  });
  const requestedPromptRows = panelBelow
    ? bodyRows
    : getWorkflowPromptRows({
        approvalState: model.approvalPromptState,
        questionHint,
        review: {
          artifact: review.artifact,
          confirms: reviewConfirms,
          budgetRows: reviewBudgetRows,
        },
        recoveryIssue: recoveryPromptOpen ? recoveryIssue : null,
        questions: plannerQuestions,
        questionIndex: question.state.index,
        questionWriting: question.state.focus === 'answer',
        cols,
      });
  const layout = workflowScreenLayout({
    cols,
    rows: bodyRows,
    inputRows: dockRows,
    feedbackRows,
    sidebarVisible,
    requestedPromptRows,
    panelBelow,
    phase: model.phase,
    cancelled: model.cancelled,
    halted: recoveryIssue !== null,
    atRest: model.atRestRecord !== undefined,
    parked,
  });
  const retryPreparation = () => observePreparationCleanup(retrySessionPreparation());
  const stop = stopMenuOpen
    ? { ...stopMenu, frame: stopSheetFrame(stopMenu.rows, cols, layout.promptBoxRows) }
    : undefined;
  const resultFrame =
    resultLayout === undefined
      ? undefined
      : resultMenuFrame(
          resultLayout,
          Math.min(layout.promptBoxRows, resultLayout.height),
          panels.resultOffset,
          {
            focused: panels.result.focused && !keys.keysHeldAbove && !completing,
            keysAvailable: !keys.keysHeldAbove && !completing,
          },
        );
  const occupiedMenuRows = stop?.frame.height ?? resultFrame?.height ?? 0;
  const { height: contentHeight, footerRule } = getWorkflowTranscript(
    layout.transcriptRoom + (panelBelow ? layout.promptBoxRows - occupiedMenuRows : 0),
  );
  const workflowKeysActive = useWorkflowKeys({
    isActive: !model.promptPending && !(panels.recovery.focused && contentHeight === 0),
    feedbackDetails: notice?.details,
  });

  const railWidths = {
    B: useRailCells({
      form: 'B',
      short: false,
      buildBlockShown: layout.progressRows > 0,
      stages: railStages,
    }),
    BShort: useRailCells({
      form: 'B',
      short: true,
      buildBlockShown: layout.progressRows > 0,
      stages: railStages,
    }),
    C: useRailCells({
      form: 'C',
      buildBlockShown: layout.progressRows > 0,
      stages: railStages,
    }),
    CShort: shortStageCells,
  };
  const railChoice = selectRailFormAndLine({
    cols,
    railWidths,
    modelLineCells: getTerminalCellWidth(seatLineText(displayedSeatLines.model)),
    toolLineCells: getTerminalCellWidth(seatLineText(displayedSeatLines.tool)),
  });
  const railForm = railChoice.form;
  const railCells = railWidths[railVariant(railForm, railChoice.short)];
  const crewChrome =
    model.crewRecord === undefined
      ? null
      : recordedCrewHeader({
          record: model.crewRecord,
          form: railForm,
          short: railChoice.short,
          railCells,
          cols,
        });
  const fraction = resolveRailFraction({
    phase: model.phase,
    tasks: runViewStore.get().briefs,
    cancelled: lifecycleStore.get().cancelled,
    buildBlockShown: layout.progressRows > 0,
  });
  const top = getContentTopRow() + layout.progressRows + crewRows.length;
  const left =
    1 +
    (layout.sidebarWidth > 0 ? WORKFLOW_GUTTER_X + layout.sidebarWidth + WORKFLOW_SIDEBAR_GAP : 0);
  const seatLine =
    crewChrome?.seatLine ?? (railChoice.line === 'none' ? [] : displayedSeatLines[railChoice.line]);

  const closedKey =
    model.closed && model.atRestRecord !== undefined
      ? closedBlockKey(model.atRestRecord.ref.sessionId)
      : null;
  const closedExpanded = conversationScrollStore.use(
    (scroll) => closedKey !== null && scroll.expandedActivityBatches.has(closedKey),
  );
  const draftRefusal = draftRefusalStore.use((refusal) => refusal?.message ?? null);
  const viewQuestions = runViewStore.use((view) => view.questions);
  const tail = transcriptTail({
    // The header names the crew that ran the closed run, so the block names it only when the
    // header did not choose the whole model line.
    closedBlock:
      closedKey === null
        ? null
        : {
            key: closedKey,
            view: model.closedView,
            crewNamed: crewChrome?.crewNamed ?? false,
            headerShowsCrew: crewChrome !== null && crewChrome.seatLine.length > 0,
            expanded: closedExpanded,
          },
    closedRun: model.closed,
    plannerAsking: (plannerQuestions?.length ?? 0) > 0,
    atRestRecord: model.atRestRecord,
    viewQuestions,
    draftRefusal,
    width: layout.contentWidth,
    viewportRows: contentHeight,
  });
  const conversation = useConversationViewport({
    height: contentHeight,
    conversationWidth: layout.contentWidth,
    sidebarShowsTasks: layout.sidebarWidth > 0,
    showReview: showsReviewDocument(model.inputMode.mode, model.reviewFilePath, contentHeight),
    tail,
  });
  const frame: WorkflowFrameDraft = {
    owner: frameOwner,
    selection: routerStore.currentSelection(),
    visible: !covered && (!model.hasOverlay || stopMenuOpen),
    contentRect: {
      top,
      left,
      width: layout.contentWidth,
      height: contentHeight,
      right: left + Math.max(0, layout.contentWidth - 1),
      bottom: top + Math.max(0, contentHeight - 1),
    },
    railZones: getRailStageZones({
      form: railForm,
      short: railChoice.short,
      phase: model.phase,
      cols,
      fraction,
      stages: railStages,
      leftCol: WORKFLOW_GUTTER_X + 1,
    }),
    viewport: conversation?.viewport ?? null,
  };
  useLayoutEffect(() => {
    publishWorkflowFrame(frame);
  });
  useLayoutEffect(() => () => clearWorkflowFrame(frameOwner), [frameOwner]);
  const conversationView = conversation?.view ?? null;
  const scrollAboveLabel = conversationView?.above ?? '';
  const scrollBelowLabel = conversationView?.below ?? '';
  const chrome = useAtRestByline({
    model,
    cols,
    closed: closedKey !== null,
    confirming: panels.resultMenu.confirming,
    scrollAboveLabel,
    scrollBelowLabel,
  });
  const resultFooter = resultFrame?.footer ?? '';
  const resultDetailsOpen = resultFrame?.detailsOpen ?? false;

  return (
    <ScreenShell
      header={
        <WorkflowHeader
          scrollAboveLabel={
            footerRule
              ? scrollAboveLabel
              : [scrollAboveLabel, chrome.ruleLabel].filter((part) => part !== '').join(SOFT_SEP)
          }
          crewRows={crewRows}
          selected={{
            railCells,
            seatLine,
            rail: (
              <SelectedRail
                form={railForm}
                short={railChoice.short}
                stages={railStages}
                fraction={fraction}
              />
            ),
          }}
        >
          {layout.progressRows > 0 && <BuildProgressBlock cols={cols} />}
        </WorkflowHeader>
      }
      footer={
        <Box flexDirection="column" width="100%" flexShrink={0}>
          {footerRule && <Divider width={cols} tone="textDim" label={chrome.ruleLabel} />}
          <WorkflowFooter
            editor={editor}
            inputRows={inputRows}
            notice={notice?.layout}
            panelOwnsLegend={panelOwnsLegend}
            feedbackDetailsHint={notice?.details && `${notice.details.key}+d details`}
            preparationNoticeCut={
              feedback.message === null && (notice?.layout.omittedRows ?? 0) > 0
            }
            {...keys.footer}
            handleInput={(submission) => keys.submit(submission, layout.promptBoxRows)}
            {...(problem && {
              handleInput: retryPreparation,
              onEmptySubmit: retryPreparation,
              submitKeepsDraft: true,
            })}
            compactInput={panelBelow}
            beforeComposer={
              panelBelow ? (
                <Box height={completing ? occupiedMenuRows : undefined} flexDirection="column">
                  <Box display={completing ? 'none' : 'flex'} flexDirection="column">
                    <PanelSlot
                      stop={stop}
                      ready={ready}
                      panels={panels}
                      result={
                        resultLayout === undefined || resultFrame === undefined
                          ? undefined
                          : { layout: resultLayout, frame: resultFrame }
                      }
                      keysHeldAbove={keys.keysHeldAbove || completing}
                      onCommand={(raw) => model.handleRuntimeCommand(raw, 'row')}
                    />
                  </Box>
                </Box>
              ) : undefined
            }
            readClipboardImage={readClipboardImage}
            listProjectFiles={listProjectFiles}
            emptyAnswerNotice={recoveryPromptOpen ? RECOVERY_EMPTY_ENTER_NOTICE : undefined}
            onRuntimeCommand={model.handleRuntimeCommand}
            commands={commands}
            mode={composerMode}
            inputHint={composerHintFor({ ...composerHint, resultDetailsPage: resultDetailsOpen })}
            questionPanelFocused={question.panelFocused}
            onReturnToQuestion={question.structured ? question.returnToQuestion : undefined}
            questionEpoch={model.questionEpoch}
            feedbackHint={chrome.legend}
            commandsOnly={model.commandsOnly}
            waitingForUser={model.inputMode.mode !== 'normal' || model.promptPending}
            buildBlockShown={layout.progressRows > 0}
            keepPlaceholderWhileFocused={keepComposerPlaceholder}
            onReviewBoundaryNavigate={review.navigateBoundary}
            byline={resultFooter ? [{ text: resultFooter, tone: 'textDim' }] : chrome.byline}
            {...(review.artifact !== null
              ? {
                  onEditShortcut: () => {
                    void model.handleInput(plainUserMessage('edit-file'));
                  },
                }
              : {})}
          />
        </Box>
      }
    >
      <WorkflowBody
        frame={frame}
        showSidebar={layout.sidebarWidth > 0}
        sidebarWidth={layout.sidebarWidth}
        reviewKeysActive={workflowKeysActive}
        contentHeight={contentHeight}
        contentWidth={layout.contentWidth}
        conversation={conversationView}
        {...(crewChrome !== null && { recordedCrew: crewChrome.seats })}
      />
      <Box height={panelBelow ? 0 : layout.promptBoxRows} flexDirection="column" flexShrink={0}>
        <Box display={completing ? 'none' : 'flex'} flexDirection="column">
          <PromptRegion
            boxRows={layout.promptBoxRows}
            cols={cols}
            stopMenuOpen={stopMenuOpen}
            model={model}
            panels={panels}
            review={review}
            confirms={reviewConfirms}
            budgetRows={reviewBudgetRows}
            recoveryKey={recoveryFocusKey}
            recoveryIssue={recoveryPromptOpen ? recoveryIssue : null}
            question={question}
            keysHeldAbove={keys.keysHeldAbove}
          />
        </Box>
      </Box>
    </ScreenShell>
  );
}
