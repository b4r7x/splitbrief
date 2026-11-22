import {
  matchesCustomCommandRunner,
  normalizeCustomCommand,
  type CustomCommand,
} from './schema.js';
import { isCustomCommandRunner } from './tuple.js';
import type { Config } from '../../schemas/config.js';
import type {
  ImplementerConfig,
  ImplementerProfileConfig,
} from '../../schemas/runner/implementer.js';
import type { PlannerConfig } from '../../schemas/runner/planner.js';

function configuredCommands(config: Config): readonly CustomCommand[] {
  return Object.entries(config.customCommands ?? {})
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([id, definition]) => normalizeCustomCommand(id, definition));
}

export function findConfiguredCustomCommand(
  config: Config,
  runner: PlannerConfig | ImplementerConfig | ImplementerProfileConfig,
): CustomCommand | undefined {
  if (!isCustomCommandRunner(runner)) return undefined;
  return configuredCommands(config).find((command) => matchesCustomCommandRunner(runner, command));
}
