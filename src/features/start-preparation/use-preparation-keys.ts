import { useInput, type Key } from 'ink';
import { useLayoutEffect, useRef, useState } from 'react';
import {
  ISOLATION_REPAIR_CHOICES,
  type PreparationProblem,
} from '../../components/preparation-problem.js';
import { preparationStore } from '../../stores/navigation/preparation.js';
import { routerStore } from '../../stores/navigation/router.js';
import { configStore } from '../../stores/project/config.js';
import { saveIsolationIfUnset } from '../../stores/project/save-setting.js';
import { completionStore } from '../../stores/ui/completion.js';
import { overlayStore, selectHasOverlay } from '../../stores/ui/overlay.js';
import { observePreparationCleanup } from './observe-cleanup.js';

export function usePreparationKeys({
  active,
  problem,
  retry,
  retryIsolation = retry,
  canRepair,
  onCancel,
}: Readonly<{
  active: boolean;
  problem: PreparationProblem | null;
  retry?: () => Promise<void>;
  retryIsolation?: (() => Promise<void>) | undefined;
  canRepair?: () => boolean;
  onCancel: () => void;
}>): void {
  const hasOverlay = overlayStore.use(selectHasOverlay);
  const completing = completionStore.use((state) => state.open);
  const attempt = preparationStore.use((state) => state);
  const selection = routerStore.currentSelection();
  const saving = useRef<typeof attempt | undefined>(undefined);
  const inputOwned = () => !selectHasOverlay(overlayStore.get()) && !completionStore.get().open;
  const isCurrent = (blocked: Extract<typeof attempt, { kind: 'blocked' }>) =>
    preparationStore.get() === blocked &&
    routerStore.isCurrentSelection(selection) &&
    configStore.get().projectDir === blocked.report.projectDir &&
    (canRepair?.() ?? true);

  const currentKeys = useRef<((input: string, key: Key) => void) | undefined>(undefined);
  const [receiveInput] = useState(() => (input: string, key: Key) => {
    currentKeys.current?.(input, key);
  });

  const handleInput = (input: string, key: Key) => {
    if (!inputOwned()) return;
    if (key.escape) onCancel();
    else if (problem && key.ctrl && input === 'd') overlayStore.open('preparation-details');
    else if (problem && retry && !key.ctrl && !key.meta) {
      if (input.toLowerCase() === 'r') observePreparationCleanup(retry());
      else if (problem.settings && input.toLowerCase() === 's') overlayStore.open('settings');
    } else if (
      problem?.isolationRepair &&
      retryIsolation &&
      key.meta &&
      !key.ctrl &&
      !key.shift &&
      !key.super &&
      !key.hyper &&
      (key.eventType === undefined || key.eventType === 'press')
    ) {
      const choice = ISOLATION_REPAIR_CHOICES.find((choice) => choice.key === input);
      if (
        !choice ||
        attempt.kind !== 'blocked' ||
        !isCurrent(attempt) ||
        saving.current === attempt
      )
        return;
      saving.current = attempt;
      const operation = saveIsolationIfUnset(
        attempt.report.projectDir,
        choice.value,
        () => isCurrent(attempt) && inputOwned(),
      )
        .then(async (result) => {
          if (
            (result?.kind === 'saved' || result?.kind === 'already-configured') &&
            isCurrent(attempt)
          ) {
            await retryIsolation();
          }
        })
        .finally(() => {
          if (saving.current === attempt) saving.current = undefined;
        });
      observePreparationCleanup(operation);
    }
  };

  // Ink paints before passive input subscriptions update. Publish the handler with the notice.
  useLayoutEffect(() => {
    if (!active || hasOverlay || completing) return;
    currentKeys.current = handleInput;
    return () => {
      currentKeys.current = undefined;
    };
  });
  useInput(receiveInput);
}
