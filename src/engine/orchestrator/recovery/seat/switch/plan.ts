import { readActiveRunner } from '../../../../../core/config/accessors/active-runner.js';
import { readImplementerProfileConfig } from '../../../../../core/config/accessors/implementer-profiles.js';
import { configError } from '../../../../../core/config/errors.js';
import type { ConfigLoaderDiagnostic } from '../../../../../core/config/load/io.js';
import type { SeatRunnerValue } from '../../../../../core/config/load/record-seat.js';
import { type CrewSeatId, sameSeatCandidate } from '../../../../../core/crew/identity.js';
import { isSeatIdentity } from '../../../../../core/crew/seat-ids.js';
import { probedCliTools } from '../../../../../core/crew/seats.js';
import { getProviderDisplayName } from '../../../../../core/providers/catalog.js';
import { allowedActionsForHalt, haltOf } from '../../../../../core/recovery/halt.js';
import type { Config } from '../../../../../core/schemas/config.js';
import type { RecoveryAction } from '../../../../../core/schemas/enums.js';
import type {
  RecoveryIssue,
  SeatSwapCandidate,
} from '../../../../../core/schemas/recovery/schemas.js';
import { blockRecoveryAction } from '../../actions/shared.js';
import type {
  ApplyRecoveryActionBlocked,
  ApplyRecoveryActionOptions,
} from '../../actions/types.js';
import { matchesSavedRecoverySeat, readSeatOfRecord, resolveRecoverySeat } from '../of-record.js';
import { configWithSwitchedSeat, seatCandidateOfRunner } from './config.js';

/** What a seat switch would do before any state or file changes: the offer checked, the failing profile resolved, the switched config built. */
export type SeatSwitchPlan = Readonly<{
  issue: RecoveryIssue;
  seat: CrewSeatId;
  candidate: SeatSwapCandidate;
  /** The identity the seat is leaving, so the record names both ends of the move. */
  from: SeatSwapCandidate;
  switchedConfig: Config;
  auto: boolean;
  configRevision: string | undefined;
  configOfRecord: Config;
  loaderDiagnostics: ConfigLoaderDiagnostic[];
  recordedSeat: ReturnType<typeof resolveRecoverySeat>;
}>;

export type SeatSwitchPlanResult =
  | Readonly<{ ok: true; plan: SeatSwitchPlan }>
  | Readonly<{
      ok: false;
      status: 'conflict';
      seat: CrewSeatId;
      candidate: SeatSwapCandidate;
    }>
  | ApplyRecoveryActionBlocked;

/**
 * The half of a seat switch that decides and validates: the seat the halted call
 * ran on, which profile failed, and the run config with that one seat
 * repointed to any tool the seat admits. No state is written and no file is touched, so the caller can
 * prepare on `switchedConfig`, write the seat of record, and only then commit —
 * a stop or a refusal in between leaves the halt pending.
 */
