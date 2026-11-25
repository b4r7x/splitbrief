import { useEffect, useEffectEvent, useSyncExternalStore } from 'react';
import { existsSync, watchFile, unwatchFile, type Stats } from 'node:fs';
import { join } from 'node:path';
import { ENTER_KEY } from '../../../../core/keybindings/registry.js';
import {
  LOCKFILE,
  SESSION_LOG_FILE,
  STATE_FILE,
  SUMMARY_FILE,
  sessionDir,
} from '../../../../core/paths.js';
import { isRunHeld } from '../../../../core/sessions/run/record.js';
import type { SkillSelection } from '../../../../core/skills/types.js';
import { readRunOwner } from '../../../../core/sessions/run/record-io.js';
import { LOCKFILE_PING_INTERVAL_MS } from '../../../../engine/orchestrator/run/heartbeat.js';
import { requestLeaveSession } from '../../run-requests/departure.js';
import { requestResume } from '../../run-requests/stop-resume.js';
import { setResumeHandler } from '../../run-requests/registry.js';
import { rereadRunAtRest } from '../../run-requests/end-run.js';
import { useInputMode } from '../use-input-mode.js';
import { useRunContinue } from '../use-run-continue.js';
import { useRunLoop, type RunWorkflowFn } from '../use-run-loop.js';
import {
  createReviewInputHandler,
  type ReviewInputEffects,
} from '../../review-gate/input-handler.js';
import { resolveInputHint } from '../../input-hints.js';
import { continueRun } from '../../../../engine/orchestrator/run/continue.js';
import {
  activeApply,
  onActiveApplyChange,
} from '../../../../engine/orchestrator/session-lifecycle/shutdown.js';
import { configStore } from '../../../../stores/project/config.js';
import { overlayStore, selectHasOverlay } from '../../../../stores/ui/overlay.js';
import { routerStore } from '../../../../stores/navigation/router.js';
import {
  continueRunInPlace,
  type SessionSelectDeps,
} from '../../../../stores/navigation/session-select.js';
import { lifecycleStore } from '../../../../stores/workflow/lifecycle/state.js';
import { feedbackStore } from '../../../../stores/ui/feedback.js';
import { composerDraftStore } from '../../../../stores/ui/composer-draft.js';
import { composerLiveStore } from '../../../../stores/ui/composer-live.js';
import { controlsStore } from '../../../../stores/ui/controls.js';
import { stopStore } from '../../../../stores/workflow/stop.js';
import { departureStore } from '../../../../stores/workflow/departure.js';
import { reviewStore } from '../../../../stores/workflow/review.js';
import { runViewStore } from '../../../../stores/workflow/run-view.js';
import { approvalPromptStore } from '../../../../stores/prompts/approval.js';
import { useStores } from '../../../../stores/use-many.js';
import {
  applyComposer,
  atRestComposer,
  displayedCrewRecord,
  displayedRailStages,
  routeClosedAtRest,
} from '../../at-rest.js';
import { deriveSummaryView } from '../../closed/view-model.js';
import { AT_REST_PLACEHOLDER } from '../../closed/open-byline.js';
import { hydrateResume } from '../../resume/hydration.js';
import { useWorkflowInlineEdit } from './use-inline-edit.js';
import { plainUserMessage, type UserMessageInput } from '../../../../core/types/user-input.js';

export interface WorkflowScreenDeps {
  runWorkflow?: RunWorkflowFn | undefined;
  /** The app's preparation composition root; continuing a run at rest re-prepares its tools. */
  sessionSelect?: SessionSelectDeps | undefined;
  /**
   * The editor process and the planner queue. The editor overlay's ctrl+o is the one route
   * into an external editor, so it cannot start a process the screen's owner did not supply.
   */
  reviewInput?: ReviewInputEffects | undefined;
}

interface UseWorkflowScreenOptions {
  onRuntimeCommand: (command: string, sentBy?: 'row' | 'answer') => void;
  deps?: WorkflowScreenDeps | undefined;
}

