import { contractSha256 } from '../../../../src/utils/contract-sha256.js';
import type {
  CliPlannerAdapter,
  CliImplementerAdapter,
} from '../../../../src/engine/runners/cli-tools/contract.js';
import {
  COPILOT_ID,
  COPILOT_COMMAND,
  COPILOT_VERSION_ARGS,
  copilotPlannerAdapter,
  copilotImplementerAdapter,
} from '../../../../src/engine/runners/cli-tools/copilot/adapter.js';

export type RawCopilotCliContract = Readonly<{
  id: typeof COPILOT_ID;
  command: typeof COPILOT_COMMAND;
  role: 'planner' | 'implementer';
  versionArgs: readonly ['--version'];
  auth: Readonly<{
    kind: 'env-or-native';
    env: readonly ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'];
  }>;
  rawInvocation: readonly string[];
  promptTransport: 'stdin';
  expectedRawTerminal: 'process-exit';
  asOf: '2026-09-21';
}>;

export type CopilotCliConformanceCandidate = Readonly<{
  id: typeof COPILOT_ID;
  role: 'planner' | 'implementer';
  rawContract: RawCopilotCliContract;
  contractSha256: string;
  adapter: CliPlannerAdapter<'copilot'> | CliImplementerAdapter<'copilot'>;
}>;

function rawContract(role: 'planner' | 'implementer'): RawCopilotCliContract {
  return {
    id: COPILOT_ID,
    command: COPILOT_COMMAND,
    role,
    versionArgs: COPILOT_VERSION_ARGS,
    auth: { kind: 'env-or-native', env: ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'] },
    rawInvocation:
      role === 'planner'
        ? ['--plan', '--allow-all-tools', '--no-ask-user', '--output-format', 'json']
        : ['--allow-all', '--output-format', 'json'],
    promptTransport: 'stdin',
    expectedRawTerminal: 'process-exit',
    asOf: '2026-09-21',
  };
}

const plannerRawContract = rawContract('planner');
const implementerRawContract = rawContract('implementer');

export const CLI_CONFORMANCE_CANDIDATES: readonly CopilotCliConformanceCandidate[] = Object.freeze([
  Object.freeze({
    id: COPILOT_ID,
    role: 'planner',
    rawContract: plannerRawContract,
    contractSha256: contractSha256(plannerRawContract),
    adapter: copilotPlannerAdapter,
  }),
  Object.freeze({
    id: COPILOT_ID,
    role: 'implementer',
    rawContract: implementerRawContract,
    contractSha256: contractSha256(implementerRawContract),
    adapter: copilotImplementerAdapter,
  }),
]);
