import type { RunCommandRef } from '../../../../../core/recovery/resume-command.js';
import { isDeepStrictEqual } from 'node:util';
import type { Config } from '../../../../../core/schemas/config.js';
import {
  resolveEffectiveConfig,
  type EffectiveConfigWarning,
} from '../../../../../core/config/runtime/effective-config.js';
import type { CLIOverrides } from '../../../../../core/config/runtime/overrides/schema.js';
import type { SeatSwapCandidate } from '../../../../../core/schemas/recovery/schemas.js';
import { sameSeatCandidate, type CrewSeatId } from '../../../../../core/crew/identity.js';
import { CREW_SEAT_ROLES } from '../../../../../core/crew/seats.js';
import type { WorkflowState } from '../../../../../core/schemas/workflow/state.js';
import type { EventBus } from '../../../../events/types.js';
import { prepareExecution } from '../../../../runners/prepare-execution/prepare.js';
import type { PreparationOutcome } from '../../../../runners/prepare-execution/prepared.js';
import type { PreparationPolicy } from '../../../../runners/prepare-execution/types.js';
import { recordSeatOfRecord } from '../../../../../core/config/load/record-seat.js';
import { commitSeatSwitch } from './commit.js';
import { seatRunnerValue } from './plan.js';
import { planSwitchSeatRecoveryAction, type SeatSwitchPlan } from './plan.js';
import type { ApplyRecoveryActionOptions, RecoveryActionBlockedCode } from '../../actions/types.js';
import { seatCandidateOfRunner } from './config.js';
import { withAtRestSession } from '../../../run/liveness.js';
import { readRecoveryActionState } from '../../actions/shared.js';
import { readSeatOfRecord, resolveRecoverySeat } from '../of-record.js';

type UnswitchedOutcome =
  | { outcome: 'aborted' | 'conflict' }
  | {
      outcome: 'unadmitted';
      preparation: Extract<PreparationOutcome, { kind: 'blocked' | 'failed' }>;
    };

export type SwitchSeatResumeResult =
  | Readonly<{
      kind: 'blocked';
      state: WorkflowState;
      code: RecoveryActionBlockedCode;
      message: string;
    }>
  | Readonly<{
      kind: 'switched';
      state: WorkflowState;
      seat: CrewSeatId;
      candidate: SeatSwapCandidate;
      config: Config;
      wroteConfig: boolean;
      preparation: Extract<PreparationOutcome, { kind: 'prepared' }>;
    }>
  | Readonly<
      {
        kind: 'unswitched';
        state: WorkflowState;
        seat: CrewSeatId;
        candidate: SeatSwapCandidate;
        config: Config;
      } & UnswitchedOutcome
    >;

export type SwitchSeatResumeInput = Readonly<
  RunCommandRef & {
    state: WorkflowState;
    bus: EventBus;
    config: Config;
    candidate?: SeatSwapCandidate | undefined;
    selection?: 'command' | 'offer' | undefined;
    configOverrides?: CLIOverrides | undefined;
    configWarnings?: readonly EffectiveConfigWarning[] | undefined;
    policy: Extract<PreparationPolicy, { purpose: 'resume' }>;
    signal: AbortSignal;
    prepare?: typeof prepareExecution | undefined;
    configure?: ((plan: SeatSwitchPlan) => Config) | undefined;
    /** The one-seat writer; a test drives a conflict or an abort here. */
    writeSeat?: typeof recordSeatOfRecord | undefined;
  }
>;

function unswitched(
  input: SwitchSeatResumeInput,
  plan: SeatSwitchPlan,
  outcome: UnswitchedOutcome,
): SwitchSeatResumeResult {
  return {
    kind: 'unswitched',
    state: input.state,
    seat: plan.seat,
    candidate: plan.candidate,
    config: plan.switchedConfig,
    ...outcome,
  };
}

