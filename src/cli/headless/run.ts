import { headlessFlag } from '../../core/recovery/resume-command.js';
import { configuredReviewerRunner } from '../../core/config/accessors/reviewer-runner.js';
import type { CLIOverrides } from '../../core/config/runtime/overrides/schema.js';
import { resolveReviewCadence } from '../../core/config/runtime/resolve.js';
import type { Config } from '../../core/schemas/config.js';
import { allBriefsSkipped } from '../../core/schemas/task.js';
import { deriveRunStatus } from '../../core/sessions/run/status.js';
import type { SkillMeta } from '../../core/skills/types.js';
import { canAnswerPlanningRoundWithDefaults } from '../../core/state/planning-conversation.js';
import type { SeatDownPolicy } from '../../core/types/config-options.js';
import { plainUserMessage } from '../../core/types/user-input.js';
import { boundEngineEventForConsumer } from '../../engine/events/bound.js';
import { createEventBus } from '../../engine/events/bus.js';
import type { EventBus } from '../../engine/events/types.js';
import type { Implementer } from '../../engine/implementers/types.js';
import { drainRunFailureHooks } from '../../engine/orchestrator/run/init/sinks.js';
import { runWorkflow } from '../../engine/orchestrator/run/workflow.js';
import type { Planner } from '../../engine/planners/types.js';
import type { prepareExecution } from '../../engine/runners/prepare-execution/prepare.js';
import type { PreparationPolicy } from '../../engine/runners/prepare-execution/types.js';
import type { PreparedExecution } from '../../engine/runners/prepare-execution/prepared.js';
import {
  createProcessScope,
  killProcessScope,
  type ProcessScope,
} from '../../lib/process/registry.js';
import { installTerminalOutputErrorGuard } from '../../lib/terminal/control.js';
import { modelCacheStore } from '../../stores/discovery/model-cache/state.js';
import { attachmentsStore } from '../../stores/workflow/attachments.js';
import { cliError } from '../errors.js';
import {
  recordWriterFor,
  emitRecoveryAndFailIfPending,
  emitReadyToApply,
  failIfFinalReviewFailed,
  failIfSessionFailed,
  failIfFinalReviewIncomplete,
  failIfSessionInterrupted,
} from './outcome.js';
import {
  loadOwnedState,
  publishHandoffNotice,
  takeDecidedStep,
  takeResumePreflight,
} from './recovery-step.js';
import { takeAutomaticSeatSwap } from './seat-swap.js';
import { withHeadlessStop, writeRunStopped } from './stop.js';
import type { HeadlessRun } from './types.js';

function buildNoopSinks() {
  return {
    setAbortHandler: () => undefined,
    setQueueHandler: () => undefined,
  };
}

export interface RunHeadlessOptions {
  prepared: PreparedExecution;
  resumeOverrides?: CLIOverrides | undefined;
  /** The signal scope of a JSON command that already opened its stream. */
  invocationSignal?: AbortSignal | undefined;
  /** `--plain`: render the run as plain lines instead of NDJSON records. */
  plain?: boolean | undefined;
  /** `--skills`: the resolved skills every seat of this run carries. */
  selectedSkills?: SkillMeta[] | undefined;
  /** `--on-seat-down`: how a seat-down halt is answered. Unset defers to the seat's fallback. */
  onSeatDown?: SeatDownPolicy | undefined;
  /** `--allow-unverified-auth`: admit a swapped-in seat on unverified auth as the first run did. */
  allowUnverifiedAuth?: boolean | undefined;
  allowProtectedWrites?: boolean | undefined;
  _planner?: Planner | undefined;
  _implementer?: Implementer | undefined;
  /** Tests: the preparation the seat swap drives, so no real engine is needed. */
  _prepare?: typeof prepareExecution | undefined;
}

/** Whether any seat — the three live ones and every build profile — declares a fallback. */
export function configDeclaresFallback(config: Config): boolean {
  const reviewer = configuredReviewerRunner(config);
  const runners = [
    config.planner,
    config.implementer,
    ...(reviewer !== undefined ? [reviewer] : []),
    ...Object.values(config.implementerProfiles?.profiles ?? {}),
  ];
  return runners.some((runner) => runner.fallback !== undefined);
}

/**
 * The terms the swapped-in seat is admitted under: the run's own, as a headless
 * resume. The seat swap is the run loop's re-entry, so it prepares the way the
 * first headless admission did — hooks and repo runners as the run had them,
 * unverified auth only when the operator asked for it.
 */
function headlessResumePolicy(
  prepared: PreparedExecution,
  allowUnverifiedAuth: boolean,
): Extract<PreparationPolicy, { purpose: 'resume' }> {
  return {
    purpose: 'resume',
    interaction: 'headless',
    allowRepoRunners: prepared.runtime.allowRepoRunners,
    allowHooks: prepared.runtime.allowHooks,
    unverifiedAuth: allowUnverifiedAuth ? 'allowed' : 'denied',
    modelCache: modelCacheStore,
  };
}

