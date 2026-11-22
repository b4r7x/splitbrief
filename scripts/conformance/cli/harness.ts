import {
  runBoundedProcess,
  type BoundedProcessRunner,
} from '../../../src/lib/process/bounded-run.js';
import type { z } from 'zod';
import type { CliExecutableResolver } from '../../../src/engine/runners/cli-executable/types.js';
import { createSandboxEnv } from '../../../src/engine/runners/sandbox/env.js';
import type { RawCliCandidateContract } from './candidate-contract.js';
import { contractSha256 } from '../../../src/utils/contract-sha256.js';
import { redactCredentialOutput } from '../evidence-file.js';
import { sanitizeCandidateOutput } from '../evidence.js';
import type { CandidateEvidence } from '../evidence.js';
import { CONFORMANCE_EXIT_CODES } from '../evidence.js';
import { MAX_EVIDENCE_OUTPUT_BYTES } from '../evidence.js';

export const MAX_PROCESS_OUTPUT_BYTES = 64 * 1024;
export const INVOCATION_TIMEOUT_MS = 30_000;

export const CLI_CONFORMANCE_EXIT_CODES = CONFORMANCE_EXIT_CODES;

export type CliConformanceExitCode =
  (typeof CLI_CONFORMANCE_EXIT_CODES)[keyof typeof CLI_CONFORMANCE_EXIT_CODES];
export type CliConformanceVerdict = 'PASS' | 'OMIT';
export type CliConformanceRole = 'planner' | 'implementer';

export type CliConformanceEnvironment = Readonly<Record<string, string | undefined>>;

export type CliConformanceOptions = Readonly<{
  projectDir?: string | undefined;
  environment?: CliConformanceEnvironment | undefined;
  processRunner?: BoundedProcessRunner | undefined;
  resolveExecutable?: CliExecutableResolver | undefined;
}>;

export type RawCliConformanceOptions = CliConformanceOptions &
  Readonly<{
    contractJson: string;
    recordPath: string;
  }>;

export type ProductionCliConformanceOptions = CliConformanceOptions &
  Readonly<{
    modulePath: string;
    role: CliConformanceRole;
    recordPath: string;
  }>;

export type CliConformanceOutcome = Readonly<{
  exitCode: CliConformanceExitCode;
  verdict: CliConformanceVerdict;
  candidateId?: string | undefined;
  role?: CliConformanceRole | undefined;
  reason?: string | undefined;
}>;

export type RawCapture = z.infer<typeof CandidateEvidence>['rawCapture'];

export function safeReason(value: unknown): string {
  const message = value instanceof Error ? value.message : 'CLI conformance failed';
  return sanitizeCandidateOutput(message, MAX_EVIDENCE_OUTPUT_BYTES);
}

function environmentValue(
  environment: CliConformanceEnvironment,
  name: string,
): string | undefined {
  const value = environment[name];
  return value === undefined || value.trim().length === 0 ? undefined : value;
}

export function credentialsForContract(
  contract: RawCliCandidateContract,
  environment: CliConformanceEnvironment,
): string[] {
  return contract.auth.env
    .map((name) => environmentValue(environment, name))
    .filter((value): value is string => value !== undefined);
}

export function hasRequiredCredential(
  contract: RawCliCandidateContract,
  environment: CliConformanceEnvironment,
): boolean {
  return contract.auth.env.length === 0 || credentialsForContract(contract, environment).length > 0;
}

export function processRunnerOf(options: CliConformanceOptions): BoundedProcessRunner {
  return options.processRunner ?? runBoundedProcess;
}

export async function sandboxEnvironment(
  projectDir: string,
  contract: RawCliCandidateContract,
  provided: CliConformanceEnvironment | undefined,
): Promise<NodeJS.ProcessEnv> {
  const preserve = provided === undefined ? [...contract.auth.env] : [];
  const sandbox = await createSandboxEnv({ projectDir, preserveEnvKeys: preserve });
  if (provided === undefined) return sandbox;
  const result = { ...sandbox };
  for (const name of contract.auth.env) {
    const value = provided[name];
    if (value === undefined) delete result[name];
    else result[name] = value;
  }
  return result;
}

export function captureFor(opts: {
  contract: RawCliCandidateContract;
  stdout: string;
  stderr: string;
  credentials: readonly string[];
}): RawCapture {
  return {
    candidateId: opts.contract.id,
    role: opts.contract.role,
    contractSha256: contractSha256(opts.contract),
    stdout: redactCredentialOutput(opts.stdout, opts.credentials),
    stderr: redactCredentialOutput(opts.stderr, opts.credentials),
  };
}
