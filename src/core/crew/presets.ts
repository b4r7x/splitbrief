import { cliSeatReadiness, type CliSeatReadinessState } from '../readiness/cli-remediation.js';
import { resolveImplementerProfiles } from '../config/accessors/implementer-profiles.js';
import { readActiveRunner } from '../config/accessors/active-runner.js';
import type { CliToolId } from '../runners/cli-tool/types.js';
import type { CrewDetection } from './default.js';
import type { Config } from '../schemas/config.js';
import type { ImplementerCliToolId, PlannerCliToolId } from '../schemas/enums.js';
import type { ImplementerConfig } from '../schemas/runner/implementer.js';
import type { PlannerConfig } from '../schemas/runner/planner.js';
import type { ReviewerConfig } from '../schemas/runner/reviewer.js';

export type CrewPresetSeats = Readonly<{
  planner: PlannerConfig;
  implementer: ImplementerConfig;
  reviewer?: ReviewerConfig;
}>;

export type CrewPreset = Readonly<{
  id: string;
  label: string;
  description: string;
  seats: CrewPresetSeats;
  notReady: readonly Readonly<{
    tool: CliToolId;
    state: Exclude<CliSeatReadinessState, 'ready'>;
  }>[];
}>;

type CrewPresetDeclaration = Readonly<{
  id: string;
  label: string;
  description: string;
  plan: PlannerCliToolId;
  build: ImplementerCliToolId;
  review: PlannerCliToolId;
}>;

const CREW_PRESET_DECLARATIONS: readonly CrewPresetDeclaration[] = Object.freeze([
  {
    id: 'claude-crew-codex-review',
    label: 'Claude crew, Codex review',
    description: 'Claude Code plans and builds; Codex reviews the diff from another lab.',
    plan: 'claude-code',
    build: 'claude-code',
    review: 'codex',
  },
  {
    id: 'codex-crew-claude-review',
    label: 'Codex crew, Claude review',
    description: 'Codex plans and builds; Claude Code reviews the diff from another lab.',
    plan: 'codex',
    build: 'codex',
    review: 'claude-code',
  },
  {
    id: 'claude-plan-opencode-build',
    label: 'Claude plan, OpenCode build',
    description: 'Claude Code plans and reviews; OpenCode executes the briefs.',
    plan: 'claude-code',
    build: 'opencode',
    review: 'claude-code',
  },
]);

/**
 * The configured seat when it already runs the preset's tool (`kept`), else a seat the preset makes
 * for that tool. An inherited review seat is the plan seat.
 */
function presetSeats(config: Config, preset: CrewPresetDeclaration): CrewPresetSeats {
  const implementer = resolveImplementerProfiles(config).defaultProfile.config;
  const reviewer =
    preset.review === preset.plan ? undefined : readActiveRunner({ config, role: 'reviewer' });
  const keepsPlan = config.planner.kind === 'cli' && config.planner.tool === preset.plan;
  const keepsBuild = implementer.kind === 'cli' && implementer.tool === preset.build;
  const keepsReview = reviewer?.kind === 'cli' && reviewer.tool === preset.review;
  return {
    planner: keepsPlan ? config.planner : { kind: 'cli', tool: preset.plan },
    implementer: keepsBuild ? implementer : { kind: 'cli', tool: preset.build },
    ...(reviewer === undefined
      ? {}
      : { reviewer: keepsReview ? reviewer : { kind: 'cli', tool: preset.review } }),
  };
}

export function computeCrewPresets(
  input: Readonly<{ config: Config; detection: CrewDetection }>,
): readonly CrewPreset[] {
  const { cliTools, cliCatalog } = input.detection;
  return CREW_PRESET_DECLARATIONS.map((preset) => {
    const seats = presetSeats(input.config, preset);
    const runners = [
      [preset.plan, seats.planner.model],
      [preset.build, seats.implementer.model],
      [preset.review, (seats.reviewer ?? seats.planner).model],
    ] as const;
    const notReady: CrewPreset['notReady'][number][] = [];
    for (const [tool, model] of runners) {
      const detection = cliTools.find((candidate) => candidate.tool === tool);
      const state =
        detection === undefined
          ? 'unavailable'
          : cliSeatReadiness(detection, model, cliCatalog?.(tool)).state;
      if (
        state !== 'ready' &&
        !notReady.some((entry) => entry.tool === tool && entry.state === state)
      )
        notReady.push({ tool, state });
    }
    return {
      id: preset.id,
      label: preset.label,
      description: preset.description,
      seats,
      notReady,
    };
  });
}
