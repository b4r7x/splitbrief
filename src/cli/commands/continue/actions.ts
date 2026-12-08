import { fieldPublication } from '../../../utils/display-text/publication.js';
import { createHookSink } from '../../../engine/hooks/sink.js';
import { runCodeDir } from '../../../engine/orchestrator/kept-work.js';
import {
  invocationFlag,
  headlessFlag,
  type RunCommandRef,
} from '../../../core/recovery/resume-command.js';
import {
  CONFIRM_PHRASE,
  USER_DENIED_REASON,
  type TieredApprovalRequest,
  type TieredApprovalResponse,
} from '../../../core/approval/types.js';
import { WORKFLOW_CANCEL_REASON_USER } from '../../../engine/events/workflow-cancel.js';
import { stripTerminalControls } from '../../../utils/display-text/sanitize.js';
import { promptForLine } from '../../custom-runner-prompts.js';
import { CONFIG_RELATIVE_PATH } from '../../../core/config/load/document.js';
import { loadConfig } from '../../../core/config/load/io.js';
import { configError } from '../../../core/config/errors.js';
import {
  pickDefaultProfileName,
  readImplementerProfileConfig,
  updateDefaultImplementerConfig,
  updateNamedImplementerConfig,
} from '../../../core/config/accessors/implementer-profiles.js';
import { resolveEffectiveConfig } from '../../../core/config/runtime/effective-config.js';
import { workflowOptsToCLIOverrides } from '../../../core/config/runtime/overrides/from-options.js';
import { resolveReviewCadence } from '../../../core/config/runtime/resolve.js';
import { CREW_SEAT_LABELS, type CrewSeatId } from '../../../core/crew/identity.js';
import { CREW_SEAT_ROLES } from '../../../core/crew/seats.js';
import { acceptedSentence } from '../../../core/review/accepted.js';
import type { Config } from '../../../core/schemas/config.js';
import type { SeatSwapCandidate } from '../../../core/schemas/recovery/schemas.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { WorkflowOpts } from '../../../core/types/config-options.js';
import { deriveRunStatus } from '../../../core/sessions/run/status.js';
import { switchSeatAndPrepareResume } from '../../../engine/orchestrator/recovery/seat/switch/resume.js';
import { applyRecoveryAction } from '../../../engine/orchestrator/recovery/actions/apply.js';
import { createRecoveryBus } from '../../../engine/orchestrator/recovery/bus.js';
import { endRunError } from '../../../engine/orchestrator/run/close.js';
import { withAtRestSession } from '../../../engine/orchestrator/run/liveness.js';
import { readRecoveryActionState } from '../../../engine/orchestrator/recovery/actions/shared.js';
import { endRunAtRest } from '../../../engine/orchestrator/run/end.js';
import { finalizeRunAtRest } from '../../../engine/orchestrator/session-lifecycle/finalize.js';
import type { prepareExecution } from '../../../engine/runners/prepare-execution/prepare.js';
import type { PreparationOutcome } from '../../../engine/runners/prepare-execution/prepared.js';
import { modelCacheStore } from '../../../stores/discovery/model-cache/state.js';
import { routerStore } from '../../../stores/navigation/router.js';
import type { openApprovalPrompt } from '../../../stores/prompts/approval.js';
import { addTuiEvent } from '../../../features/workflow/tui-sink.js';
import { resolveRunConfig } from '../../build-overrides.js';
import { cliError } from '../../errors.js';
import { emitReadyToApply, recordWriterFor } from '../../headless/outcome.js';
import type { RecoveryActionOption } from '../../options/continue-action.js';
import { cliPreparationPolicy } from '../../preparation.js';
import { assertResumeTerminal, ensureHeadlessHooksTrusted } from './resume.js';
import { settleReadyRun } from './settle.js';
import type { ContinueOpts, Resumed } from './types.js';

type RunActionInput = {
  sessionId: string;
  state: WorkflowState;
  opts: ContinueOpts;
};

type RecoveryActionInput = RunActionInput & {
  action: Exclude<RecoveryActionOption['action'], 'switch-seat'>;
};

function actionRef({ opts, sessionId }: RunActionInput): RunCommandRef {
  return { projectDir: opts.projectDir, sessionId, continueMode: invocationFlag(opts) };
}

