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

export type CrewDetection = Readonly<{
  cliTools: readonly CliToolDetection[];
  providers: readonly (Omit<ProviderDetection, 'provider'> & { provider: string })[];
  /** Each CLI tool's own model listing, which tells a provider set up in the tool's config. */
  cliCatalog?: SavedCatalogOf | undefined;
}>;

type SeatOverrides = CLIOverrides['planner'];

// A format with no runner choice of its seat, like a Prompt budget, sets the invocation only: it never chooses a seat.
function settingsOf(seat: SeatOverrides): SeatOverrides {
  const { contextLength, outputFormat, ...choice } = seat ?? {};
  const chooses = Object.values(choice).some((value) => value !== undefined);
  return { contextLength, outputFormat: chooses ? undefined : outputFormat };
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

export function resolveInitialCrew(input: {
  persisted: Config;
  overrides: CLIOverrides;
}): EffectiveConfigResult {
  const { persisted } = input;
  // The check the no-config load runs, so Setup and a headless start refuse alike.
  resolveEffectiveConfig({ base: createDefaultConfig(), overrides: input.overrides });
  const overrides = withoutPromptBudgets(input.overrides);
  const hasSeatOverride = (role: 'planner' | 'implementer' | 'reviewer') =>
    Object.values(overrides[role] ?? {}).some((value) => value !== undefined) ||
    (role === 'planner' && overrides.plannerEffort !== undefined) ||
    (role === 'reviewer' && overrides.reviewerEffort !== undefined);
  const { config: invocation, warnings } = resolveEffectiveConfig({
    base: createDefaultConfig(),
    overrides,
  });
  return {
    config: {
      ...invocation,
      planner: hasSeatOverride('planner') ? invocation.planner : persisted.planner,
      implementer: hasSeatOverride('implementer') ? invocation.implementer : persisted.implementer,
      ...(hasSeatOverride('reviewer')
        ? { reviewer: readActiveRunner({ config: invocation, role: 'reviewer' }) }
        : persisted.reviewer === undefined
          ? {}
          : { reviewer: persisted.reviewer }),
    },
    warnings,
  };
}

export function selectInitialCrew(input: { detected: Config | null; overrides: CLIOverrides }): {
  persisted: Config;
  effective: Config;
  warnings: EffectiveConfigResult['warnings'];
} {
  const { detected, overrides } = input;
  const { config: crew, warnings } = resolveInitialCrew({
    persisted: detected ?? createDefaultConfig(),
    overrides,
  });
  const effective = resolveEffectiveConfig({
    base: crew,
    overrides: promptBudgets(overrides),
  }).config;
  return { persisted: detected ?? crew, effective, warnings };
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
