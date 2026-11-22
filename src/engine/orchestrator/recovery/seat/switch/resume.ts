import { isDeepStrictEqual } from 'node:util';
import type { Config } from '../../../../../core/schemas/config.js';
import type { EffectiveConfigWarning } from '../../../../../core/config/runtime/effective-config.js';
import type { SeatSwapCandidate } from '../../../../../core/schemas/recovery/schemas.js';
import { sameSeatCandidate, type CrewSeatId } from '../../../../../core/crew/identity.js';
import type { WorkflowState } from '../../../../../core/schemas/workflow/state.js';
import type { EventBus } from '../../../../events/types.js';
import { prepareExecution } from '../../../../runners/prepare-execution/prepare.js';
import type { PreparationOutcome } from '../../../../runners/prepare-execution/prepared.js';
import type { PreparationPolicy } from '../../../../runners/prepare-execution/types.js';
import { recordSeatOfRecord } from '../../../../../core/config/load/record-seat.js';
import { commitSeatSwitch } from './commit.js';
import { seatRunnerValue } from './plan.js';
import { planSwitchSeatRecoveryAction, type SeatSwitchPlan } from './plan.js';
import type { RecoveryActionBlockedCode } from '../../actions/types.js';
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

export type SwitchSeatResumeInput = Readonly<{
  projectDir: string;
  sessionId: string;
  state: WorkflowState;
  bus: EventBus;
  config: Config;
  candidate?: SeatSwapCandidate | undefined;
  selection?: 'command' | 'offer' | undefined;
  configWarnings?: readonly EffectiveConfigWarning[] | undefined;
  policy: Extract<PreparationPolicy, { purpose: 'resume' }>;
  signal: AbortSignal;
  prepare?: typeof prepareExecution | undefined;
  configure?: ((plan: SeatSwitchPlan) => Config) | undefined;
  /** The one-seat writer; a test drives a conflict or an abort here. */
  writeSeat?: typeof recordSeatOfRecord | undefined;
}>;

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
  configRevision: string,
  auto: boolean,
): WorkflowState {
  const opts = {
    projectDir: input.projectDir,
    sessionId: input.sessionId,
    state: input.state,
    action: 'switch-seat' as const,
    bus: input.bus,
    config: input.config,
    modelCache: input.policy.modelCache,
  };
  return commitSeatSwitch(opts, plan, { auto, configRevision });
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
 * before the state is re-entered here: the seat of record equal to the candidate
 * finishes the move with no second write, and a different seat of record drops
 * the intent and resolves onto what the config now names. Both outcomes require
 * the recorded seat to stay the same through preparation.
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
  const { issue, seat, candidate } = plan;
  const profile = issue.selectedImplementerProfile;
  const prepare = input.prepare ?? prepareExecution;
  const runPrepare = (config: Config): Promise<PreparationOutcome> =>
    prepare({
      existingSession: { projectDir: input.projectDir, sessionId: input.sessionId },
      feature: input.state.feature,
      effectiveConfig: config,
      configWarnings: input.configWarnings ?? [],
      policy: input.policy,
      signal: input.signal,
      resumeState: input.state,
    });

  const intent = issue.switchSeat?.auto;
  const autoRevision = plan.auto ? intent?.configRevision : undefined;
  const currentRevision = plan.configRevision;

  // A write that landed before the state did leaves the config ahead of the
  // intent while the halt is still pending. The seat of record decides: the
  // candidate finishes the move with no second write; another seat the operator
  // set wins, and the intent yields to it. A config that moved on other seats
  // only still names the halted seat here, so the one-seat write below proceeds.
  const configOfRecord =
    plan.auto && currentRevision !== autoRevision ? plan.configOfRecord : undefined;
  const { recordedSeat } = plan;
  const record =
    recordedSeat === undefined ? undefined : seatCandidateOfRunner(recordedSeat.runner);
  const useRecordedSeat =
    configOfRecord !== undefined &&
    record !== undefined &&
    (sameSeatCandidate(record, candidate) || !sameSeatCandidate(record, plan.from));
  const proposed = useRecordedSeat
    ? { ...plan, candidate: record, switchedConfig: configOfRecord }
    : plan;
  const selected =
    input.configure === undefined
      ? proposed
      : { ...proposed, switchedConfig: input.configure(proposed) };
  const preparation = await runPrepare(selected.switchedConfig);
  if (preparation.kind === 'aborted') return unswitched(input, plan, { outcome: 'aborted' });
  if (preparation.kind !== 'prepared')
    return unswitched(input, plan, { outcome: 'unadmitted', preparation });
  if (input.signal.aborted) return unswitched(input, plan, { outcome: 'aborted' });

  return withAtRestSession(input, async () => {
    if (input.signal.aborted) return unswitched(input, plan, { outcome: 'aborted' });
    const current = { ...input, state: readRecoveryActionState(input, input.state) };
    // Without a config of record, the state and the admitted config carry the switch.
    const wroteConfig = !useRecordedSeat && currentRevision !== undefined;
    if (useRecordedSeat) {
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
          seatRunnerValue(selected.switchedConfig, seat, profile),
          currentRevision,
          input.signal,
        );
        if (written !== 'saved') return unswitched(current, plan, { outcome: 'conflict' });
      } catch (cause) {
        if (!input.signal.aborted || cause !== input.signal.reason) throw cause;
        return unswitched(current, plan, { outcome: 'aborted' });
      }
    }
    const auto = useRecordedSeat ? sameSeatCandidate(candidate, selected.candidate) : plan.auto;
    const state = commit(current, selected, currentRevision ?? '', auto);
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