function recoveryActionBus({ sessionId, opts }: RunActionInput, inRunScreen = false) {
  return createRecoveryBus({
    projectDir: opts.projectDir,
    sessionId,
    sink: (event) => {
      if (inRunScreen) {
        const route = routerStore.get();
        if (
          route.screen === 'workflow' &&
          route.run.ref.projectDir === opts.projectDir &&
          route.run.ref.sessionId === sessionId
        ) {
          addTuiEvent(event);
        }
        return;
      }
      if (event.type === 'warning') process.stderr.write(`${event.message}\n`);
      if (event.type === 'info') {
        if (opts.json === true) recordWriterFor(false)({ type: 'event', data: event });
        else process.stderr.write(`${event.message}\n`);
      }
    },
  });
}

async function askAboutProtectedWrite(
  request: TieredApprovalRequest,
): Promise<TieredApprovalResponse> {
  const answer = (
    await promptForLine(
      `${stripTerminalControls(request.actionDescription)}\nType "${CONFIRM_PHRASE}" to keep it, or "put back" to restore it. Enter cancels: `,
    )
  ).trim();
  if (answer === CONFIRM_PHRASE)
    return { decision: 'confirm', phrase: answer, reason: 'keep this version' };
  return {
    decision: 'deny',
    reason: answer === 'put back' ? USER_DENIED_REASON : WORKFLOW_CANCEL_REASON_USER,
  };
}

/**
 * A recovery action answers the pending recovery before the run re-enters: the same
 * transition the TUI panel applies, taken from the resume line an earlier halt
 * printed. A blocked action is the operator's error, not the run's.
 */
async function applyClaimedRecoveryAction(
  args: RecoveryActionInput,
  ref: RunCommandRef,
): Promise<{ state: WorkflowState; config: Config }> {
  const { projectDir, sessionId } = ref;
  const { config } = resolveRunConfig({ projectDir, opts: args.opts });
  const state = readRecoveryActionState(ref, args.state);
  const bus = recoveryActionBus(args);
  const haltHooks: Promise<void>[] = [];
  if (config.hooks?.on_halt?.length) {
    const hook = createHookSink(
      config.hooks,
      () => ({ projectDir, sessionId, workspaceDir: runCodeDir(projectDir, state.workspace) }),
      bus,
      (run) => {
        haltHooks.push(run());
      },
    );
    bus.subscribe((event) => {
      if (event.type === 'recovery_prompted') hook(event);
    });
  }
  try {
    const result = await applyRecoveryAction({
      ...ref,
      state,
      action: args.action,
      bus,
      onTieredApproval: args.opts.json || args.opts.plain ? undefined : askAboutProtectedWrite,
      config,
      modelCache: modelCacheStore,
    });
    if (!result.ok) throw cliError(fieldPublication(result, 'message', result.message), 1);
    return { state: result.state, config };
  } finally {
    await Promise.all(haltHooks);
  }
}

export function applyPendingRecoveryAction(
  args: RecoveryActionInput,
): ReturnType<typeof applyClaimedRecoveryAction> {
  const ref = actionRef(args);
  return withAtRestSession(ref, async () => {
    const resumed = await applyClaimedRecoveryAction(args, ref);
    if (resumed.state.closed !== undefined) finalizeRunAtRest({ ref, state: resumed.state });
    return resumed;
  });
}

export async function endRunAction(args: RunActionInput): Promise<Resumed> {
  const { projectDir } = args.opts;
  const bus = createRecoveryBus({
    projectDir,
    sessionId: args.sessionId,
    sink: (event) => {
      if (event.type === 'warning') process.stderr.write(`${event.message}\n`);
    },
  });
  const closure = await endRunAtRest(
    { projectDir, sessionId: args.sessionId, bus, continueMode: invocationFlag(args.opts) },
    args.state,
  ).catch((err: unknown) => {
    if (!endRunError.isApplying(err)) throw err;
    recordWriterFor(args.opts.json !== true)({ type: 'error', message: err.message });
    throw cliError(err.message, 1);
  });
  return { state: closure.state };
}

