import { runnerSlotId, type RunnerConfigSlot } from '../../config/accessors/runner-config.js';
import { formatSlotLabel } from '../../crew/identity.js';
import type { SavedCatalog } from '../../discovery/catalog-read-merge.js';
import { CLI_TOOL_CATALOG } from '../../runners/cli-tool/catalog.js';
import type { CliToolId } from '../../runners/cli-tool/types.js';
import {
  routeNoCredential,
  routeSignInCommand,
  type RouteAuthState,
} from '../../runners/route-auth.js';
import {
  cliReadinessCheckId,
  type CliReadinessResult,
  type ReadinessDiagnosticStateId,
} from '../../schemas/readiness.js';
import {
  cliSeatReadiness,
  cliUnverifiedAuthNotice,
  CODEX_KEYRING_SIGN_IN,
} from '../cli-remediation.js';
import type { ReadinessCheck, RunnerReadinessCauseId } from '../types.js';
import { assertNever } from '../../../utils/type-guards.js';

const REDACTED_EXECUTABLE_PATH = '[redacted executable path]';

/**
 * Readiness keeps the trusted identity for the start gate, but diagnostics are
 * public output (including `doctor --json`). Never publish the identity path.
 */
function diagnosticExecutablePath(result: CliReadinessResult): string | null {
  return result.executable === null ? null : REDACTED_EXECUTABLE_PATH;
}

/** A tool's remembered model catalog, which tells a route set up in the tool's own config. */
export type RememberedToolCatalog = Readonly<{ tool: CliToolId }> & SavedCatalog;

/** What each configured CLI seat's route is read against. */
export type CliRouteInputs = Readonly<{
  /** The model each CLI seat calls, by `runnerSlotId`: `auto` or no model resolved as start does. */
  seatModels: ReadonlyMap<string, string | undefined>;
  /** The tools' model lists: the saved list, or a fresh read when none is saved and a route waits on it. */
  catalogs: readonly RememberedToolCatalog[];
}>;

/** One seat of a configured CLI, as readiness reads it. */
export type ConfiguredCliSeat = Readonly<{
  slot: RunnerConfigSlot;
  model: string | undefined;
  selectedModel?: string | undefined;
}>;

/**
 * A seat whose model route the tool's own credential listing does not sign
 * in: the tool is ready, but every call on that route is refused. Readiness
 * and start report it the same way, with the tool's sign-in command.
 */
export function routeSignInCheck(
  slot: RunnerConfigSlot,
  auth: RouteAuthState,
): ReadinessCheck | undefined {
  if (auth.kind !== 'needs-sign-in') return undefined;
  const seat = formatSlotLabel(slot);
  return {
    id: `runners.route.${runnerSlotId(slot)}`,
    severity: 'warning',
    summary: `${seat}: ${routeNoCredential(auth.tool, auth.provider)}.`,
    fix: `Run \`${routeSignInCommand(auth.tool, auth.provider)}\`, or choose another model in Settings > Crew > ${seat}.`,
  };
}

export function cliSeatModelBlocker(
  slot: RunnerConfigSlot,
  tool: CliToolId,
  { state, selectedModel }: ReturnType<typeof cliSeatReadiness>,
): ReadinessCheck | undefined {
  if (state !== 'model-required') return undefined;
  const name = CLI_TOOL_CATALOG[tool].displayName;
  const seat = formatSlotLabel(slot);
  return {
    id: `runners.route.${runnerSlotId(slot)}`,
    severity: 'blocker',
    summary:
      selectedModel === undefined
        ? `SPLITBRIEF could not find the model selected in ${name}.`
        : `Model ${JSON.stringify(selectedModel)} names no provider that ${name} serves.`,
    fix:
      selectedModel === undefined
        ? `Choose a model in ${name} or in Settings > Crew > ${seat}.`
        : `Choose a provider/model ID from the ${name} model list in Settings > Crew > ${seat}.`,
    nextAction: 'prepare-runner',
  };
}

export function configuredCliReadinessChecks(
  configuredTools: ReadonlyMap<CliToolId, readonly ConfiguredCliSeat[]>,
  results: readonly CliReadinessResult[],
  catalogs: readonly RememberedToolCatalog[],
): ReadinessCheck[] {
  const resultsByTool = new Map(results.map((result) => [result.tool, result]));
  return [...configuredTools].flatMap(([tool, seats]) => {
    const result = resultsByTool.get(tool);
    if (result === undefined) return [missingCliReadinessCheck(tool)];
    const catalog = catalogs.find((saved) => saved.tool === tool);
    const routes = seats.map((seat) => ({
      seat,
      ...cliSeatReadiness({ ...result, selectedModel: seat.selectedModel }, seat.model, catalog),
    }));
    const routeChecks = routes.flatMap(
      ({ seat, ...readiness }) =>
        cliSeatModelBlocker(seat.slot, tool, readiness) ??
        routeSignInCheck(seat.slot, readiness.route) ??
        [],
    );
    const authBlocked = routes.filter(
      ({ state }) => state !== 'ready' && state !== 'model-required',
    );
    if (result.status === 'unauthenticated' && authBlocked.length === 0) {
      return [
        ...(routes.some(({ state }) => state === 'ready')
          ? [configRoutedCliReadinessCheck(result)]
          : []),
        ...routeChecks,
      ];
    }
    return [
      cliToolReadinessCheck(
        tool,
        result.status === 'unauthenticated' ? authBlocked.map(({ seat }) => seat) : seats,
        result,
        routeChecks.length > 0,
      ),
      ...routeChecks,
    ];
  });
}

