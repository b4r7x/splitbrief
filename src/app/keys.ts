import type { ExitTui } from '../stores/workflow/departure.js';
import { useInput, type Key } from 'ink';
import { overlayStore } from '../stores/ui/overlay.js';
import { routerStore } from '../stores/navigation/router.js';
import { lifecycleStore } from '../stores/workflow/lifecycle/state.js';
import { recoveryNoticeStore } from '../stores/workflow/recovery-notice.js';
import { stoppedOrStopping } from '../stores/workflow/stop.js';
import { approvalPromptStore } from '../stores/prompts/approval.js';
import { completionStore } from '../stores/ui/completion.js';
import { reviewKeysStore } from '../stores/ui/review-keys.js';
import { questionPromptStore } from '../stores/prompts/question.js';
import { composerDraftStore } from '../stores/ui/composer-draft.js';
import { getActiveFilteredStdin } from '../lib/terminal/filtered-stdin/active.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../lib/terminal/typeahead-grace.js';
import {
  scheduleEscapeAction,
  cancelEscapeAction,
  isEscapeActionPending,
} from '../lib/terminal/escape-debounce.js';
import { useStores } from '../stores/use-many.js';
import { assertNever } from '../utils/type-guards.js';
import { SEAT_PICKER_OVERLAYS, type OverlayType } from '../core/navigation/types.js';
import { COMMAND_PALETTE_KEY } from '../core/keybindings/registry.js';
import { requestQuit, requestLeaveSession } from '../features/workflow/run-requests/departure.js';
import { requestStopNow } from '../features/workflow/run-requests/stop-resume.js';
import { activeApply } from '../engine/orchestrator/session-lifecycle/shutdown.js';
import { sessionSelectStore } from '../stores/navigation/session-select.js';
import { refreshSkills } from './refresh-skills.js';
import { useCtrlCKeys } from './use-ctrl-c-keys.js';

type AppKeyAction =
  | { type: 'none' }
  | { type: 'exit' }
  | { type: 'quit' }
  | { type: 'open-overlay'; overlay: OverlayType };

const NONE: AppKeyAction = { type: 'none' };

// Help renders no Escape handler of its own and relies on this global close. Every other overlay
// closes itself on Escape, so the global handler must stand down once one of them sits on a
// non-empty stack — otherwise a single Escape would fire both handlers and pop past the parent
// (e.g. a runner picker opened from settings would skip settings and close outright).
const GLOBAL_ESC_OVERLAYS = new Set<OverlayType>(['help']);

// These overlays handle Escape themselves — the runner pickers give it a meaning beyond closing
// (a non-empty filter query clears first, only a second press exits). The global close must stand
// down for them even on an empty stack, or one press would fire both handlers.
const SELF_ESC_OVERLAYS = new Set<OverlayType>([...SEAT_PICKER_OVERLAYS, 'preparation-details']);

/** The three effects an app-level key spends: two run controls and the skill rescan. */
export interface AppKeyDeps {
  requestQuit: typeof requestQuit;
  requestStopNow: typeof requestStopNow;
  refreshSkills: typeof refreshSkills;
}

const defaultAppKeyDeps: AppKeyDeps = {
  requestQuit,
  requestStopNow,
  refreshSkills,
};

interface UseAppKeysOptions {
  exit: ExitTui;
  deps?: AppKeyDeps | undefined;
}

function applyAction(action: AppKeyAction, exit: ExitTui, deps: AppKeyDeps) {
  switch (action.type) {
    case 'none':
      return;
    case 'exit':
      exit();
      return;
    case 'quit':
      deps.requestQuit(exit);
      return;
    case 'open-overlay':
      // Discovery otherwise runs only at startup, so a skill directory added mid-session would
      // stay invisible until a restart. Rescanning here rather than on the picker's mount keeps
      // the scan off the render path the visual fixtures drive.
      if (action.overlay === 'skills') void deps.refreshSkills();
      overlayStore.open(action.overlay);
      return;
    default:
      return assertNever(action);
  }
}

// A run that can still be stopped answers esc with the sheet. A review gate and a validation stage
// are part of that run, so neither takes the press for itself; an open planner question panel takes
// the first press to close itself, as a plan card comment does (`useAppKeys`). A paused
// run with no park of its own was continued and is re-entering the engine, as its byline says. A
// halt panel is part of the run too, also after a failed final review or an Apply halt, when every
// phase has completed.
function stopSheetReachable(): boolean {
  const { cancelled, status } = lifecycleStore.get();
  if (cancelled) return false;
  return (
    status === 'running' ||
    status === 'interrupted' ||
    status === 'paused' ||
    recoveryNoticeStore.get().open
  );
}

function openStopSheet(): void {
  overlayStore.open('stop-sheet');
}

function goHome(): void {
  requestLeaveSession();
}

function cancelReviewComment(): void {
  composerDraftStore.request('');
  reviewKeysStore.endComment();
}

function isSecondEscapePress(input: string): boolean {
  return (
    (input.length > 0 && input.split('').every((char) => char === '\x1b')) ||
    isEscapeActionPending()
  );
}

