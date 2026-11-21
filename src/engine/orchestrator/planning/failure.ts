import { planningMutationError } from '../../planners/mutation-error.js';
import { settleMidCallDeliveries } from '../queue/mid-call.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { PlanningPhaseResult } from './types.js';
import type { PlannerCallbacksContext } from '../types.js';
import { publishError } from '../publish/notice.js';
import { workflowCancelledReasonFromSignal } from '../../events/workflow-cancel.js';
import { parkStoppedRun } from '../state-ops/halts.js';
import { rebaseOnPersistedWorkflowState } from '../state-ops/head.js';
import {
  diagnosePlannerCallFailure,
  plannerCallHaltIssue,
  plannerHaltRow,
} from '../recovery/planner-call-failure.js';
import {
  apiContextRecoveryFacts,
  missingContextWords,
  readApiContextDiagnostic,
} from '../../providers/api/context-diagnostic.js';
import { labelError, toErrorMessage } from '../../../utils/format/errors.js';
import { isAbortError } from '../../../utils/abort.js';
import { recoveryActionLabel } from '../../../core/recovery/action-label.js';
import { sessionError } from '../../../core/sessions/errors.js';
import { resolveReviewCadence } from '../../../core/config/runtime/resolve.js';
import { haltForPlanningMutation, raisePlanningHalt } from './halt.js';

function hasNewRecovery(
  state: WorkflowState,
  previous: WorkflowState,
  signal: AbortSignal | undefined,
): boolean {
  return (
    state.pendingRecovery !== undefined &&
    (state.pendingRecovery.id !== previous.pendingRecovery?.id ||
      planningMutationError.isUnexpectedMutations(signal?.reason))
  );
}

export async function handlePlanningFailure(opts: {
  err: unknown;
  projectDir: string;
  sessionId: string;
  state: WorkflowState;
  wctx: PlannerCallbacksContext;
}): Promise<Extract<PlanningPhaseResult, { disposition: 'terminal' }>> {
  const { err, projectDir, sessionId, state, wctx } = opts;
  const ref = { projectDir, sessionId };
  await settleMidCallDeliveries(ref);
  const latest = rebaseOnPersistedWorkflowState(ref, state);
  if (hasNewRecovery(latest, state, wctx.signal)) {
    return { disposition: 'terminal', state: latest, outcome: 'halted' };
  }
  if (
    latest.closed === undefined &&
    wctx.signal?.aborted &&
    planningMutationError.isUnexpectedMutations(err)
  ) {
    const halted = await haltForPlanningMutation(wctx, latest, err);
    return {
      disposition: 'terminal',
      state: halted,
      outcome: halted.closed === undefined ? 'halted' : 'closed',
    };
  }

  // A user abort is not a failure: the step it cut is recorded so the run picks
  // up there, and the run stays open. Only the operator aborts the workflow
  // signal, and a CLI or API runner wraps that abort in its own call error, so
  // the signal decides; a runner's own timeout never aborts it.
  if (isAbortError(err) || wctx.signal?.aborted === true) {
    // End run closes the run behind this branch and keeps no park, so a stop row here would sit
    // in a closed run's log inviting a retry.
    const ending = workflowCancelledReasonFromSignal(wctx.signal) !== undefined;
    return {
      disposition: 'terminal',
      state: ending
        ? latest
        : await parkStoppedRun(
            { ...ref, bus: wctx.bus },
            latest,
            resolveReviewCadence(wctx.config) === 'none',
          ),
      outcome: ending ? 'cancelled' : 'interrupted',
    };
  }

  // End run on the plan card closed the run before its save failed to confirm: a closed run
  // takes no halt, so the failure is only reported.
  if (latest.closed !== undefined) {
    publishError({ bus: wctx.bus, phase: latest.phase, message: toErrorMessage(err) });
    return { disposition: 'terminal', state: latest, outcome: 'closed' };
  }

  if (sessionError.isLocalSaveFailure(err)) throw err;

  // A packet the seat was never given is read off the error's own data before
  // any wording is inspected: an auth or quota heuristic run over this sentence
  // would answer a call that was never dispatched with a login command.
  const contextDiagnostic = readApiContextDiagnostic(err);
  const diagnosis =
    contextDiagnostic === null
      ? diagnosePlannerCallFailure({
          err,
          label: 'Planning failed',
          runner: wctx.config.planner,
          seat: 'plan',
        })
      : { failure: 'call-failed' as const, message: labelError('Planning failed', err) };
  const lookup = await plannerCallHaltIssue({
    projectDir,
    modelCache: wctx.modelCache,
    signal: wctx.signal,
    config: wctx.config,
    diagnosis,
    phase: latest.phase,
    seatSwitches: latest.seatSwitches,
    swap: { seat: 'plan', runner: wctx.config.planner },
    ...(contextDiagnostic !== null && {
      details: [
        ...(contextDiagnostic.missingSections.length > 0
          ? [`Missing: ${missingContextWords(contextDiagnostic.missingSections)}`]
          : []),
        `Pick a plan seat with a larger context in /crew plan, then choose ${recoveryActionLabel('retry-same-worker')}.`,
      ],
      // The estimates stay in facts: `details[]` renders inline and truncates.
      facts: apiContextRecoveryFacts(contextDiagnostic),
    }),
  }).then(
    (issue) => ({ ok: true as const, issue }),
    (cause: unknown) => ({ ok: false as const, cause }),
  );

  await settleMidCallDeliveries(ref);
  const current = rebaseOnPersistedWorkflowState(ref, latest);
  if (hasNewRecovery(current, latest, wctx.signal)) {
    return { disposition: 'terminal', state: current, outcome: 'halted' };
  }
  if (current.closed !== undefined) {
    return { disposition: 'terminal', state: current, outcome: 'closed' };
  }
  if (!lookup.ok) throw lookup.cause;

  const notice =
    'resetsAt' in diagnosis
      ? {
          message: plannerHaltRow(lookup.issue, diagnosis),
          resetAt: diagnosis.resetsAt?.toISOString(),
        }
      : { message: diagnosis.message };
  publishError({ bus: wctx.bus, phase: current.phase, ...notice });

  return {
    disposition: 'terminal',
    state: raisePlanningHalt(wctx, current, lookup.issue),
    outcome: 'halted',
  };
}