export async function acceptAsIsAction(
  args: RecoveryActionInput,
  invocationSignal?: AbortSignal,
): Promise<Resumed | undefined> {
  // Only the accept of a task review leaves the run open. That run goes on, so it needs the
  // terminal and the hook trust every continue that goes on needs, asked before the accept writes.
  if (args.state.phase === 'implementing') {
    assertResumeTerminal(args.opts);
    await ensureHeadlessHooksTrusted(args.opts.projectDir, args.opts, invocationSignal);
  }
  const ref = actionRef(args);
  return withAtRestSession(ref, async () => {
    const resumed = await applyClaimedRecoveryAction(args, ref);
    const accepted = resumed.state.acceptedAsIs;
    if (
      accepted !== undefined &&
      deriveRunStatus({ state: resumed.state, liveness: 'not-alive', reviewNone: false }).kind !==
        'open'
    ) {
      // The accept settled the run, so it gets the record every other ending gets.
      finalizeRunAtRest({
        ref,
        state: resumed.state,
      });
      process.stderr.write(`${acceptedSentence(accepted)}\n`);
      const writeRecord = recordWriterFor(args.opts.json !== true);
      if (emitReadyToApply(resumed.state, ref, headlessFlag(args.opts.plain), writeRecord))
        return undefined;
    }
    return resumed;
  });
}

export async function restoreBackupAction(
  args: RecoveryActionInput,
  invocationSignal?: AbortSignal,
): Promise<Resumed | undefined> {
  // The answered restore is finished by Apply at rest, so it reports what it put back the way
  // Apply reports what it wrote, and the run is then ready to apply.
  const answered = await applyPendingRecoveryAction(args);
  const next = await settleReadyRun({
    ref: actionRef(args),
    state: answered.state,
    action: 'apply',
    reviewNone: resolveReviewCadence(answered.config) === 'none',
    invocationSignal,
  });
  if (next === undefined) return undefined;
  return { state: next };
}

const seatSwitchFlags = {
  plan: {
    tool: 'planner',
    model: 'plannerModel',
    command: 'plannerCommand',
    args: 'plannerArgs',
    format: 'plannerOutputFormat',
    effort: 'plannerEffort',
  },
  review: {
    tool: 'reviewer',
    model: 'reviewerModel',
    command: 'reviewerCommand',
    args: 'reviewerArgs',
    format: 'reviewerOutputFormat',
    effort: 'reviewerEffort',
  },
  build: {
    tool: 'implementer',
    model: 'implementerModel',
    command: 'implementerCommand',
    args: 'implementerArgs',
    format: 'implementerOutputFormat',
    effort: undefined,
  },
} as const;

function switchedSeatOptions(
  opts: WorkflowOpts,
  seat: CrewSeatId,
  candidate: SeatSwapCandidate,
): WorkflowOpts {
  const flags = seatSwitchFlags[seat];
  const tool = opts[flags.tool] ?? (seat === 'build' ? opts.provider : undefined);
  const compatible = { ...opts };
  delete compatible[flags.tool];
  delete compatible[flags.model];
  delete compatible[flags.command];
  if (seat === 'build') {
    delete compatible.provider;
    delete compatible.model;
  }
  if (tool === undefined ? opts[flags.command] !== undefined : tool !== candidate.tool) {
    delete compatible[flags.args];
    delete compatible[flags.format];
  }
  if (candidate.effort !== undefined && flags.effort !== undefined) delete compatible[flags.effort];
  return compatible;
}

function buildRepairSettings(config: Config, profile: string | undefined) {
  const runner = readImplementerProfileConfig(config, profile);
  return {
    contextLength: runner?.contextLength,
    idleWarnMs: runner?.kind === 'api' ? undefined : runner?.idleWarnMs,
    idleKillMs: runner?.kind === 'api' ? undefined : runner?.idleKillMs,
    maxToolCalls: runner?.kind === 'api' ? undefined : runner?.maxToolCalls,
  };
}

