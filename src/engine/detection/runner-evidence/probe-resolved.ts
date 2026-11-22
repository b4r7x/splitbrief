import type { CliExecutableIdentity } from '../../../core/discovery/detection/executable.js';
import type { DetectedModel } from '../../../core/discovery/detection/model.js';
import type { RunnerEvidence, ProbeOutcome } from '../../../core/discovery/runner-evidence.js';
import {
  CLI_TOOL_CATALOG,
  signInOutranksUnreadVersion,
} from '../../../core/runners/cli-tool/catalog.js';
import { throwIfAborted } from '../../../utils/abort.js';
import { providerOracleCommand } from '../../runners/cli-tools/probe/provider-oracle.js';
import { lookupCliReadinessProbe } from '../../runners/cli-tools/registry.js';
import { probeContextCatalog } from '../catalog-probe/probe.js';
import type { CliRunnerDiscoveryContext } from '../cli-context.js';
import {
  runnerEvidenceBase,
  credentialFromCliAuth,
  executableFactFromResolved,
  compatibilityFromVersion,
  modelRunFromCatalog,
} from './facts.js';
import { probeFailureEvidence, cancelledProbeEvidence } from './outcomes.js';
import { readCliReadiness } from './readiness-read.js';
import type { DetectRunnerEvidenceOptions } from './types.js';

/**
 * The probe work behind one resolved executable: version, auth and — only when
 * asked — the catalog. Each call owns its cancellation boundary.
 */
export async function probeResolvedCliEvidence(
  options: DetectRunnerEvidenceOptions,
  input: Readonly<{
    context: CliRunnerDiscoveryContext;
    observedAt: number;
    executable: CliExecutableIdentity;
    signal: AbortSignal | undefined;
  }>,
): Promise<RunnerEvidence> {
  const { context, observedAt, executable, signal } = input;
  const now = options.now ?? Date.now;
  const catalogRequested = options.includeCatalog === true;

  const probe = lookupCliReadinessProbe({ tool: context.id, role: context.role });

  const projectDir = options.projectDir ?? process.cwd();
  let read: Awaited<ReturnType<typeof readCliReadiness>>;
  try {
    read = await (options.readinessReads ?? readCliReadiness)({
      context,
      projectDir,
      executable,
      probe,
      signal,
      versionProbes: options.versionProbes,
    });
  } catch {
    throwIfAborted(signal);
    return probeFailureEvidence(context, observedAt, executable);
  }
  const { declared: declaredEvidence, authRun } = read;

  if (declaredEvidence.version.kind === 'cancelled' || declaredEvidence.auth === 'cancelled') {
    return cancelledProbeEvidence(context, observedAt, declaredEvidence.auth);
  }

  const executableFact = executableFactFromResolved(executable);
  const compatibility = compatibilityFromVersion({
    version: declaredEvidence.version,
    compatibility: CLI_TOOL_CATALOG[context.id].compatibility,
  });
  const credential = credentialFromCliAuth(context, declaredEvidence.auth);
  let catalog: ProbeOutcome<readonly DetectedModel[]>;
  if (!catalogRequested) {
    catalog = { kind: 'not-run' };
  } else if (executableFact.kind !== 'trusted') {
    catalog = { kind: 'unsupported' };
  } else if (
    signInOutranksUnreadVersion({
      tool: context.id,
      installedVersion:
        declaredEvidence.version.kind === 'success' ? declaredEvidence.version.value : null,
      signedOut: credential === 'absent',
    })
  ) {
    catalog = { kind: 'missing-credential' };
  } else if (declaredEvidence.version.kind === 'timeout') {
    catalog = { kind: 'timeout' };
  } else if (compatibility.kind !== 'compatible') {
    catalog = { kind: 'not-run' };
  } else {
    try {
      catalog = await probeContextCatalog({
        context,
        executable,
        probe,
        version: declaredEvidence.version,
        refresh: options.catalogRefresh ?? 'automatic',
        projectDir,
        namesProject: options.catalogNamesProject === true,
        now,
        signal,
        authProbeRun: authRun,
      });
    } catch {
      throwIfAborted(signal);
      catalog = { kind: 'command-failed', cause: 'Could not read the model list' };
    }
  }
  const base = runnerEvidenceBase(context, observedAt);
  const providerAuth =
    declaredEvidence.providerAuth ??
    (providerOracleCommand(context.id) === undefined
      ? undefined
      : {
          kind: 'unreadable' as const,
          reason:
            compatibility.kind === 'incompatible'
              ? ('version-mismatch' as const)
              : ('not-probed' as const),
        });
  return {
    ...base,
    installation: 'installed',
    executable: executableFact,
    compatibility,
    credential,
    auth: declaredEvidence.auth,
    catalog,
    modelRun: modelRunFromCatalog(context, base, catalog),
    ...(providerAuth !== undefined && { providerAuth }),
  };
}
