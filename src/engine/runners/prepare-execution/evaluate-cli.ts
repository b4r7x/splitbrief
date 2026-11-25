import {
  type RunnerConfig,
  runnerRoleForSlot,
} from '../../../core/config/accessors/runner-config.js';
import { formatSlotLabel } from '../../../core/crew/identity.js';
import { isUnverifiedAuth, type RunnerEvidence } from '../../../core/discovery/runner-evidence.js';
import { resolveCliModel } from '../../../core/providers/automatic-model.js';
import {
  cliSeatModelBlocker,
  routeSignInCheck,
} from '../../../core/readiness/checks/cli-readiness.js';
import {
  cliNeedsHostModelSelection,
  cliSeatModel,
  cliSeatReadiness,
  cliUnverifiedAuthNotice,
  UNVERIFIED_AUTH_FIX,
} from '../../../core/readiness/cli-remediation.js';
import { CLI_TOOL_CATALOG, defaultCliAuthChannel } from '../../../core/runners/cli-tool/catalog.js';
import { READINESS_DIAGNOSTIC_STATE_IDS } from '../../../core/schemas/readiness.js';
import { throwIfAborted } from '../../../utils/abort.js';
import { includes } from '../../../utils/type-guards.js';
import { loadRememberedCatalogs } from '../../detection/cache/store.js';
import { cliSeatDiscoveryContext } from '../../detection/cli-context.js';
import {
  type RouteCatalog,
  savedRouteCatalog,
  routeReadsCatalog,
  freshRouteCatalog,
} from '../../detection/route-catalog.js';
import { runnerDiscoveryContextKey } from '../../detection/context-key.js';
import { readHostModelSelection } from '../host-model-selection.js';
import { type FreshCliStartGateResult, admitFreshCliStart } from '../start-gate.js';
import { cliAdmissionProblem } from './cli-admission.js';
import {
  type RunnerCandidate,
  type PreparationWarning,
  blockedCheck,
  warningCheck,
  admittedCheck,
} from './runner-candidates.js';
import type { PreparationContext, SlotEvaluation } from './types.js';