export function prepareSeatSwitch(
  args: RunActionInput & {
    candidate: SeatSwapCandidate | undefined;
    prepare: typeof prepareExecution;
  },
) {
  const { opts, sessionId, state, prepare, candidate } = args;
  const { projectDir } = opts;
  const headless = opts.json === true || opts.plain === true;
  const issue = state.pendingRecovery;
  const profile = issue?.selectedImplementerProfile;
  const offer = issue?.switchSeat;
  const seat = offer?.seat;
  const chosen = candidate ?? offer?.candidates[0];
  const { config: initialConfig } = loadConfig(projectDir);
  const replacesFlaggedSeat = ({ implementerProfiles }: Config) =>
    seat !== 'build' ||
    profile === undefined ||
    implementerProfiles === undefined ||
    profile === pickDefaultProfileName(implementerProfiles);
  const options =
    seat !== undefined && chosen !== undefined && replacesFlaggedSeat(initialConfig)
      ? switchedSeatOptions(opts, seat, chosen)
      : opts;
  const initialSettings = new Map(Object.entries(buildRepairSettings(initialConfig, profile)));

  return {
    options,
    async prepare(
      signal: AbortSignal,
      onTieredApproval?: typeof openApprovalPrompt,
    ): Promise<PreparationOutcome> {
      signal.throwIfAborted();
      const { config: saved, loaderDiagnostics, revision } = loadConfig(projectDir);
      const role = seat === undefined ? undefined : CREW_SEAT_ROLES[seat];
      const overrides = workflowOptsToCLIOverrides(opts);
      const replaces = role !== undefined && replacesFlaggedSeat(saved);
      if (replaces) {
        delete overrides[role];
        if (role === 'planner') delete overrides.plannerEffort;
        if (role === 'reviewer') delete overrides.reviewerEffort;
      }
      const { config, warnings } = resolveEffectiveConfig({
        base: saved,
        overrides,
        loaderDiagnostics,
      });
      const result = await switchSeatAndPrepareResume({
        continueMode: invocationFlag(opts),
        projectDir,
        sessionId,
        state,
        config,
        configWarnings: warnings,
        candidate,
        selection: 'command',
        bus: recoveryActionBus(args, onTieredApproval !== undefined),
        policy: cliPreparationPolicy({
          purpose: 'resume',
          interaction: headless ? 'headless' : 'interactive',
          opts,
          signal,
          onTieredApproval,
        }),
        signal,
        configure: ({ seat, switchedConfig, configRevision }) => {
          if (seat !== 'build' || headless || revision?.rawSha256 !== configRevision) {
            return switchedConfig;
          }
          // Settings edited during repair apply to the requested BUILD seat.
          const current = buildRepairSettings(saved, profile);
          const updates = Object.fromEntries(
            Object.entries(current).filter(
              ([key, value]) => value !== undefined && value !== initialSettings.get(key),
            ),
          );
          const update = (runner: Config['implementer']) => ({ ...runner, ...updates });
          if (profile === undefined || switchedConfig.implementerProfiles === undefined) {
            return updateDefaultImplementerConfig(switchedConfig, update);
          }
          const updated = updateNamedImplementerConfig(switchedConfig, profile, update);
          if (updated === null) throw configError.profileNotFound(profile);
          return updated;
        },
        prepare: (input) => {
          if (seat === undefined || chosen === undefined || !replaces) return prepare(input);
          const compatible = workflowOptsToCLIOverrides(switchedSeatOptions(opts, seat, chosen));
          const effective = resolveEffectiveConfig({
            base: input.effectiveConfig,
            overrides: {
              [role]: compatible[role],
              ...(role === 'planner' && { plannerEffort: compatible.plannerEffort }),
              ...(role === 'reviewer' && { reviewerEffort: compatible.reviewerEffort }),
            },
          });
          return prepare({
            ...input,
            effectiveConfig: effective.config,
            configWarnings: [...input.configWarnings, ...effective.warnings],
          });
        },
      });
      if (result.kind === 'blocked') return { kind: 'failed', error: cliError(result.message, 1) };
      if (result.kind === 'unswitched') {
        if (result.outcome === 'unadmitted') return result.preparation;
        if (result.outcome === 'aborted') return { kind: 'aborted' };
        return {
          kind: 'failed',
          error: cliError(
            'The config changed during the seat switch. Open the run again and retry.',
            1,
          ),
        };
      }
      if (result.wroteConfig)
        console.warn(`${CREW_SEAT_LABELS[result.seat]} seat recorded in ${CONFIG_RELATIVE_PATH}`);
      signal.throwIfAborted();
      const { execution } = result.preparation;
      return {
        kind: 'prepared',
        execution: { ...execution, runtime: { ...execution.runtime, resumeState: result.state } },
      };
    },
  };
}