function commit(
  input: SwitchSeatResumeInput,
  plan: SeatSwitchPlan,
  choice: Parameters<typeof commitSeatSwitch>[2],
): WorkflowState {
  const opts: ApplyRecoveryActionOptions = {
    projectDir: input.projectDir,
    sessionId: input.sessionId,
    state: input.state,
    action: choice === undefined ? 'retry-same-worker' : 'switch-seat',
    bus: input.bus,
    config: input.config,
    modelCache: input.policy.modelCache,
  };
  return commitSeatSwitch(opts, plan, choice);
}

function resolveAutomaticSwitch(
  plan: SeatSwitchPlan,
  profile: string | undefined,
  overrides: CLIOverrides | undefined,
) {
  const { issue, seat, candidate, configRevision, recordedSeat, configOfRecord } = plan;
  const intent = issue.switchSeat?.auto;
  const recorded = recordedSeat && seatCandidateOfRunner(recordedSeat.runner);
  const recordedFallback = recorded !== undefined && sameSeatCandidate(recorded, candidate);
  // The start flags can expire without a saved runner change.
  const recordedChanged =
    configRevision !== intent?.configRevision &&
    recorded !== undefined &&
    (recordedFallback || !sameSeatCandidate(recorded, intent?.recordedFrom ?? plan.from));

  const effective =
    overrides === undefined
      ? undefined
      : resolveEffectiveConfig({
          base: configOfRecord,
          overrides,
          loaderDiagnostics: plan.loaderDiagnostics,
        });
  const config = effective?.config ?? configOfRecord;
  const current = resolveRecoverySeat(config, seat, profile);
  const role = CREW_SEAT_ROLES[seat];
  const flagsTargetSeat =
    seat !== 'build' ||
    isDeepStrictEqual(current?.identity, resolveRecoverySeat(config, 'build', undefined)?.identity);
  const selectedByFlag = flagsTargetSeat && effective?.selectedRunners.has(role) === true;
  const resolved = current && seatCandidateOfRunner(current.runner);
  if (resolved !== undefined && (selectedByFlag || recordedChanged)) {
    return {
      plan: { ...plan, candidate: resolved, switchedConfig: config },
      writesSeat: false,
      auto: !selectedByFlag && recordedFallback,
      retry: selectedByFlag && sameSeatCandidate(resolved, plan.from),
      warnings: effective?.warnings,
    };
  }

  const runner = flagsTargetSeat
    ? overrides?.[current?.identity.kind === 'review-from-plan' ? 'planner' : role]
    : undefined;
  if (runner === undefined || resolved === undefined) {
    return { plan, writesSeat: true, auto: true, retry: false, warnings: effective?.warnings };
  }
  const sameTool = resolved.tool === candidate.tool;
  const switched = resolveEffectiveConfig({
    base: plan.switchedConfig,
    overrides: {
      [role]: {
        contextLength: runner.contextLength,
        args: sameTool ? runner.args : undefined,
        outputFormat: sameTool ? runner.outputFormat : undefined,
      },
    },
  });
  return {
    plan: { ...plan, switchedConfig: switched.config },
    writesSeat: true,
    auto: true,
    retry: false,
    warnings: effective?.warnings,
  };
}

/**
 * Taking the seat swap a quota halt offered: prepare the same session on the
 * switched config, write that one seat into `config.yaml` against the revision
 * the halt read, and only then resolve the pending recovery.
 *
 * The order is the contract. A preparation the operator stopped, an admission
 * that failed, or a config that changed underneath the halt writes nothing and
 * leaves the halt pending with its intent; a completed write resolves the halt
 * with `RESTART_ATTEMPT_ON_SEAT`, records the switch in `seatSwitches` and
 * publishes `seat_switched`. A prior attempt that wrote the seat but crashed
 * before the state is re-entered here. A saved fallback finishes with no second
 * write. A saved runner change or an explicit selection takes over without
 * a write. An explicit selection of the halted runner resolves as a retry.
 * These outcomes require the saved seat to stay the same through preparation.
 *
 * The seat's runner is rebuilt the one way every runner is built — the returned
 * preparation is handed back to `runWorkflow`, whose init calls `createPlanner` /
 * `createImplementer` / `createReviewer` against that preparation's own gates.
 */
