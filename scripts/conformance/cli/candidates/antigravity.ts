import { contractSha256 } from '../../../../src/utils/contract-sha256.js';
import type {
  CliPlannerAdapter,
  CliImplementerAdapter,
} from '../../../../src/engine/runners/cli-tools/contract.js';
import {
  ANTIGRAVITY_ID,
  ANTIGRAVITY_COMMAND,
  ANTIGRAVITY_VERSION_ARGS,
  ANTIGRAVITY_INPUT_ARGS,
  ANTIGRAVITY_OUTPUT_ARGS,
  ANTIGRAVITY_PLANNER_ARGS,
  antigravityPlannerAdapter,
  antigravityImplementerAdapter,
} from '../../../../src/engine/runners/cli-tools/antigravity/adapter.js';
import { CLI_PROJECT_DIR_SENTINEL } from '../../../../src/engine/runners/cli-tools/sentinels.js';

export type RawAntigravityCliContract = Readonly<{
  id: typeof ANTIGRAVITY_ID;
  command: typeof ANTIGRAVITY_COMMAND;
  role: 'planner' | 'implementer';
  versionArgs: readonly ['--version'];
  auth: Readonly<{ kind: 'none'; env: readonly [] }>;
  rawInvocation: readonly string[];
  promptTransport: 'stdin';
  expectedRawTerminal: 'result';
  asOf: '2026-09-23';
}>;

export type AntigravityCliConformanceCandidate = Readonly<{
  id: typeof ANTIGRAVITY_ID;
  role: 'planner' | 'implementer';
  rawContract: RawAntigravityCliContract;
  contractSha256: string;
  adapter: CliPlannerAdapter<'antigravity'> | CliImplementerAdapter<'antigravity'>;
}>;

function rawContract(role: 'planner' | 'implementer'): RawAntigravityCliContract {
  return {
    id: ANTIGRAVITY_ID,
    command: ANTIGRAVITY_COMMAND,
    role,
    versionArgs: ANTIGRAVITY_VERSION_ARGS,
    // `agy` documents no API-key environment variable; `agy models` is the auth probe.
    auth: { kind: 'none', env: [] },
    // agy 1.2.9 does not resolve a relative `--add-dir`: with `.` its shell still started in
    // `~/.gemini/antigravity-cli/scratch`. The raw harness fills in the absolute project path.
    rawInvocation: [
      ...ANTIGRAVITY_INPUT_ARGS,
      ...(role === 'planner' ? ANTIGRAVITY_PLANNER_ARGS : ['--dangerously-skip-permissions']),
      '--add-dir',
      CLI_PROJECT_DIR_SENTINEL,
      ...ANTIGRAVITY_OUTPUT_ARGS,
    ],
    promptTransport: 'stdin',
    expectedRawTerminal: 'result',
    asOf: '2026-09-23',
  };
}

const antigravityPlannerRawContract = rawContract('planner');
const antigravityImplementerRawContract = rawContract('implementer');

export const CLI_CONFORMANCE_CANDIDATES: readonly AntigravityCliConformanceCandidate[] =
  Object.freeze([
    Object.freeze({
      id: ANTIGRAVITY_ID,
      role: 'planner',
      rawContract: antigravityPlannerRawContract,
      contractSha256: contractSha256(antigravityPlannerRawContract),
      adapter: antigravityPlannerAdapter,
    }),
    Object.freeze({
      id: ANTIGRAVITY_ID,
      role: 'implementer',
      rawContract: antigravityImplementerRawContract,
      contractSha256: contractSha256(antigravityImplementerRawContract),
      adapter: antigravityImplementerAdapter,
    }),
  ]);