const READINESS_RETRY_DELAY_MS = 1500;

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function evaluateCli(
  candidate: RunnerCandidate & Readonly<{ runner: Extract<RunnerConfig, { kind: 'cli' }> }>,
  context: PreparationContext,
): Promise<SlotEvaluation> {
  const discoveryContext = cliSeatDiscoveryContext({
    role: runnerRoleForSlot(candidate.slot),
    runner: candidate.runner,
    config: context.config,
  });
  const expectedContextKey = runnerDiscoveryContextKey(discoveryContext);
  const detect = (): Promise<RunnerEvidence> =>
    context.deps.detectRunnerEvidence({
      context: discoveryContext,
      projectDir: context.projectDir,
      signal: context.signal,
      versionProbes: context.versionProbes,
    });
  let evidence = await detect();
  throwIfAborted(context.signal);
  const warnings: PreparationWarning[] = [];
  const { tool } = candidate.runner;
  const model = resolveCliModel(candidate.runner.model, tool);
  const usesProviderSelection =
    model === undefined && cliNeedsHostModelSelection({ tool, evidence });
  const providerSelection = usesProviderSelection ? await readHostModelSelection(tool) : null;
  const selectedModel = providerSelection?.model;
  const routeModel = cliSeatModel({ tool, selectedModel }, model);
  let catalog: RouteCatalog | undefined = savedRouteCatalog(
    await loadRememberedCatalogs(context.projectDir),
    tool,
    routeModel,
  );
  const readinessOf = (fresh: RunnerEvidence) =>
    cliSeatReadiness({ tool, evidence: fresh, selectedModel }, model, catalog);
  const admit = (fresh: RunnerEvidence, seatReady: boolean): FreshCliStartGateResult =>
    admitFreshCliStart({
      tool: candidate.runner.tool,
      evidence: fresh,
      expectedContextKey,
      expectedSelectionId: candidate.runner.model ?? 'unselected',
      interaction: context.policy.interaction,
      unverifiedAuth: context.policy.unverifiedAuth,
      seatReady,
    });
  let readiness = readinessOf(evidence);
  let admission = admit(evidence, readiness.state === 'ready');
  // A session channel's auth fact is whatever the tool's own status command
  // answered a moment ago, and that command is cold on the first call of a
  // continue: it can report no session for a host that has one. One denial is
  // not evidence enough to refuse the seat the run is resuming.
  if (
    admission.kind === 'denied' &&
    admission.reason.kind === 'authentication' &&
    defaultCliAuthChannel(candidate.runner.tool).id === 'session'
  ) {
    await wait(READINESS_RETRY_DELAY_MS, context.signal);
    throwIfAborted(context.signal);
    evidence = await detect();
    throwIfAborted(context.signal);
    readiness = readinessOf(evidence);
    admission = admit(evidence, readiness.state === 'ready');
    if (evidence.auth === 'verified') {
      warnings.push({
        code: 'readiness_probe_retried',
        message: `${CLI_TOOL_CATALOG[candidate.runner.tool].displayName} reported no sign-in at first and confirmed it on a second check.`,
      });
    }
  }
  // The fresh list costs a tool call, so it is read only when the route waits on it and the gate
  // would admit the seat were the route callable: a seat refused on another fact never reads it.
  if (routeReadsCatalog(readiness.route) && admit(evidence, true).kind === 'admitted') {
    catalog = await freshRouteCatalog(context.routeCatalogs, candidate.runner.tool, () =>
      context.deps.detectRunnerEvidence({
        context: discoveryContext,
        projectDir: context.projectDir,
        signal: context.signal,
        versionProbes: context.versionProbes,
        includeCatalog: true,
        catalogNamesProject: true,
      }),
    );
    throwIfAborted(context.signal);
    readiness = readinessOf(evidence);
    admission = admit(evidence, readiness.state === 'ready');
  }
  if (admission.kind === 'denied' && admission.reason.kind === 'authentication') {
    const check = cliSeatModelBlocker(candidate.slot, tool, readiness);
    if (check !== undefined) return { kind: 'blocked', check };
  }
  if (admission.kind === 'disclosure-required') {
    return {
      kind: 'blocked',
      check: blockedCheck(
        candidate.slot,
        candidate.runner.kind,
        'Authentication needs review.',
        UNVERIFIED_AUTH_FIX,
      ),
    };
  }
  if (admission.kind === 'denied') {
    const problem = cliAdmissionProblem({
      reason: admission.reason,
      tool: candidate.runner.tool,
      compatibility: evidence.compatibility,
    });
    return {
      kind: 'blocked',
      check: {
        ...blockedCheck(candidate.slot, candidate.runner.kind, problem.message, problem.fix),
        nextAction: 'prepare-runner',
        ...(includes(READINESS_DIAGNOSTIC_STATE_IDS, problem.cause) && {
          diagnosticState: problem.cause,
        }),
        runnerCause: {
          tool: candidate.runner.tool,
          cause: problem.cause,
          seats: [formatSlotLabel(candidate.slot)],
        },
      },
    };
  }
  if (
    context.policy.purpose === 'spec' &&
    context.policy.unverifiedAuth === 'disclosed' &&
    isUnverifiedAuth(evidence.auth)
  ) {
    const { cause, message } = cliUnverifiedAuthNotice(candidate.runner.tool, evidence.auth);
    warnings.push({ code: cause, message });
  }
  // The seat starts, but every call on a route with no credential is refused: the seat reads
  // ready with warnings, and the warning code names the readiness route check it restates.
  const routeCheck = routeSignInCheck(candidate.slot, readiness.route);
  if (routeCheck !== undefined) {
    warnings.push({ code: routeCheck.id, message: routeCheck.summary });
  }
  const hostSelection = usesProviderSelection
    ? providerSelection
    : model === undefined
      ? await readHostModelSelection(
          candidate.runner.tool,
          process.env,
          evidence.catalog.kind === 'success' ? evidence.catalog.value : catalog?.models,
        )
      : null;
  const details =
    hostSelection === null
      ? []
      : [`Host model ${hostSelection.model} (from ${hostSelection.source})`];
  return {
    kind: 'admitted',
    check:
      warnings.length > 0
        ? {
            ...warningCheck(candidate.slot, candidate.runner.kind, warnings, details),
            ...(routeCheck !== undefined && { fix: routeCheck.fix }),
          }
        : admittedCheck(candidate.slot, candidate.runner.kind, details),
    gate: {
      kind: 'cli',
      slot: candidate.slot,
      preparationId: context.preparationId,
      tool: candidate.runner.tool,
      executable: admission.gate.executable,
      installedVersion: admission.gate.installedVersion,
    },
  };
}
