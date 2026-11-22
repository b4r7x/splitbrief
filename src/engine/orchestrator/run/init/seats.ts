import type { Config } from '../../../../core/schemas/config.js';
import { configuredReviewerSeat } from '../../../../core/config/accessors/reviewer-seat.js';
import { resolveImplementerProfiles } from '../../../../core/config/accessors/implementer-profiles.js';
import type { Planner, PlannerFactoryOptions } from '../../../planners/types.js';
import type { Reviewer } from '../../../planners/reviewer.js';
import type { Implementer, ImplementerFactoryOptions } from '../../../implementers/types.js';
import type { CustomRunnerRuntimePort } from '../../../runners/types.js';
import type { PreparedExecution } from '../../../runners/prepare-execution/prepared.js';
import { createPlanner, createImplementer, createReviewer } from '../../../runners/factory.js';
import type { EventBus } from '../../../events/types.js';
import { createImplementerPublisher } from '../../publish/runner.js';
import type { ModelCacheAccessor } from '../../../providers/model/runtime-snapshot.js';

type SeatBase = {
  config: Config;
  prepared: PreparedExecution;
  customRuntime: CustomRunnerRuntimePort;
  signal: AbortSignal | undefined;
};

export type PlannerSeatInput = SeatBase & {
  projectDir: string;
  initialSessionId: string | null;
  injectedPlanner: Planner | undefined;
  injectedReviewer: Reviewer | undefined;
  getSkillRoots: NonNullable<PlannerFactoryOptions['getSkillRoots']>;
  modelCache?: ModelCacheAccessor | undefined;
};

export type PlannerSeat = {
  planner: Planner;
  reviewer: Reviewer;
  reviewerSeat: ReturnType<typeof configuredReviewerSeat>;
};

/** Builds the planner and reviewer seats; with no configured reviewer the planner holds the review seat. */
export async function createPlannerSeat(input: PlannerSeatInput): Promise<PlannerSeat> {
  const { config, prepared, customRuntime } = input;
  const planner =
    input.injectedPlanner ??
    (await createPlanner(config, {
      initialSessionId: input.initialSessionId,
      projectDir: input.projectDir,
      preparedConfig: prepared.config,
      preparationId: prepared.preparationId,
      gates: prepared.gates,
      cliSeats: prepared.cliSeats,
      slot: { role: 'planner' },
      customRuntime,
      getSkillRoots: input.getSkillRoots,
      signal: input.signal,
      modelCache: input.modelCache,
    }));
  const reviewerSeat = configuredReviewerSeat(config);
  const reviewer: Reviewer =
    input.injectedReviewer ??
    (reviewerSeat === undefined
      ? planner
      : await createReviewer(config, {
          preparedConfig: prepared.config,
          preparationId: prepared.preparationId,
          gates: prepared.gates,
          cliSeats: prepared.cliSeats,
          slot: { role: 'reviewer' },
          customRuntime,
          getSkillRoots: input.getSkillRoots,
        }));
  return { planner, reviewer, reviewerSeat };
}

export type ImplementerSeatInput = SeatBase & {
  bus: EventBus;
  injectedImplementer: Implementer | undefined;
};

export type ImplementerSeat = {
  implementer: Implementer;
  createPreparedImplementer: (factoryOptions?: ImplementerFactoryOptions) => Promise<Implementer>;
};

/** Builds the default implementer seat plus the factory the workflow uses for per-profile implementers. */
export async function createImplementerSeat(input: ImplementerSeatInput): Promise<ImplementerSeat> {
  const { config, prepared, customRuntime } = input;
  const resolvedDefaultProfile = resolveImplementerProfiles(config).defaultProfile;
  const defaultProfile = resolvedDefaultProfile.name;
  const createPreparedImplementer = async (
    factoryOptions: ImplementerFactoryOptions = {},
  ): Promise<Implementer> => {
    const slot = factoryOptions.slot ?? { role: 'implementer', profile: defaultProfile };
    return createImplementer(config, {
      ...factoryOptions,
      signal: input.signal,
      customRuntime,
      preparedConfig: prepared.config,
      preparationId: prepared.preparationId,
      gates: prepared.gates,
      cliSeats: prepared.cliSeats,
      slot,
    });
  };
  const implementer =
    input.injectedImplementer ??
    (await createPreparedImplementer({
      publisher: createImplementerPublisher(input.bus),
      slot: { role: 'implementer', profile: defaultProfile },
    }));
  return { implementer, createPreparedImplementer };
}
