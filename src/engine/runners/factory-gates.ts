import type { Config } from '../../core/schemas/config.js';
import type { CliExecutableReceipt } from '../../core/discovery/detection/executable.js';
import {
  IMPLEMENTER_CLI_TOOL_IDS,
  PLANNER_CLI_TOOL_IDS,
} from '../../core/runners/cli-tool/catalog.js';
import type { PlannerTierRole, ActiveRunnerRole } from '../../core/runners/seat-roles.js';
import { semanticConfiguredArgViolations } from './arg-vector/authority.js';
import { error } from '../../utils/error.js';
import { assertNever, includes } from '../../utils/type-guards.js';
import type { ConfiguredCustomRunner } from './custom/posture.js';
import type { AdmittedCustomRunnerInvocation } from './custom/launchability.js';
import type { CustomRunnerRuntimePort } from './types.js';
import { runnerConfigError } from './errors.js';
import { runnerGateFor } from './start-gate.js';
import type { CliSeat, CliSeatGates } from './seat-gates.js';
import type {
  PreparedConfig,
  RunnerGate,
  RunnerGateExpectation,
  RunnerSlot,
} from './prepare-execution/prepared.js';
import { runnerRoleForSlot, type RunnerConfig } from '../../core/config/accessors/runner-config.js';
import { resolveImplementerProfiles } from '../../core/config/accessors/implementer-profiles.js';

export type RunnerFactoryAuthority = Readonly<{
  preparedConfig: PreparedConfig;
  preparationId: string;
  gates: readonly RunnerGate[];
  cliSeats: CliSeatGates;
  slot: RunnerSlot;
}>;

/**
 * The planner and reviewer seats are exact: a context admitted for one never
 * constructs the other.
 */
function slotServesFactoryRole(slot: RunnerSlot, role: ActiveRunnerRole): boolean {
  if (role === 'implementer') return runnerRoleForSlot(slot) === 'implementer';
  return slot.role === role;
}

export function requireFactoryAuthority(
  config: Config,
  options: RunnerFactoryAuthority | undefined,
  role: ActiveRunnerRole,
): RunnerFactoryAuthority {
  if (options === undefined) {
    throw error('runner-gate-mismatch', `Runner gate does not match the prepared ${role} context.`);
  }
  if (!slotServesFactoryRole(options.slot, role)) {
    throw error('runner-gate-mismatch', `Runner gate does not match the prepared ${role} context.`);
  }
  if (config !== options.preparedConfig) {
    throw error(
      'runner-gate-mismatch',
      `Runner gate does not match the exact prepared ${role} configuration.`,
    );
  }
  return options;
}

export function implementerConfigForAuthority(
  authority: RunnerFactoryAuthority &
    Readonly<{
      slot: Extract<RunnerSlot, { role: 'implementer' }>;
    }>,
): Config {
  const config = authority.preparedConfig;
  const slot = authority.slot;
  const profile = resolveImplementerProfiles(config).profiles.find(
    (candidate) => candidate.name === slot.profile,
  );
  if (profile === undefined) {
    throw error(
      'runner-gate-mismatch',
      `Prepared implementer profile "${slot.profile}" is unavailable.`,
    );
  }
  if (config.implementerProfiles === undefined) return config;
  return {
    ...config,
    implementer: profile.config,
    implementerProfiles: {
      ...config.implementerProfiles,
      default: profile.name,
    },
  };
}

export function gateExpectation(
  input: Readonly<{
    runner: RunnerConfig;
    slot: RunnerSlot;
    preparationId: string;
  }>,
): RunnerGateExpectation {
  const base = { slot: input.slot, preparationId: input.preparationId };
  switch (input.runner.kind) {
    case 'cli':
      return { ...base, kind: 'cli', tool: input.runner.tool };
    case 'api':
      return {
        ...base,
        kind: 'api',
        provider: input.runner.provider,
        endpointOrigin: new URL(input.runner.apiBase).origin,
      };
    case 'shell':
      return { ...base, kind: 'shell', command: { kind: 'validated-config' } };
    case 'agent':
      return { ...base, kind: 'agent', command: { kind: 'validated-config' } };
    default:
      return assertNever(input.runner);
  }
}

