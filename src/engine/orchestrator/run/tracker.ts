import { resolveReviewCadence } from '../../../core/config/runtime/resolve.js';
import {
  messageReader,
  messageReaderFields,
  sameMessageReader,
} from '../../../core/queue/state.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { resumeStep } from '../../../core/sessions/run/status.js';
import { createInitialState } from '../../../core/state/machine.js';
import { publicationRecord, type Publication } from '../../../utils/display-text/publication.js';
import { nowIso } from '../../../utils/format/time.js';
import type { WORKFLOW_CANCEL_REASON_USER } from '../../events/workflow-cancel.js';
import { parkStoppedRun, recordLastFailure } from '../state-ops/halts.js';
import { rebaseOnPersistedWorkflowState } from '../state-ops/head.js';
import { userStopStoppedWork } from './end.js';
import type { RunTracker, ScopedRun } from './types.js';

export function trackedPhase(tracker: RunTracker, feature: string): WorkflowState['phase'] {
  return tracker.state?.phase ?? createInitialState(feature).phase;
}

// Why the run stopped belongs on the state, not in a status the exit path picks:
// the session record and every resume decision derive from it afterwards. The log names it too,
// so every surface that shows the run reads it from one fold.
export function recordFailure(
  run: ScopedRun,
  tracker: RunTracker,
  state: WorkflowState,
  message: string | Publication,
): WorkflowState {
  const step = resumeStep(state, resolveReviewCadence(run.config) === 'none');
  const next = recordLastFailure(run.ref, state, {
    step,
    message: String(message),
    at: nowIso(),
  });
  tracker.bus?.publish(
    publicationRecord({
      type: 'run_failed',
      ts: Date.now(),
      phase: next.phase,
      step,
      message,
    }),
  );
  return next;
}

// Every other abort parks the step it cut, so the run reads `open · paused`.
// A crash that never reached this point still reads `interrupted`, which is
// the honest answer for a run that had no chance to say where it stopped.
export async function parkRun(
  run: ScopedRun,
  tracker: RunTracker,
  state: WorkflowState,
): Promise<WorkflowState> {
  const latest = rebaseOnPersistedWorkflowState(run.ref, state);
  if (
    latest.closed !== undefined ||
    latest.phase === 'complete' ||
    latest.interruptedStep !== undefined ||
    latest.pendingRecovery !== undefined
  ) {
    return latest;
  }
  return parkStoppedRun(
    { ...run.ref, bus: tracker.bus },
    latest,
    resolveReviewCadence(run.config) === 'none',
  );
}

/**
 * Tells the run view who reads a message typed now, decided from the saved `state` as the queue
 * decides it, whenever the decision changes. The first call on the bus always tells it: an answer
 * to a halt between two passes, such as an accept of a task review that is too large, changes it
 * while no run follows the state.
 */
export function publishMessageReader(
  run: Pick<ScopedRun, 'config'>,
  tracker: RunTracker,
  state: WorkflowState,
  bus = tracker.bus,
): void {
  const reader = messageReader(state, resolveReviewCadence(run.config) === 'none');
  const last = tracker.messageReader;
  if (bus === undefined || (last !== null && sameMessageReader(last, reader))) return;
  tracker.messageReader = reader;
  bus.publish({
    type: 'queue_reader',
    ts: Date.now(),
    phase: state.phase,
    ...messageReaderFields(reader),
  });
}

export function publishWorkflowCancellation(
  tracker: RunTracker,
  feature: string,
  reason: typeof WORKFLOW_CANCEL_REASON_USER,
): void {
  const bus = tracker.bus;
  if (!bus) return;
  if (tracker.state !== undefined && !userStopStoppedWork(tracker.state)) return;
  bus.publish({
    type: 'workflow_cancelled',
    ts: Date.now(),
    phase: trackedPhase(tracker, feature),
    reason,
  });
}
