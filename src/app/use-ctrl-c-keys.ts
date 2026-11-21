import type { ExitTui } from '../stores/workflow/departure.js';
import { useEffect, useRef } from 'react';
import { useInput, useStdin } from 'ink';
import { stopInProgress, stopStore, stoppedOrStopping } from '../stores/workflow/stop.js';
import { feedbackStore } from '../stores/ui/feedback.js';
import { overlayStore } from '../stores/ui/overlay.js';
import { composerDraftStore } from '../stores/ui/composer-draft.js';
import { composerLiveStore } from '../stores/ui/composer-live.js';
import type { RouteData } from '../stores/navigation/router.js';
import { getActiveFilteredStdin } from '../lib/terminal/filtered-stdin/active.js';
import { activeApply } from '../engine/orchestrator/session-lifecycle/shutdown.js';
import type { CopyOutcome } from '../lib/clipboard/copy.js';
import { formatCopyResult } from '../core/runtime/commands/types.js';
import type { AppKeyDeps } from './keys.js';

interface UseCtrlCKeysOptions {
  route: RouteData;
  exit: ExitTui;
  deps: Pick<AppKeyDeps, 'requestQuit' | 'requestStopNow'>;
}

/**
 * Ctrl+C stops a live run, clears an idle draft, or arms quit on an empty prompt.
 * Returns the exit that runs once.
 */
export function useCtrlCKeys({ route, exit, deps }: UseCtrlCKeysOptions): ExitTui {
  const { stdin } = useStdin();
  const quitUntil = useRef(0);
  const copyRevision = useRef(0);
  const quitTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const exited = useRef(false);
  const exitOnce: ExitTui = (outcome) => {
    if (!exited.current) {
      exited.current = true;
      exit(outcome);
    }
  };
  const clearQuitHint = () => {
    copyRevision.current++;
    quitUntil.current = 0;
    clearTimeout(quitTimer.current);
    if (feedbackStore.get().message === 'Press ctrl+c again to quit') feedbackStore.setInfo(null);
  };
  const armQuit = () => {
    copyRevision.current++;
    clearTimeout(quitTimer.current);
    quitUntil.current = Date.now() + 2000;
    feedbackStore.setInfo('Press ctrl+c again to quit');
    quitTimer.current = setTimeout(clearQuitHint, 2000);
  };

  const sessionProject = route.screen === 'workflow' ? route.run.ref.projectDir : null;
  const sessionId = route.screen === 'workflow' ? route.run.ref.sessionId : null;
  const localExecution =
    route.screen === 'workflow' && route.execution.kind === 'local'
      ? route.execution.prepared
      : null;
  useEffect(() => {
    clearQuitHint();
    return clearQuitHint;
  }, [route.screen, sessionProject, sessionId]);
  useEffect(() => {
    if (localExecution !== null) clearQuitHint();
  }, [localExecution]);
  useEffect(
    () =>
      stopStore.subscribe(() => {
        if (stopStore.get().intent === 'none') clearQuitHint();
      }),
    [],
  );

  useEffect(() => {
    const onCopyKey = (result: Promise<CopyOutcome | undefined>) => {
      clearQuitHint();
      const revision = copyRevision.current;
      const feedback = feedbackStore.get();
      void result.then((outcome) => {
        if (
          outcome === undefined ||
          copyRevision.current !== revision ||
          feedbackStore.get() !== feedback
        )
          return;
        if (outcome === 'unavailable') feedbackStore.setError(formatCopyResult(outcome));
        else feedbackStore.setInfo(formatCopyResult(outcome));
      });
    };
    stdin.on('selection-copy', onCopyKey);
    stdin.on('paste-delivered', clearQuitHint);
    stdin.on('clipboard-paste-committed', clearQuitHint);
    return () => {
      copyRevision.current++;
      stdin.off('selection-copy', onCopyKey);
      stdin.off('paste-delivered', clearQuitHint);
      stdin.off('clipboard-paste-committed', clearQuitHint);
    };
  }, [stdin]);

  useInput((input, key) => {
    if (!key.ctrl || input !== 'c') {
      clearQuitHint();
      return;
    }
    if (getActiveFilteredStdin()?.isPasteActive()) return;
    // An Apply cannot be cut: the first press queues the quit behind it, and the byline says so.
    if (
      quitUntil.current > Date.now() ||
      stopInProgress(stopStore.get()) ||
      activeApply() !== undefined
    ) {
      clearQuitHint();
      deps.requestQuit(exitOnce);
      return;
    }
    if (
      (route.screen === 'home' ||
        (route.screen === 'workflow' && route.execution.kind === 'at-rest')) &&
      !composerLiveStore.get().empty &&
      composerDraftStore.clearOwnedDraft()
    ) {
      clearQuitHint();
      return;
    }
    armQuit();
    if (route.screen === 'workflow' && route.execution.kind !== 'at-rest' && !stoppedOrStopping()) {
      if (overlayStore.get().active === 'stop-sheet') overlayStore.close();
      deps.requestStopNow();
    }
  });

  return exitOnce;
}