export async function switchSeatAndPrepareResume(
  input: SwitchSeatResumeInput,
): Promise<SwitchSeatResumeResult> {
  const planned = planSwitchSeatRecoveryAction({
    projectDir: input.projectDir,
    sessionId: input.sessionId,
    state: input.state,
    bus: input.bus,
    config: input.config,
    candidate: input.candidate,
    selection: input.selection,
  });
  if (!planned.ok) {
    if (planned.status === 'conflict') {
      return {
        kind: 'unswitched',
        outcome: 'conflict',
        state: input.state,
        seat: planned.seat,
        candidate: planned.candidate,
        config: input.config,
      };
    }
    return {
      kind: 'blocked',
      state: planned.state,
      code: planned.code,
      message: planned.message,
    };
  }
  const plan = planned.plan;
  const { issue, seat, configRevision, recordedSeat } = plan;
  const profile = seat === 'build' ? issue.selectedImplementerProfile : undefined;
  const prepare = input.prepare ?? prepareExecution;
  const decision = plan.auto
    ? resolveAutomaticSwitch(plan, profile, input.configOverrides)
    : { plan, writesSeat: true, auto: false, retry: false, warnings: undefined };
  const { plan: proposed } = decision;
  const selected =
    input.configure === undefined
      ? proposed
      : { ...proposed, switchedConfig: input.configure(proposed) };
  const preparation = await prepare({
    existingSession: { projectDir: input.projectDir, sessionId: input.sessionId },
    feature: input.state.feature,
    effectiveConfig: selected.switchedConfig,
    configWarnings: decision.warnings ?? input.configWarnings ?? [],
    policy: input.policy,
    signal: input.signal,
    resumeState: input.state,
  });
  if (preparation.kind === 'aborted') return unswitched(input, plan, { outcome: 'aborted' });
  if (preparation.kind !== 'prepared')
    return unswitched(input, plan, { outcome: 'unadmitted', preparation });
  if (input.signal.aborted) return unswitched(input, plan, { outcome: 'aborted' });

  return withAtRestSession(input, async () => {
    if (input.signal.aborted) return unswitched(input, plan, { outcome: 'aborted' });
    const current = { ...input, state: readRecoveryActionState(input, input.state) };
    // Without a config of record, the state and the admitted config carry the switch.
    const wroteConfig = decision.writesSeat && configRevision !== undefined;
    if (!decision.writesSeat) {
      const visible = readSeatOfRecord({
        projectDir: input.projectDir,
        config: input.config,
        seat,
        implementerProfile: profile,
      });
      if (
        visible.kind === 'read-failed' ||
        visible.configRevision === undefined ||
        !isDeepStrictEqual(resolveRecoverySeat(visible.config, seat, profile), recordedSeat)
      ) {
        return unswitched(current, plan, { outcome: 'conflict' });
      }
    } else if (wroteConfig) {
      try {
        const written = await (input.writeSeat ?? recordSeatOfRecord)(
          input.projectDir,
          { seat, profile },
          seatRunnerValue(plan.auto ? plan.switchedConfig : selected.switchedConfig, seat, profile),
          configRevision,
          input.signal,
        );
        if (written !== 'saved') return unswitched(current, plan, { outcome: 'conflict' });
      } catch (cause) {
        if (!input.signal.aborted || cause !== input.signal.reason) throw cause;
        return unswitched(current, plan, { outcome: 'aborted' });
      }
    }
    const choice = decision.retry
      ? undefined
      : { auto: decision.auto, configRevision: configRevision ?? '' };
    const state = commit(current, selected, choice);
    return {
      kind: 'switched',
      state,
      seat,
      candidate: selected.candidate,
      config: selected.switchedConfig,
      wroteConfig,
      preparation,
    };
  });
}
