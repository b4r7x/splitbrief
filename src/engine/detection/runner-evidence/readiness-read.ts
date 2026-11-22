import type { CliExecutableIdentity } from '../../../core/discovery/detection/executable.js';
import { throwIfAborted } from '../../../utils/abort.js';
import { trackToolCheck } from '../../probe-activity.js';
import { revalidateCliExecutableIdentity } from '../../runners/cli-executable/identity.js';
import {
  type AuthProbeRun,
  probeDeclaredCliReadinessEvidence,
  type VersionProbeReads,
} from '../../runners/cli-tools/probe/declared-readiness.js';
import type { CliReadinessProbeEvidence } from '../../runners/cli-tools/probe/evidence.js';
import type { CliDeclaredProbeContract } from '../../runners/cli-tools/probe/contract.js';
import { detectionRuntimeNamespace, type CliRunnerDiscoveryContext } from '../cli-context.js';
import { runnerDiscoveryContextKey } from '../context-key.js';
import { createInFlightProbeSharing } from '../in-flight-probes.js';

type ReadinessRead = Readonly<{
  declared: CliReadinessProbeEvidence;
  authRun: AuthProbeRun | undefined;
}>;

type ReadinessReadInput = Readonly<{
  context: CliRunnerDiscoveryContext;
  projectDir: string;
  executable: CliExecutableIdentity;
  probe: CliDeclaredProbeContract;
  versionProbes: VersionProbeReads | undefined;
  signal: AbortSignal | undefined;
}>;

export type RunnerReadinessReads = (input: ReadinessReadInput) => Promise<ReadinessRead>;

export async function readCliReadiness(input: ReadinessReadInput): Promise<ReadinessRead> {
  const tool = input.context.id;
  return trackToolCheck(tool, async () => {
    let authRun: AuthProbeRun | undefined;
    const declared = await probeDeclaredCliReadinessEvidence({
      tool,
      executable: input.executable,
      probe: input.probe,
      signal: input.signal,
      versionProbes: input.versionProbes,
      onAuthProbeRun: (run) => {
        authRun = run;
      },
    });
    throwIfAborted(input.signal);
    if ((await revalidateCliExecutableIdentity(input.executable)) !== 'match') {
      return {
        declared: { version: { kind: 'cancelled' }, auth: 'cancelled' },
        authRun: undefined,
      };
    }
    return { declared, authRun };
  });
}

/** One discovery pass may reuse its own observation. Each lane cancels only its own wait. */
export function createRunnerReadinessReads(): RunnerReadinessReads {
  const inFlight = createInFlightProbeSharing<ReadinessRead>();
  const settled = new Map<string, Promise<ReadinessRead>>();
  return async (input) => {
    throwIfAborted(input.signal);
    const namespace = detectionRuntimeNamespace(input.executable);
    if (namespace === undefined) return readCliReadiness(input);
    const key = JSON.stringify([
      input.projectDir,
      input.executable.path,
      namespace,
      runnerDiscoveryContextKey(input.context),
    ]);
    const previous = settled.get(key);
    if (previous !== undefined) return previous;
    return inFlight.share({
      key,
      signal: input.signal,
      run: (signal) => {
        const read = readCliReadiness({ ...input, signal });
        const remember = () => {
          if (!signal?.aborted) settled.set(key, read);
        };
        void read.then(remember, remember);
        return read;
      },
    });
  };
}