export function planSwitchSeatRecoveryAction(
  opts: Omit<ApplyRecoveryActionOptions, 'action'> & {
    candidate?: SeatSwapCandidate | undefined;
    selection?: 'command' | 'offer' | undefined;
  },
): SeatSwitchPlanResult {
  const action: RecoveryAction = 'switch-seat';
  const issue = opts.state.pendingRecovery;
  if (!issue) {
    return {
      ok: false,
      action,
      state: opts.state,
      status: 'blocked',
      code: 'no-pending-recovery',
      message: 'No pending recovery issue is available.',
    };
  }

  const offer = issue.switchSeat;
  const explicit = opts.selection === 'command';
  const available = issue.availableActions.includes(action);
  if (explicit && (!available || !allowedActionsForHalt(haltOf(issue.reason)).includes(action))) {
    return blockRecoveryAction({
      ...opts,
      action,
      issue,
      code: 'action-not-available',
      message: `Recovery action "${action}" is not ${available ? 'allowed' : 'available'} for ${issue.reason}.`,
    });
  }
  const first = offer?.candidates[0];
  if (!offer || first === undefined || !available) {
    return blockRecoveryAction({
      ...opts,
      action,
      issue,
      code: 'seat-swap-unavailable',
      message: `Recovery issue ${issue.reason} offers no seat to switch to.`,
    });
  }

  const {
    readiness: _readiness,
    readinessAgeMs: _age,
    readinessState: _state,
    ...firstCandidate
  } = first;
  const chosen = opts.candidate ?? firstCandidate;
  const outsideOffer =
    explicit && !offer.candidates.some((candidate) => candidate.tool === chosen.tool);
  if (outsideOffer && offer.auto === undefined) {
    return blockRecoveryAction({
      ...opts,
      action,
      issue,
      code: 'candidate-not-offered',
      message: `${getProviderDisplayName(chosen.tool)} is not one of the tools offered for the ${offer.seat} seat.`,
      publishSelected: true,
    });
  }
  if (!opts.config) {
    return blockRecoveryAction({
      ...opts,
      action,
      issue,
      code: 'seat-swap-unavailable',
      message: 'Switching a seat requires the run config.',
      publishSelected: true,
    });
  }

  const failingProfile = offer.seat === 'build' ? issue.selectedImplementerProfile : undefined;
  const autoOffer = offer.auto;
  const auto =
    !explicit && autoOffer !== undefined && sameSeatCandidate(autoOffer.candidate, chosen);
  const record = readSeatOfRecord({
    projectDir: opts.projectDir,
    config: opts.config,
    seat: offer.seat,
    implementerProfile: failingProfile,
  });
  if (record.kind === 'read-failed') {
    return blockRecoveryAction({
      ...opts,
      action,
      issue,
      code: 'fallback-read-failed',
      message: `Cannot switch the ${offer.seat.toUpperCase()} seat: config.yaml does not load. Fix the configuration and try again.`,
      publishSelected: true,
    });
  }

  const recordedSeat = resolveRecoverySeat(record.config, offer.seat, failingProfile);
  const savedIdentity = offer.seatIdentity;
  if (
    auto &&
    record.configRevision !== autoOffer.configRevision &&
    (savedIdentity === undefined ||
      record.configRevision === undefined ||
      recordedSeat === undefined ||
      !matchesSavedRecoverySeat(savedIdentity, recordedSeat.identity))
  ) {
    return { ok: false, status: 'conflict', seat: offer.seat, candidate: chosen };
  }

  if (
    failingProfile !== undefined &&
    readImplementerProfileConfig(opts.config, failingProfile) === undefined
  ) {
    return blockRecoveryAction({
      ...opts,
      action,
      issue,
      code: 'profile-not-found',
      message: `Profile '${failingProfile}' not found in config.`,
      implementerProfile: failingProfile,
      publishSelected: true,
    });
  }

  const switchedConfig = configWithSwitchedSeat(
    opts.config,
    offer.seat,
    chosen,
    failingProfile,
    auto,
    {
      seat: record.seat,
      halted: offer.from,
      fromNonCli: autoOffer?.fromNonCli,
    },
  );
  if (switchedConfig === null) {
    return blockRecoveryAction({
      ...opts,
      action,
      issue,
      code: 'candidate-not-offered',
      message: `${getProviderDisplayName(chosen.tool)} cannot host the ${offer.seat} seat.`,
      publishSelected: true,
    });
  }

  // A halt saved before the offer recorded its seat has no `from`: the config names it.
  const from =
    offer.from ?? seatCandidateOfRunner(seatRunnerValue(opts.config, offer.seat, failingProfile));
  if (outsideOffer) {
    const listed = probedCliTools(opts.config).some((tool) => tool === chosen.tool);
    const reason = !listed
      ? 'tool is not offered'
      : isSeatIdentity(from, chosen)
        ? 'same as the halted seat'
        : undefined;
    if (reason !== undefined) {
      return blockRecoveryAction({
        ...opts,
        action,
        issue,
        code: 'candidate-not-offered',
        message: `${getProviderDisplayName(chosen.tool)} is unavailable for the ${offer.seat} seat (${reason}).`,
        publishSelected: true,
      });
    }
  }

  return {
    ok: true,
    plan: {
      issue,
      seat: offer.seat,
      candidate: chosen,
      from,
      switchedConfig,
      auto,
      configRevision: record.configRevision,
      configOfRecord: record.config,
      loaderDiagnostics: record.loaderDiagnostics,
      recordedSeat,
    },
  };
}

/** The runner block a seat reads from a config: the failing build profile, the review seat, or the seat's own block. */
export function seatRunnerValue(
  config: Config,
  seat: CrewSeatId,
  profile: string | undefined,
): SeatRunnerValue {
  switch (seat) {
    case 'plan':
      return config.planner;
    case 'review':
      return readActiveRunner({ config, role: 'reviewer' });
    case 'build': {
      const runner = readImplementerProfileConfig(config, profile);
      if (runner === undefined) {
        throw configError.invalidOverride(
          'implementerProfile',
          profile,
          'Profile not found in config.',
        );
      }
      return runner;
    }
  }
}