/** One workflow pass on the run's preparation; under `--plain` it keeps the pass's last error. */
async function runPass(
  run: HeadlessRun,
  options: RunHeadlessOptions,
  signal: AbortSignal,
  workflow: { eventBus: EventBus; failureHookScope: ProcessScope },
): Promise<void> {
  run.lastError = undefined;
  await runWorkflow({
    ...workflow,
    prepared: run.prepared,
    headless: true,
    sinks: buildNoopSinks(),
    modelCache: modelCacheStore,
    drainPendingAttachments: () => attachmentsStore.drain(),
    signal,
    ...(run.plain && {
      plain: true,
      tuiSink: (event) => {
        if (event.type !== 'error') return;
        const bounded = boundEngineEventForConsumer(event, 'stdout-text');
        if (bounded.type === 'error') run.lastError = bounded.message;
      },
    }),
    selectedSkills: options.selectedSkills,
    _planner: options._planner,
    _implementer: options._implementer,
    savedState: run.savedState,
    callbacks: {
      onApprovalNeeded: async (type) => ({
        approved: true,
        unattended: true,
        ...(type === 'plan' &&
          options.allowProtectedWrites === true && { allowProtectedWrites: true }),
      }),
      onPlannerReply: async (conversation) =>
        canAnswerPlanningRoundWithDefaults(conversation) ? plainUserMessage('') : undefined,
      onComplete: () => undefined,
    },
  });
}

export async function runHeadless(options: RunHeadlessOptions): Promise<void> {
  if (options.invocationSignal !== undefined)
    return runHeadlessPasses(options, options.invocationSignal);

  installTerminalOutputErrorGuard();
  await withHeadlessStop((signal) => runHeadlessPasses(options, signal));
}

async function runHeadlessPasses(options: RunHeadlessOptions, signal: AbortSignal): Promise<void> {
  const ref = options.prepared.session.ref;
  const { projectDir, sessionId } = ref;
  const run: HeadlessRun = {
    ref,
    plain: options.plain === true,
    onSeatDown: options.onSeatDown,
    writeRecord: recordWriterFor(options.plain === true),
    prepared: options.prepared,
    savedState: options.prepared.runtime.resumeState,
    lastError: undefined,
  };

  if (options.onSeatDown === 'switch' && !configDeclaresFallback(options.prepared.config)) {
    throw cliError(
      '`--on-seat-down switch` needs a seat that declares `fallback`; this config declares none.',
      2,
    );
  }

  const swapPolicy = headlessResumePolicy(options.prepared, options.allowUnverifiedAuth === true);
  const workflow = { eventBus: createEventBus(), failureHookScope: createProcessScope() };
  let resumeOverrides = options.resumeOverrides;
  let fallbackNoticePublished = false;
  try {
    while (!signal.aborted) {
      fallbackNoticePublished = await takeAutomaticSeatSwap(
        run,
        swapPolicy,
        signal,
        options._prepare,
        resumeOverrides,
      );
      resumeOverrides = undefined;
      if (signal.aborted) break;
      if ((await takeResumePreflight(run)) || signal.aborted) break;
      await runPass(run, options, signal, workflow);
      if (signal.aborted) break;

      // Another seat went down with its own intent, or a halt has a decided step: take it and
      // re-enter. The loop ends when neither is pending.
      const next = loadOwnedState(run.ref);
      if (options.onSeatDown !== 'halt' && next?.pendingRecovery?.switchSeat?.auto !== undefined)
        continue;
      const decided = await takeDecidedStep(run, next);
      if (decided?.ok !== true || decided.status === 'closed') break;
      run.savedState = decided.state;
    }
  } finally {
    try {
      if (!signal.aborted) await drainRunFailureHooks(workflow.eventBus);
    } finally {
      await killProcessScope(workflow.failureHookScope);
    }
  }

  if (signal.aborted) {
    const state = loadOwnedState(run.ref);
    if (!fallbackNoticePublished) await publishHandoffNotice(run, state);
    if (
      state !== null &&
      deriveRunStatus({ state, liveness: 'not-alive', reviewNone: false }).kind === 'open'
    )
      writeRunStopped(ref, headlessFlag(run.plain));
    return;
  }

  const finalState = loadOwnedState(run.ref);
  await publishHandoffNotice(run, finalState);
  emitRecoveryAndFailIfPending({
    state: finalState,
    ...ref,
    reviewNone: resolveReviewCadence(options.prepared.config) === 'none',
    plain: run.plain,
  });
  // A planner override can be ready to apply while its review still fails.
  const ready = emitReadyToApply(finalState, ref, headlessFlag(run.plain), run.writeRecord);
  failIfFinalReviewFailed(finalState, projectDir, sessionId, run.writeRecord);
  if (ready) return;
  const status =
    finalState === null
      ? null
      : deriveRunStatus({ state: finalState, liveness: 'not-alive', reviewNone: false });
  if (
    status?.kind === 'closed' &&
    (status.as === 'complete' ||
      (status.as === 'ended' && finalState !== null && allBriefsSkipped(finalState.tasks)))
  )
    return;
  failIfSessionFailed(finalState, sessionId, run.writeRecord, run.lastError);
  failIfFinalReviewIncomplete(finalState, sessionId, run.writeRecord);
  failIfSessionInterrupted(projectDir, sessionId, run.writeRecord);
}
