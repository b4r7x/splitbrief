import { isDeepStrictEqual } from 'node:util';
import { cliDetectionState } from '../readiness/cli-remediation.js';
import { createDefaultConfig } from '../config/load/defaults.js';
import { getRunnerModelName, type RunnerConfig } from '../config/accessors/runner-config.js';
import type { SavedCatalogOf } from '../discovery/catalog-read-merge.js';
import type { CliToolDetection, ProviderDetection } from '../discovery/detection/tool.js';
import { routeAuthState } from '../runners/route-auth.js';
import { resolveCliModel } from '../providers/automatic-model.js';
import { cliToolSupportsRole, LISTED_CLI_TOOL_IDS } from '../runners/cli-tool/catalog.js';
import type { Config } from '../schemas/config.js';
import {
  resolveEffectiveConfig,
  type EffectiveConfigResult,
} from '../config/runtime/effective-config.js';
import type { CLIOverrides } from '../config/runtime/overrides/schema.js';
import { readActiveRunner } from '../config/accessors/active-runner.js';
import { updateDefaultImplementerConfig } from '../config/accessors/implementer-profiles.js';
import { sameRunnerTarget } from '../config/runtime/carried-settings.js';
import type { InitialRunners } from '../config/runtime/overrides/apply.js';
import type { ActiveRunnerRole } from '../runners/seat-roles.js';

export type CrewDetection = Readonly<{
  cliTools: readonly CliToolDetection[];
  providers: readonly (Omit<ProviderDetection, 'provider'> & { provider: string })[];
  /** Each CLI tool's own model listing, which tells a provider set up in the tool's config. */
  cliCatalog?: SavedCatalogOf | undefined;
}>;

type SeatOverrides = CLIOverrides['planner'];

function hasSeatOverride(seat: SeatOverrides): boolean {
  return Object.values(seat ?? {}).some((value) => value !== undefined);
}

// A format with no runner choice of its seat, like a Prompt budget, sets the invocation only: it never chooses a seat.
function settingsOf(seat: SeatOverrides): SeatOverrides {
  const { contextLength, outputFormat, ...choice } = seat ?? {};
  return { contextLength, outputFormat: hasSeatOverride(choice) ? undefined : outputFormat };
}

function choiceOf(seat: SeatOverrides): SeatOverrides {
  const settings = settingsOf(seat);
  return {
    ...seat,
    contextLength: undefined,
    outputFormat: settings?.outputFormat === undefined ? seat?.outputFormat : undefined,
  };
}

function withoutPromptBudgets(overrides: CLIOverrides): CLIOverrides {
  return {
    ...overrides,
    planner: choiceOf(overrides.planner),
    implementer: choiceOf(overrides.implementer),
    reviewer: choiceOf(overrides.reviewer),
  };
}

function promptBudgets(overrides: CLIOverrides): CLIOverrides {
  return {
    planner: settingsOf(overrides.planner),
    implementer: settingsOf(overrides.implementer),
    reviewer: settingsOf(overrides.reviewer),
  };
}

/**
 * The crew before a reload or a save: the one the session shows or the save picks, the file's, and
 * whether a hand edit (reload) or a save changed the file.
 */
export type CrewBefore = Readonly<{ shown: Config; disk: Config; via: 'reload' | 'save' }>;

function choosesRunner(seat: SeatOverrides): boolean {
  const { tool, command, args, apiBase } = seat ?? {};
  return [tool, command, args, apiBase].some((value) => value !== undefined);
}

/**
 * A runner choice (tool, command, args, API base) keeps choosing its seat on every reload. A seat
 * that the flags only adjust keeps its first-start runner until the user changes the seat; then the
 * flags adjust the runner the user wrote or picked. A hand edit of any field of the seat's runner
 * changes the seat. A save changes it when the picked crew shows another tool, or when the file
 * moves the seat to another tool.
 */
function keptFirstStartRunners(
  firstStart: Readonly<Record<ActiveRunnerRole, RunnerConfig>>,
  choices: CLIOverrides,
  { saved, before }: Readonly<{ saved: Config; before: CrewBefore }>,
): InitialRunners {
  const keeps = (role: ActiveRunnerRole) => {
    const seat = (config: Config) => readActiveRunner({ config, role });
    const fileKeepsSeat =
      before.via === 'reload'
        ? isDeepStrictEqual(seat(saved), seat(before.disk))
        : sameRunnerTarget(seat(saved), seat(before.disk));
    return (
      hasSeatOverride(choices[role]) &&
      (choosesRunner(choices[role]) ||
        (sameRunnerTarget(seat(before.shown), firstStart[role]) && fileKeepsSeat))
    );
  };
  return {
    ...(keeps('planner') && { planner: firstStart.planner }),
    ...(keeps('implementer') && { implementer: firstStart.implementer }),
    ...(keeps('reviewer') && { reviewer: firstStart.reviewer }),
  };
}