export function inlineCommandExecutable(gate: RunnerGate): CliExecutableReceipt {
  if (
    (gate.kind === 'shell' || gate.kind === 'agent') &&
    gate.command.kind === 'validated-config'
  ) {
    return gate.command.executable;
  }
  throw error('runner-gate-mismatch', 'Inline runner gate is invalid.');
}

function configuredCommandGate(
  authority: RunnerFactoryAuthority,
  kind: 'shell' | 'agent',
  definitionId: string,
): Extract<RunnerGate, { kind: 'shell' | 'agent' }> {
  const expected = {
    slot: authority.slot,
    preparationId: authority.preparationId,
    command: { kind: 'configured-custom' as const, definitionId },
  };
  const gate = runnerGateFor(
    authority.gates,
    kind === 'shell' ? { ...expected, kind: 'shell' } : { ...expected, kind: 'agent' },
  );
  if (gate.kind !== kind) {
    throw error('runner-gate-mismatch', 'Configured runner gate is invalid.');
  }
  return gate;
}

export const customRunnerFactoryError = {
  runtimeUnavailable: (role: ActiveRunnerRole) =>
    error(
      'custom-runner-runtime-unavailable',
      `Configured custom ${role} requires a custom runner runtime.`,
    ),
} as const;

export function resolveConfiguredCustomGate(
  options: Readonly<{
    authority: RunnerFactoryAuthority;
    configured: ConfiguredCustomRunner;
    customRuntime: CustomRunnerRuntimePort | undefined;
    role: ActiveRunnerRole;
  }>,
): Readonly<{ runtime: CustomRunnerRuntimePort; invocation: AdmittedCustomRunnerInvocation }> {
  const { authority, configured, customRuntime, role } = options;
  const kind = configured.command.contract === 'output' ? 'shell' : 'agent';
  const gate = configuredCommandGate(authority, kind, configured.command.id);
  if (gate.command.kind !== 'configured-custom') {
    throw error('runner-gate-mismatch', `Configured ${role} gate is invalid.`);
  }
  if (customRuntime === undefined) {
    throw customRunnerFactoryError.runtimeUnavailable(role);
  }
  return { runtime: customRuntime, invocation: gate.command.invocation };
}

function assertCliPlannerTool(tool: string, seat: PlannerTierRole): void {
  if (!includes(PLANNER_CLI_TOOL_IDS, tool)) {
    throw runnerConfigError.missingToolConfig(tool, seat);
  }
}

export function assertCliImplementerTool(tool: string): void {
  if (!includes(IMPLEMENTER_CLI_TOOL_IDS, tool)) {
    throw runnerConfigError.missingToolConfig(tool, 'implementer');
  }
}

/**
 * One admission path (REQ-016, REQ-018, REQ-047): every planner construction
 * crosses this decision before any adapter exists, so no backend can bypass
 * capability admission. A configured argument vector that overrides authority
 * SPLITBRIEF owns is a typed zero-dispatch refusal; an admitted CLI tool is
 * bound to its run seat, whose gate the adapter revalidates immediately before
 * every spawn.
 */
export function admitPlannerBackend(
  input: Readonly<{
    config: Config;
    authority: RunnerFactoryAuthority;
    seat: PlannerTierRole;
  }>,
): Readonly<{ gate: RunnerGate; cliSeat?: CliSeat | undefined }> {
  const runner = input.config.planner;
  if (runner.kind === 'cli') {
    assertCliPlannerTool(runner.tool, input.seat);
    const violations = semanticConfiguredArgViolations(runner.args ?? []);
    if (violations.length > 0) {
      throw error(
        'planner-configured-args-rejected',
        `The ${runner.tool} ${input.seat} is not admitted: the configured arguments override authority SPLITBRIEF owns: ${violations.join(', ')}`,
        { backend: runner.tool, missing: ['configuration'] },
      );
    }
  }
  const gate = runnerGateFor(
    input.authority.gates,
    gateExpectation({
      runner,
      slot: input.authority.slot,
      preparationId: input.authority.preparationId,
    }),
  );
  return gate.kind === 'cli'
    ? { gate, cliSeat: input.authority.cliSeats.seat(input.authority.slot) }
    : { gate };
}