function configRoutedCliReadinessCheck(result: CliReadinessResult): ReadinessCheck {
  const { id, metadata } = cliReadinessCheck(result, false);
  return {
    id,
    metadata,
    severity: 'ok',
    summary: `${CLI_TOOL_CATALOG[result.tool].displayName} is installed, trusted, compatible, and stores no credential; it calls the providers set up in its config.`,
  };
}

function cliToolReadinessCheck(
  tool: CliToolId,
  seats: readonly ConfiguredCliSeat[],
  result: CliReadinessResult,
  routeChecked: boolean,
): ReadinessCheck {
  const check = cliReadinessCheck(result, routeChecked);
  const cause = cliReadinessCause(result, check.diagnosticState);
  if (cause === undefined) return check;
  check.runnerCause = { tool, cause, seats: seats.map((seat) => formatSlotLabel(seat.slot)) };
  return check;
}

function cliReadinessCause(
  result: CliReadinessResult,
  diagnosticState: ReadinessDiagnosticStateId | undefined,
): RunnerReadinessCauseId | undefined {
  if (diagnosticState !== undefined) return diagnosticState;
  if (result.status === 'disabled') return 'disabled';
  if (result.status === 'unverified' && !versionConfirmed(result)) return 'unknown-version';
  return undefined;
}

/** Start admits only a confirmed version, so an unverified tool without one blocks here too. */
function versionConfirmed(result: CliReadinessResult): boolean {
  return result.installedVersion !== null && result.compatibility === 'compatible';
}

function missingCliReadinessCheck(tool: CliToolId): ReadinessCheck {
  const descriptor = CLI_TOOL_CATALOG[tool];
  return {
    id: cliReadinessCheckId(tool),
    severity: 'blocker',
    summary: `${descriptor.displayName} has no current readiness probe result.`,
    nextAction: 'prepare-runner',
    fix: `Run \`splitbrief doctor\` again to check ${descriptor.displayName}.`,
    metadata: {
      tool,
      status: 'unverified',
      installation: 'not-checked',
      trust: 'not-checked',
      compatibility: 'not-checked',
      auth: 'not-checked',
      executablePath: null,
    },
  };
}

function cliReadinessDiagnosticState(
  result: CliReadinessResult,
): ReadinessDiagnosticStateId | undefined {
  switch (result.status) {
    case 'unavailable':
      return 'missing-binary';
    case 'untrusted':
      return 'untrusted-path';
    case 'incompatible':
      return 'incompatible-version';
    case 'unauthenticated':
      return 'unauthenticated';
    case 'unverified':
      if (result.compatibility === 'timeout') return 'version-timeout';
      if (!versionConfirmed(result)) return undefined;
      if (result.auth === 'timeout') return 'auth-timeout';
      return result.auth === 'unknown' ? 'auth-unknown' : undefined;
    case 'ready':
    case 'disabled':
      return undefined;
    default:
      return assertNever(result);
  }
}

/** `routeChecked`: a route row of the tool names the credential, so the tool row claims no sign-in. */
function cliReadinessCheck(result: CliReadinessResult, routeChecked: boolean): ReadinessCheck {
  const descriptor = CLI_TOOL_CATALOG[result.tool];
  const severity =
    result.status === 'ready'
      ? 'ok'
      : result.status === 'unverified' && versionConfirmed(result)
        ? 'warning'
        : 'blocker';
  const diagnosticState = cliReadinessDiagnosticState(result);
  return {
    id: result.checkId,
    severity,
    summary: cliReadinessSummary(result, descriptor.displayName, routeChecked),
    ...(result.remediation !== null && { fix: result.remediation }),
    ...(diagnosticState !== undefined && { diagnosticState }),
    ...(severity === 'blocker' && { nextAction: 'prepare-runner' as const }),
    metadata: {
      tool: result.tool,
      status: result.status,
      installation: result.installation,
      trust: result.trust,
      installedVersion: result.installedVersion,
      testedVersion: result.testedVersion,
      compatibility: result.compatibility,
      auth: result.auth,
      executablePath: diagnosticExecutablePath(result),
      probedAt: result.probedAt,
    },
  };
}

function cliReadinessSummary(
  result: CliReadinessResult,
  name: string,
  routeChecked: boolean,
): string {
  switch (result.status) {
    case 'ready':
      if (result.auth === 'not-required')
        return `${name} is installed, trusted, compatible, and does not require authentication.`;
      return routeChecked
        ? `${name} is installed, trusted and compatible.`
        : `${name} is installed, trusted, compatible, and signed in.`;
    case 'disabled':
      return `${name} is disabled.`;
    case 'unavailable':
      return `${name} is not installed.`;
    case 'untrusted':
      return `${name} executable could not be trusted.`;
    case 'incompatible':
      return `${name} version is not compatible.`;
    case 'unauthenticated':
      return result.auth === 'keyring' ? CODEX_KEYRING_SIGN_IN : `${name} is not signed in.`;
    case 'unverified':
      if (result.compatibility === 'timeout') return `${name} version check timed out.`;
      if (!versionConfirmed(result)) return `${name} version could not be confirmed as compatible.`;
      return cliUnverifiedAuthNotice(result.tool, result.auth === 'timeout' ? 'timeout' : 'unknown')
        .message;
    default:
      return assertNever(result);
  }
}