/** A detected crew is undefined while discovery runs and null when discovery finds no ready crew. */
export function selectInitialCrew(
  input: { overrides: CLIOverrides } & (
    | { detected: Config | null | undefined }
    | { saved: Config; before: CrewBefore }
  ),
): {
  persisted: Config;
  effective: Config;
  warnings: EffectiveConfigResult['warnings'];
} {
  const { overrides } = input;
  const defaults = createDefaultConfig();
  const choices = withoutPromptBudgets(overrides);
  const choosesPlanner = hasSeatOverride(choices.planner);
  const choosesImplementer = hasSeatOverride(choices.implementer);
  const choosesReviewer = hasSeatOverride(choices.reviewer);
  // Keep the default-based format checks before the detected crew supplies the remaining seats.
  resolveEffectiveConfig({ base: defaults, overrides, deferReviewerEffort: !choosesReviewer });
  const choiceOverrides = {
    ...choices,
    plannerEffort: choosesPlanner ? overrides.plannerEffort : undefined,
    reviewerEffort: choosesReviewer ? overrides.reviewerEffort : undefined,
  };
  const invocation = resolveEffectiveConfig({ base: defaults, overrides: choiceOverrides });
  const firstStart = {
    planner: invocation.config.planner,
    implementer: invocation.config.implementer,
    reviewer: readActiveRunner({ config: invocation.config, role: 'reviewer' }),
  };
  const reload = 'saved' in input ? input : undefined;
  const detected = 'detected' in input ? input.detected : undefined;
  const crew = {
    ...(detected ?? defaults),
    ...(choosesPlanner && { planner: firstStart.planner }),
    ...(choosesReviewer && { reviewer: firstStart.reviewer }),
  };
  const withChoices =
    reload === undefined
      ? {
          config: choosesImplementer
            ? updateDefaultImplementerConfig(crew, () => firstStart.implementer)
            : crew,
          warnings: invocation.warnings,
        }
      : resolveEffectiveConfig({
          base: reload.saved,
          overrides: choiceOverrides,
          initialRunners: keptFirstStartRunners(firstStart, choices, reload),
        });
  const withEffort = resolveEffectiveConfig({
    base: withChoices.config,
    overrides: {
      plannerEffort: choosesPlanner ? undefined : overrides.plannerEffort,
      reviewerEffort: choosesReviewer ? undefined : overrides.reviewerEffort,
    },
    deferReviewerEffort: reload === undefined && detected === undefined,
  });
  const { config: effective } = resolveEffectiveConfig({
    base: withEffort.config,
    overrides: promptBudgets(overrides),
  });
  return {
    persisted: reload?.saved ?? detected ?? withEffort.config,
    effective,
    warnings: [...withChoices.warnings, ...withEffort.warnings],
  };
}

export function detectedSeatReady(runner: RunnerConfig, detection: CrewDetection): boolean {
  switch (runner.kind) {
    // A model list can establish that an explicitly configured route is callable without a credential.
    case 'cli':
      return detection.cliTools.some(
        (tool) =>
          tool.tool === runner.tool &&
          (cliDetectionState(tool) === 'ready' ||
            (cliDetectionState(tool) === 'unauthenticated' &&
              routeAuthState({
                tool: tool.tool,
                model: resolveCliModel(runner.model, runner.tool),
                providerAuth: tool.evidence.providerAuth,
                catalog: detection.cliCatalog?.(tool.tool),
              }).kind === 'configured')),
      );
    case 'api': {
      const model = getRunnerModelName(runner);
      return detection.providers.some(
        (provider) =>
          provider.provider === runner.provider &&
          provider.available &&
          provider.models?.some((entry) => entry.id === model),
      );
    }
    case 'shell':
    case 'agent':
      return false;
  }
}

export function selectDefaultCrew(detection: CrewDetection): Config | null {
  const ready = new Set(
    detection.cliTools
      .filter((tool) => cliDetectionState(tool) === 'ready')
      .map((tool) => tool.tool),
  );
  const planOrder = ['claude-code', 'codex', ...LISTED_CLI_TOOL_IDS] as const;
  const plan = planOrder.find((tool) => ready.has(tool) && cliToolSupportsRole(tool, 'planner'));
  if (plan === undefined) return null;

  const buildOrder = ['claude-code', 'codex', 'opencode', ...LISTED_CLI_TOOL_IDS] as const;
  const build = buildOrder.find(
    (tool) => ready.has(tool) && cliToolSupportsRole(tool, 'implementer'),
  );
  if (build === undefined) return null;

  const review = planOrder.find(
    (tool) => tool !== build && ready.has(tool) && cliToolSupportsRole(tool, 'planner'),
  );
  return {
    ...createDefaultConfig(),
    planner: { kind: 'cli', tool: plan },
    implementer: { kind: 'cli', tool: build },
    ...(review === undefined || review === plan ? {} : { reviewer: { kind: 'cli', tool: review } }),
  };
}
