import { lifecycleStore } from '../../../stores/workflow/lifecycle/state.js';
import { eventsStore } from '../../../stores/workflow/events/state.js';
import { runViewStore } from '../../../stores/workflow/run-view.js';
import { terminalSizeStore } from '../../../stores/ui/terminal-size.js';
import { useStores } from '../../../stores/use-many.js';
import type { RailStageState } from '../../../core/phases/rail.js';
import type { RailForm } from '../layout/chrome-rows.js';
import { measureRailCells, resolveRailStages } from '../layout/rail-stages.js';

export function useRailStages(stages: readonly RailStageState[] | undefined) {
  const [lifecycle, events, { phase, halt, afterLastBrief }] = useStores(
    lifecycleStore,
    eventsStore,
    runViewStore,
  );
  return resolveRailStages({
    phase,
    status: lifecycle.status,
    cancelled: lifecycle.cancelled,
    pendingRecovery: halt !== null,
    events: events.events,
    recoveryAt: halt?.at ?? null,
    afterLastBrief,
    stages,
  });
}

/** The cells of the rail the header paints, for every seat line fitted beside it. */
export function useRailCells(input: {
  form?: RailForm | undefined;
  short?: boolean | undefined;
  buildBlockShown: boolean;
  stages?: readonly RailStageState[] | undefined;
}): number {
  const [{ cols }, lifecycle, eventsState, { phase, briefs, halt, afterLastBrief }] = useStores(
    terminalSizeStore,
    lifecycleStore,
    eventsStore,
    runViewStore,
  );
  return measureRailCells({
    phase,
    status: lifecycle.status,
    cancelled: lifecycle.cancelled,
    form: input.form ?? 'B',
    short: input.short ?? false,
    cols,
    tasks: briefs,
    events: eventsState.events,
    recoveryAt: halt?.at ?? null,
    afterLastBrief,
    buildBlockShown: input.buildBlockShown,
    ...(input.stages !== undefined && { stages: input.stages }),
  });
}