function runDeferredEscape(input: string, immediate: () => void, deferred: () => void): void {
  if (isSecondEscapePress(input)) {
    cancelEscapeAction();
    immediate();
    return;
  }
  scheduleEscapeAction(deferred);
}

export function useAppKeys({ exit, deps = defaultAppKeyDeps }: UseAppKeysOptions) {
  const [route, overlay, approval, completion, sessionSelection, reviewKeys] = useStores(
    routerStore,
    overlayStore,
    approvalPromptStore,
    completionStore,
    sessionSelectStore,
    reviewKeysStore,
  );
  const { active: overlayActive, exclusive: overlayExclusive } = overlay;
  const isOpen = overlayActive !== 'none';
  const overlayHasStack = overlay.stack.length > 0;
  const overlayClosesOnGlobalEscape =
    !SELF_ESC_OVERLAYS.has(overlayActive) &&
    (!overlayHasStack || GLOBAL_ESC_OVERLAYS.has(overlayActive));
  const promptPending = approval.status === 'pending';
  const completionOpen = completion.open;
  // A plan card comment takes the first esc: it cancels the comment and the rows take the keys again.
  const reviewCommenting = reviewKeys.commenting;
  const sessionPreparationActive = sessionSelection.preparation.kind !== 'idle';

  const exitOnce = useCtrlCKeys({ route, exit, deps });

  const escapePress = (input: string): { immediate: () => void; deferred: () => void } | null => {
    // An Apply cannot be cut, live or at rest: Escape queues home behind it, never a stop.
    if (
      (route.screen === 'workflow' && route.execution.kind === 'at-rest') ||
      stoppedOrStopping() ||
      activeApply() !== undefined
    )
      return { immediate: goHome, deferred: goHome };
    if (stopSheetReachable())
      return {
        immediate: () => {
          deps.requestStopNow();
          if (input.length > 1 && input.split('').every((char) => char === '\x1b'))
            requestLeaveSession();
        },
        deferred: openStopSheet,
      };
    if (!lifecycleStore.get().cancelled) return null;
    return { immediate: goHome, deferred: goHome };
  };

  useInput(
    (input, key) => {
      if (!key.escape) return;
      // A pasted blob can carry a raw `\x1b`; ignore it while a bracketed paste is in flight.
      if (getActiveFilteredStdin()?.isPasteActive()) return;
      const press = escapePress(input);
      // A plan card comment cancels and an open planner question panel closes on the first esc. An
      // esc typed ahead of a panel that just opened is not aimed at it: the panel stays.
      const prompt = questionPromptStore.get();
      const first = reviewCommenting
        ? cancelReviewComment
        : (prompt.questions?.length ?? 0) > 0 &&
            Date.now() - prompt.openedAt >= PROMPT_TYPEAHEAD_GRACE_MS
          ? questionPromptStore.close
          : undefined;
      if (first !== undefined) {
        // Two presses inside the debounce read as the slow pair: the first step, then the ladder's.
        runDeferredEscape(
          input,
          () => {
            first();
            press?.deferred();
          },
          first,
        );
        return;
      }
      if (press !== null) runDeferredEscape(input, press.immediate, press.deferred);
    },
    {
      isActive:
        route.screen === 'workflow' &&
        !isOpen &&
        !overlayExclusive &&
        !promptPending &&
        !completionOpen &&
        !sessionPreparationActive,
    },
  );

  // Any non-ESC byte cancels a deferred arm: it means the prior `\x1b` was the head
  // of a split escape sequence (e.g. an arrow key over a slow link), not a lone press.
  useInput((_input, key) => {
    if (!key.escape) cancelEscapeAction();
  });

  useInput(
    (_input, key) => {
      if (!key.escape) return;
      if (overlayActive === 'stop-sheet') {
        overlayStore.close();
        if (
          stoppedOrStopping() ||
          (route.screen === 'workflow' && route.execution.kind === 'at-rest')
        )
          requestLeaveSession();
        else deps.requestStopNow();
        return;
      }
      overlayStore.close();
    },
    { isActive: isOpen && !overlayExclusive && overlayClosesOnGlobalEscape },
  );

  useInput(
    (input, key) => {
      const shortcut = handleShortcutKeys(input, key, route);
      if (shortcut.type !== 'none') {
        applyAction(shortcut, exitOnce, deps);
        return;
      }
    },
    {
      isActive: !isOpen && !promptPending && !sessionPreparationActive,
    },
  );
}

function handleShortcutKeys(
  input: string,
  key: Key,
  route: ReturnType<typeof routerStore.get>,
): AppKeyAction {
  const screen = route.screen;
  if (key.ctrl && input === COMMAND_PALETTE_KEY)
    return { type: 'open-overlay', overlay: 'command-palette' };
  if (key.ctrl && input === 's' && screen === 'home')
    return { type: 'open-overlay', overlay: 'skills' };
  if (input === '\x1f' || (key.ctrl && input === '/'))
    return { type: 'open-overlay', overlay: 'help' };
  if (key.ctrl && input === ',') return { type: 'open-overlay', overlay: 'settings' };
  if (key.ctrl && input === 'q') return { type: 'quit' };
  return NONE;
}