export function useWorkflowScreen({ onRuntimeCommand, deps }: UseWorkflowScreenOptions) {
  const hasOverlay = overlayStore.use(selectHasOverlay);
  const route = routerStore.use((s) => s);
  const workflowRoute = route.screen === 'workflow' ? route : undefined;
  const record = workflowRoute?.run;
  const execution = workflowRoute?.execution;
  const local = execution?.kind === 'local' ? execution : undefined;
  const prepared = local?.prepared;

  const inputMode = useInputMode();
  const review = createReviewInputHandler(inputMode, deps?.reviewInput);

  const [{ cancelled, restored }, { phase, halt }, { filePath: reviewFilePath }] = useStores(
    lifecycleStore,
    runViewStore,
    reviewStore,
  );

  const atRestRecord = execution?.kind === 'at-rest' ? record : undefined;
  const observing = execution?.kind === 'at-rest' && execution.observing === true;
  const atRestProjectDir = atRestRecord?.ref.projectDir;
  const atRestSessionId = atRestRecord?.ref.sessionId;

  useEffect(() => {
    if (atRestProjectDir === undefined || atRestSessionId === undefined) return;
    const ref = { projectDir: atRestProjectDir, sessionId: atRestSessionId };
    const directory = sessionDir(ref.projectDir, ref.sessionId);
    const controller = new AbortController();
    const refresh = () => {
      const current = routerStore.get();
      if (current.screen !== 'workflow' || current.execution.kind !== 'at-rest') return;
      void rereadRunAtRest(ref, controller.signal);
    };
    const files = [STATE_FILE, LOCKFILE, SESSION_LOG_FILE, SUMMARY_FILE].map((file) =>
      join(directory, file),
    );
    const changed = (current: Stats, previous: Stats) => {
      if (current.nlink !== 0 || previous.nlink !== 0) refresh();
    };
    for (const file of files) {
      watchFile(file, { persistent: false, interval: 100 }, changed);
    }
    if (existsSync(join(directory, STATE_FILE))) refresh();
    // A Crew move changes the step an open run picks up at, so the record is derived again.
    const offConfig = configStore.subscribe(refresh);
    // An owner killed without its exit handler changes no file, so the screen asks for it itself.
    const ownerCheck = setInterval(() => {
      const current = routerStore.get();
      if (
        current.screen !== 'workflow' ||
        current.execution.kind !== 'at-rest' ||
        !isRunHeld(current.run)
      )
        return;
      const owner = readRunOwner(ref);
      if (owner?.kind !== current.run.owner?.kind || owner?.pid !== current.run.owner?.pid)
        refresh();
    }, LOCKFILE_PING_INTERVAL_MS);
    return () => {
      controller.abort();
      clearInterval(ownerCheck);
      offConfig();
      for (const file of files) unwatchFile(file, changed);
    };
  }, [atRestProjectDir, atRestSessionId]);

  // One continuation path for a run at rest: the engine decides whether the run can be picked up,
  // the preparation attempt re-enters it in place, and the screen never moves. A refusal comes back
  // as its reason, and the caller shows it.
  const continueAtRest = (
    message: UserMessageInput,
    run = atRestRecord,
    resumeCause?: 'seat-change',
    selectedSkills: SkillSelection | undefined = execution?.selectedSkills,
  ): string | undefined => {
    const sessionSelect = deps?.sessionSelect;
    if (run === undefined || sessionSelect === undefined) return undefined;
    if (isRunHeld(run)) return 'This run is open in another terminal.';
    if (observing && message.text.trim() !== '') return `Press ${ENTER_KEY} to continue this run.`;
    const outcome = continueRun({
      ref: run.ref,
      ...(message.text.trim() === '' ? {} : { steer: message }),
      reviewNone: configStore.reviewNone(),
      deps: {
        resumeParked: () => false,
        loadState: hydrateResume,
        restart: ({ state, steer }) => {
          void continueRunInPlace({
            record: run,
            state,
            ...(steer !== undefined && { steer }),
            ...(resumeCause !== undefined && { resumeCause }),
            ...(selectedSkills !== undefined && { selectedSkills }),
            deps: sessionSelect,
          });
        },
      },
    });
    if (outcome.kind !== 'refused') return undefined;
    if (outcome.reason === 'closed' || outcome.reason === 'ready-to-apply')
      void rereadRunAtRest(run.ref);
    return outcome.message;
  };

  // The composer's own send, typed words or a bare ⏎. A refusal shows its reason, and the typed
  // words go back into the composer.
  const sendFromComposer =
    (send: (message: UserMessageInput) => string | undefined) =>
    (message: UserMessageInput): void => {
      const refusal = send(message);
      if (refusal === undefined) return;
      if (message.text.trim() !== '') {
        composerDraftStore.requestPrepend(composerLiveStore.get().document);
      }
      feedbackStore.setWarning(refusal);
    };

  const continuation = useRunContinue({ prepared, inputMode });
  useRunLoop({
    prepared,
    ...(local?.steer !== undefined && { steer: local.steer }),
    ...(local?.resumeCause !== undefined && { resumeCause: local.resumeCause }),
    selectedSkills: local?.selectedSkills,
    inputMode,
    continuation,
    runWorkflow: deps?.runWorkflow,
    continueAtRest: (run, steer, resumeCause, selection) =>
      continueAtRest(steer, run, resumeCause, selection),
  });

  const approvalPromptState = approvalPromptStore.use((s) => s);
  const promptPending = approvalPromptState.status === 'pending';

  useWorkflowInlineEdit({
    inputMode,
    openExternalEditor: deps?.reviewInput?.openExternalEditor,
  });

  const parked = stopStore.use((s) => s.phase === 'parked');

  const queuedDeparture = departureStore.use((state) => state?.kind ?? null);
  // The record reads `running` for any process that applies the run; only this process's Apply
  // holds a departure back, so only it shows the wait, live or at rest.
  const applying = useSyncExternalStore(onActiveApplyChange, () => activeApply() !== undefined);
  const composer =
    atRestRecord !== undefined
      ? atRestComposer(atRestRecord, applying ? { queued: queuedDeparture } : undefined)
      : applying
        ? applyComposer(queuedDeparture)
        : null;
  const closedView =
    atRestRecord === undefined ? null : deriveSummaryView({ record: atRestRecord });
  const closed = routeClosedAtRest(route);
  const crewRecord = displayedCrewRecord(route, phase);

  const resumeAtRest = useEffectEvent(continueAtRest);
  useEffect(() => {
    if (atRestRecord === undefined) return;
    setResumeHandler((text) => resumeAtRest(text));
    return () => {
      setResumeHandler(null);
    };
  }, [atRestRecord]);

  // A parked brief and a run at rest continue the same way — one path, which settles the park or
  // re-enters the run and says so when it cannot.
  const sendToContinuation = sendFromComposer(continuation.handleResume);
  const handleInput =
    atRestRecord !== undefined
      ? sendFromComposer(continueAtRest)
      : (message: UserMessageInput) =>
          controlsStore.get().inputMode === 'normal' &&
          (stopStore.get().phase === 'parked' || lifecycleStore.get().cancelled)
            ? sendToContinuation(message)
            : review.handleInput(message);

  const inputHint =
    composer !== null
      ? observing && composer.continuable
        ? AT_REST_PLACEHOLDER.noWords
        : composer.placeholder
      : resolveInputHint({ inputHint: inputMode.hint, inputMode: inputMode.mode });

  return {
    hasOverlay,
    phase,
    cancelled,
    inputMode,
    reviewFilePath,
    approvalPromptState,
    promptPending,
    /** The run on screen, at rest; undefined while a local process is driving it. */
    atRestRecord,
    observing,
    /** Whether this process's Apply writes the run on screen. */
    applying,
    closed,
    closedView,
    /** The record whose crew the header and the sidebar name, when `recordedCrew` says it has one. */
    crewRecord,
    railStages: displayedRailStages(route, { restored, halt }),
    continuable: composer?.continuable ?? false,
    handleInput,
    handleRuntimeCommand: onRuntimeCommand,
    // A bare Enter does what the placeholder says it does: continues a run that can be continued,
    // and goes home from one that cannot, the way Esc does. A parked run continues as `/resume` does.
    onEmptySubmit:
      atRestRecord !== undefined
        ? composer?.continuable === true
          ? () => sendFromComposer(continueAtRest)(plainUserMessage(''))
          : requestLeaveSession
        : applying
          ? requestLeaveSession
          : parked
            ? () => sendFromComposer(requestResume)(plainUserMessage(''))
            : undefined,
    inputHint,
    commandsOnly: observing || (composer?.commandsOnly ?? false),
    questionEpoch: inputMode.questionEpoch,
  };
}
