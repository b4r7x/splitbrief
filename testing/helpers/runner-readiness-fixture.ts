import type { CliExecutableIdentity } from '../../src/core/discovery/detection/executable.js';
import {
  cliReadinessFactsFromDetection,
  deriveCliReadiness,
} from '../../src/core/readiness/cli-remediation.js';
import { defaultCliAuthChannel } from '../../src/core/runners/cli-tool/catalog.js';
import type { CliToolId } from '../../src/core/runners/cli-tool/types.js';
import { detectRunnerEvidence } from '../../src/engine/detection/runner-evidence/detect.js';
import { readCliReadiness } from '../../src/engine/detection/runner-evidence/readiness-read.js';
import {
  fingerprintsEqual,
  readExecutableIdentity,
} from '../../src/engine/runners/cli-executable/identity.js';
import type { CliDeclaredProbeContract } from '../../src/engine/runners/cli-tools/probe/contract.js';

export async function readFixtureReadiness(
  input: Readonly<{
    tool: CliToolId;
    executable: CliExecutableIdentity;
    probe: CliDeclaredProbeContract;
    signal?: AbortSignal | undefined;
  }>,
) {
  const { tool, executable, probe, signal } = input;
  const evidence = await detectRunnerEvidence({
    context: {
      role: 'planner',
      kind: 'cli',
      id: tool,
      authChannel: defaultCliAuthChannel(tool).id,
      credentialPresent: false,
      configGeneration: 'readiness-fixture',
    },
    signal,
    resolveExecutable: async () => {
      const receipt = await readExecutableIdentity(executable.path);
      return receipt !== null && fingerprintsEqual(receipt.fingerprint, executable.fingerprint)
        ? receipt
        : executable;
    },
    readinessReads: (request) => readCliReadiness({ ...request, probe }),
  });
  return deriveCliReadiness(cliReadinessFactsFromDetection({ tool, evidence }));
}
