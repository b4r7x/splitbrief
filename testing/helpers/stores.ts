import { eventsStore } from '../../src/stores/workflow/events/state.js';
import { lifecycleStore } from '../../src/stores/workflow/lifecycle/state.js';
import { stopStore } from '../../src/stores/workflow/stop.js';
import { departureStore } from '../../src/stores/workflow/departure.js';
import { composerLiveStore } from '../../src/stores/ui/composer-live.js';
import { attachmentsStore } from '../../src/stores/workflow/attachments.js';
import { conversationScrollStore } from '../../src/stores/workflow/conversation-scroll.js';
import { reviewStore } from '../../src/stores/workflow/review.js';
import { controlsStore } from '../../src/stores/ui/controls.js';
import { terminalSizeStore } from '../../src/stores/ui/terminal-size.js';
import { overlayStore } from '../../src/stores/ui/overlay.js';
import { feedbackStore } from '../../src/stores/ui/feedback.js';
import { hoverStore } from '../../src/stores/ui/hover.js';
import { inputHistoryStore } from '../../src/stores/ui/input-history.js';
import { inputHeightStore } from '../../src/stores/ui/input-height.js';
import { routerStore } from '../../src/stores/navigation/router.js';
import { preparationStore } from '../../src/stores/navigation/preparation.js';
import { sessionSelectStore } from '../../src/stores/navigation/session-select.js';
import { configStore } from '../../src/stores/project/config.js';
import { sessionsStore } from '../../src/stores/project/sessions.js';
import { skillsStore } from '../../src/stores/project/skills.js';
import { detectionStore } from '../../src/stores/discovery/detection.js';
import { modelCacheStore } from '../../src/stores/discovery/model-cache/state.js';
import { streamingOutputStore } from '../../src/stores/workflow/streaming-output.js';
import { approvalPromptStore } from '../../src/stores/prompts/approval.js';
import { commandPaletteMruStore } from '../../src/stores/ui/command-palette-mru.js';
import { reviewKeysStore } from '../../src/stores/ui/review-keys.js';
import { composerDraftStore } from '../../src/stores/ui/composer-draft.js';
import { completionStore } from '../../src/stores/ui/completion.js';
import { editorStore } from '../../src/stores/ui/editor.js';
import { externalEditRequestStore } from '../../src/stores/ui/external-edit-request.js';
import { pickerViewStore } from '../../src/stores/ui/picker-view.js';
import { projectFilesStore } from '../../src/stores/ui/project-files.js';
import { questionPromptStore } from '../../src/stores/prompts/question.js';
import { operationsStore } from '../../src/stores/workflow/operations/state.js';
import { _runViewInternal, runViewStore } from '../../src/stores/workflow/run-view.js';
import type { RunBriefs } from '../../src/core/run-view/briefs.js';
import type { RunHalt } from '../../src/core/run-view/halt.js';
import { recoveryNoticeStore } from '../../src/stores/workflow/recovery-notice.js';
import { __testDiscardPending as discardPendingSessionDrafts } from '../../src/stores/ui/session-drafts.js';
import { __testResetProbeActivity } from '../../src/engine/probe-activity.js';
import { activeApply } from '../../src/engine/orchestrator/session-lifecycle/shutdown.js';
import type { StopMenuInput } from '../../src/features/workflow/stop/options.js';

export function resetAllStores(): void {
  eventsStore.reset();
  lifecycleStore.reset();
  stopStore.reset();
  departureStore.reset();
  composerLiveStore.reset();
  attachmentsStore.reset();
  conversationScrollStore.reset();
  reviewStore.reset();
  recoveryNoticeStore.reset();
  controlsStore.reset();
  terminalSizeStore.reset();
  overlayStore.reset();
  feedbackStore.reset();
  hoverStore.reset();
  inputHistoryStore.reset();
  inputHeightStore.reset();
  routerStore.reset();
  preparationStore.reset();
  sessionSelectStore.reset();
  configStore.reset();
  sessionsStore.reset();
  skillsStore.reset();
  detectionStore.reset();
  modelCacheStore.reset();
  streamingOutputStore.reset();
  approvalPromptStore.reset();
  commandPaletteMruStore.reset();
  reviewKeysStore.reset();
  composerDraftStore.reset();
  completionStore.reset();
  editorStore.reset();
  externalEditRequestStore.reset();
  pickerViewStore.reset();
  projectFilesStore.reset();
  questionPromptStore.reset();
  operationsStore.reset();
  runViewStore.reset();
  discardPendingSessionDrafts();
  __testResetProbeActivity();
}

/** The run view's briefs, seeded over the rest of the view a test already set. */
export function seedBriefs(briefs: Partial<RunBriefs> = {}): void {
  runViewStore.__testReset({ ...runViewStore.get(), briefs });
}

/** Puts a halt on the run view, or takes it off, as the run's events and the settle step do. */
export function setRunHalt(halt: RunHalt | null): void {
  _runViewInternal.set((view) => ({ ...view, halt }));
}

export function readStopMenuInput(): StopMenuInput {
  return {
    stop: stopStore.get(),
    route: routerStore.get(),
    view: runViewStore.get(),
    applying: activeApply() !== undefined,
    hasDraft: !composerLiveStore.get().empty,
  };
}
