import type { Config } from '../../../../../core/schemas/config.js';
import { ImplementerConfigSchema } from '../../../../../core/schemas/runner/implementer.js';
import {
  readImplementerProfileConfig,
  updateDefaultImplementerConfig,
  updateNamedImplementerConfig,
} from '../../../../../core/config/accessors/implementer-profiles.js';
import { readActiveRunner } from '../../../../../core/config/accessors/active-runner.js';
import { PlannerConfigSchema } from '../../../../../core/schemas/runner/planner.js';
import { ReviewerConfigSchema } from '../../../../../core/schemas/runner/reviewer.js';
import type { SeatSwapCandidate } from '../../../../../core/schemas/recovery/schemas.js';
import type { CrewSeatId } from '../../../../../core/crew/identity.js';
import type { RunnerConfig } from '../../../../../core/config/accessors/runner-config.js';
import type { SeatRunnerValue } from '../../../../../core/config/load/record-seat.js';
import { runnerEffortChannel } from '../../../../../core/runners/effort-channel.js';
import { fallbackRunner } from '../../../../../core/crew/fallback.js';
import { carriedSeatSettings } from '../../../../../core/config/runtime/carried-settings.js';
import { assertNever } from '../../../../../utils/type-guards.js';

/**
 * The build seat is routed out of the implementer profile table whenever the
 * config carries one, so repointing `config.implementer` alone would leave the
 * run on the tool that hit its limit: the profile that failed is repointed at
 * the chosen tool instead, or the table's default entry when the halt named no
 * profile.
 */
function configWithSwitchedBuildSeat(
  config: Config,
  implementerProfile: string | undefined,
  candidate: SeatSwapCandidate,
  auto: boolean,
  record: SeatRecord | undefined,
): Config | null {
  const existing = readImplementerProfileConfig(config, implementerProfile);
  if (existing === undefined) return null;
  const parsed = ImplementerConfigSchema.safeParse(
    switchedRunner(existing, candidate, auto, record),
  );
  if (!parsed.success) return null;
  const update = () => parsed.data;
  return implementerProfile === undefined
    ? updateDefaultImplementerConfig(config, update)
    : updateNamedImplementerConfig(config, implementerProfile, update);
}

/** The current saved seat and the runner recorded at the halt. */
type SeatRecord = Readonly<{
  seat: RunnerConfig | undefined;
  halted?: SeatSwapCandidate | undefined;
  fromNonCli?: true | undefined;
}>;

function reverseFallback(existing: RunnerConfig, record: SeatRecord | undefined) {
  const runner =
    record?.halted === undefined
      ? existing
      : record.fromNonCli
        ? undefined
        : fallbackRunner(record.halted);
  if (runner?.kind !== 'cli') return undefined;
  const channel = runnerEffortChannel(runner);
  return {
    tool: runner.tool,
    ...(runner.model !== undefined && { model: runner.model }),
    ...(channel === 'effort-flag' && runner.effort !== undefined && { effort: runner.effort }),
    ...(channel === 'variant' && runner.variant !== undefined && { variant: runner.variant }),
  };
}

/**
 * The moved seat keeps the settings and the declared fallback of the seat of record, so a save
 * under the halt survives the move. An automatic move names the seat the run leaves as its fallback.
 */
function switchedRunner(
  existing: RunnerConfig,
  candidate: SeatSwapCandidate,
  auto: boolean,
  record: SeatRecord | undefined,
) {
  const ofRecord = record === undefined ? existing : record.seat;
  const fallback = auto ? reverseFallback(existing, record) : ofRecord?.fallback;
  return {
    kind: 'cli',
    ...carriedSeatSettings(ofRecord, { kind: 'cli', id: candidate.tool }),
    ...candidate,
    ...(fallback !== undefined && { fallback }),
  };
}

/**
 * The config a quota-blocked seat resumes on: the same run config with that
 * one seat pointed at the chosen tool. The candidate is validated through the
 * seat's own schema, so a tool id the seat cannot host is rejected here rather
 * than at the runner factory. `implementerProfile` names the build profile
 * that failed; a name the profile table does not carry is rejected too.
 * `record` is that seat as `config.yaml` has it; with no record the run's seat stands for it.
 *
 * The runner itself is rebuilt by the caller — `createPlanner` /
 * `createImplementer` / `createReviewer` all demand the preparation authority
 * receipt that recovery, a synchronous state transition, never holds.
 */
export function configWithSwitchedSeat(
  config: Config,
  seat: CrewSeatId,
  candidate: SeatSwapCandidate,
  implementerProfile?: string | undefined,
  auto = false,
  record?: SeatRecord | undefined,
): Config | null {
  switch (seat) {
    case 'plan': {
      const parsed = PlannerConfigSchema.safeParse(
        switchedRunner(config.planner, candidate, auto, record),
      );
      return parsed.success ? { ...config, planner: parsed.data } : null;
    }
    case 'build': {
      return configWithSwitchedBuildSeat(config, implementerProfile, candidate, auto, record);
    }
    case 'review': {
      const parsed = ReviewerConfigSchema.safeParse(
        switchedRunner(readActiveRunner({ config, role: 'reviewer' }), candidate, auto, record),
      );
      return parsed.success ? { ...config, reviewer: parsed.data } : null;
    }
    default:
      return assertNever(seat);
  }
}

function runnerTool(runner: SeatRunnerValue): string {
  switch (runner.kind) {
    case 'cli':
      return runner.tool;
    case 'api':
      return runner.provider;
    case 'shell':
      return 'shell';
    case 'agent':
      return 'agent';
    default:
      return assertNever(runner);
  }
}

/** A configured seat as a swap identity, so a switch can name the tool it leaves. */
export function seatCandidateOfRunner(runner: SeatRunnerValue): SeatSwapCandidate {
  const model = 'model' in runner && typeof runner.model === 'string' ? runner.model : undefined;
  const effort = 'effort' in runner ? runner.effort : undefined;
  const variant = 'variant' in runner ? runner.variant : undefined;
  return {
    tool: runnerTool(runner),
    ...(model !== undefined && { model }),
    ...(effort !== undefined && { effort }),
    ...(variant !== undefined && { variant }),
  };
}
