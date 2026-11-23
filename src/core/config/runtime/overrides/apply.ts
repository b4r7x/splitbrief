import type { z } from 'zod';
import { EFFORT_LEVELS, EffortLevelSchema } from '../../../schemas/enums.js';
import { configError } from '../../errors.js';
import type { Config } from '../../../schemas/config.js';
import type { ActiveRunnerRole } from '../../../runners/seat-roles.js';
import { readActiveRunner } from '../../accessors/active-runner.js';
import type { RunnerConfig } from '../../accessors/runner-config.js';
import {
  applyImplementerOverrides,
  applyPlannerEffort,
  applyReviewerEffort,
  applyRunnerOverrides,
  REMOVE_FLAG_FIX,
  type AppliedOverrides,
  type IgnoredFlag,
} from './runner.js';
import type { CLIOverrides, RunnerOverrides } from './schema.js';

function parseOverrideOrThrow<T>(
  schema: z.ZodType<T>,
  value: unknown,
  label: string,
  allowed: readonly string[],
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw configError.invalidOverride(label, value, `Must be one of: ${allowed.join(', ')}`);
  }
  return parsed.data;
}

function selectsRunner({ tool, model, command }: RunnerOverrides): boolean {
  return tool !== undefined || model !== undefined || command !== undefined;
}

export type InitialRunners = Readonly<Partial<Record<ActiveRunnerRole, RunnerConfig>>>;

export function applyCLIOverrides(
  config: Config,
  overrides: CLIOverrides,
  {
    deferReviewerEffort = false,
    initialRunners,
  }: { deferReviewerEffort?: boolean; initialRunners?: InitialRunners | undefined } = {},
) {
  let next = config;
  const ignoredFlags: IgnoredFlag[] = [];
  const selectedRunners = new Set<ActiveRunnerRole>();
  const take = (applied: AppliedOverrides, selection?: ActiveRunnerRole) => {
    ignoredFlags.push(...applied.ignoredFlags);
    if (selection !== undefined && applied.config !== next) selectedRunners.add(selection);
    next = applied.config;
  };
  if (overrides.planner) {
    take(
      applyRunnerOverrides('planner', overrides.planner, next, initialRunners?.planner),
      selectsRunner(overrides.planner) ? 'planner' : undefined,
    );
  }
  if (overrides.implementer) {
    take(
      applyImplementerOverrides(overrides.implementer, next, initialRunners?.implementer),
      selectsRunner(overrides.implementer) ? 'implementer' : undefined,
    );
  }
  if (overrides.reviewer) {
    const inheritsSelection = next.reviewer === undefined && selectedRunners.has('planner');
    take(
      applyRunnerOverrides('reviewer', overrides.reviewer, next, initialRunners?.reviewer),
      selectsRunner(overrides.reviewer) || inheritsSelection ? 'reviewer' : undefined,
    );
  }
  if (overrides.plannerEffort !== undefined) {
    const input = { name: '--planner-effort', fix: REMOVE_FLAG_FIX };
    const effort = parseOverrideOrThrow(
      EffortLevelSchema,
      overrides.plannerEffort,
      input.name,
      EFFORT_LEVELS,
    );
    take(applyPlannerEffort(next, effort, input), 'planner');
  }
  if (overrides.reviewerEffort !== undefined) {
    const input = { name: '--reviewer-effort', fix: REMOVE_FLAG_FIX };
    const effort = parseOverrideOrThrow(
      EffortLevelSchema,
      overrides.reviewerEffort,
      input.name,
      EFFORT_LEVELS,
    );
    if (!deferReviewerEffort) take(applyReviewerEffort(next, effort, input), 'reviewer');
  }
  if (overrides.reviewerSpecEffort !== undefined) {
    const level = overrides.reviewerSpecEffort;
    const input = { name: `@${level} in --reviewer`, fix: `Remove @${level} from --reviewer.` };
    const effort = parseOverrideOrThrow(EffortLevelSchema, level, input.name, EFFORT_LEVELS);
    take(applyReviewerEffort(next, effort, input), 'reviewer');
  }
  if (overrides.reviewerSpecVariant !== undefined) {
    const reviewer = readActiveRunner({ config: next, role: 'reviewer' });
    next = { ...next, reviewer: { ...reviewer, variant: overrides.reviewerSpecVariant } };
    selectedRunners.add('reviewer');
  }
  if (next.reviewer === undefined && selectedRunners.has('planner'))
    selectedRunners.add('reviewer');
  return { config: next, ignoredFlags, selectedRunners };
}
