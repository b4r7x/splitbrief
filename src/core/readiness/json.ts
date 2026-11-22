import {
  type ReadinessDiagnosticStateId,
  type ReadinessModelSelection,
  READINESS_MODEL_SELECTIONS,
} from '../schemas/readiness.js';
import { cliExecutableTrustRemediation, UNVERIFIED_AUTH_FIX } from './cli-remediation.js';
import type { ReadinessCheck, ReadinessReport } from './types.js';

export const READINESS_DIAGNOSTIC_REMEDIATION: Readonly<
  Record<ReadinessDiagnosticStateId, string>
> = {
  'missing-binary': 'Install the configured CLI, then run `splitbrief doctor` again.',
  'untrusted-path': cliExecutableTrustRemediation('the configured CLI', 'doctor'),
  'incompatible-version': 'Install the tested CLI version, then run `splitbrief doctor` again.',
  'version-timeout':
    'Run the configured CLI with `--version` in a terminal and wait for it to finish, then run `splitbrief doctor` again.',
  unauthenticated: 'Sign in to the configured CLI, then run `splitbrief doctor` again.',
  'auth-unknown':
    'If a call to the CLI fails to authenticate, sign in again. Stored credentials do not prove a session; only a real call does.',
  'auth-timeout': UNVERIFIED_AUTH_FIX,
  'auth-offline': 'Check the network connection, then run `splitbrief doctor` again.',
  'auth-malformed':
    'Run `splitbrief doctor` again. If the result is still unreadable, update the CLI.',
  'auth-policy-denied': 'Check the account and access policy, then run `splitbrief doctor` again.',
  'endpoint-invalid':
    'Fix the provider endpoint to match its declared policy, then run `splitbrief doctor` again.',
  'credential-family-mismatch':
    'Use a credential that matches the declared provider family, then run `splitbrief doctor` again.',
  'protocol-failure':
    'Check the CLI or provider version and output protocol, then run `splitbrief doctor` again.',
  'quota-rate-limit':
    'Wait for quota or rate limits to reset, reduce request volume, or switch providers, then run `splitbrief doctor` again.',
  'conflicting-args':
    'Remove conflicting runner arguments from the config, then run `splitbrief doctor` again.',
};

export interface ReadinessDiagnosticCheckJson {
  id: string;
  severity: ReadinessCheck['severity'];
  summary: string;
  stateId: ReadinessDiagnosticStateId | null;
  remediation: string | null;
  details?: string[] | undefined;
  nextAction?: ReadinessCheck['nextAction'];
  modelSelection?: ReadinessModelSelection | undefined;
  seats?: string[] | undefined;
  timeout?: number | undefined;
  idleKillMs?: number | undefined;
}

export interface ReadinessReportJson {
  generatedAt: string;
  projectDir: string;
  status: ReadinessReport['status'];
  counts: ReadinessReport['counts'];
  nextAction: ReadinessReport['nextAction'];
  checks: ReadinessDiagnosticCheckJson[];
  metadata: ReadinessReport['metadata'];
}

/**
 * Fall back to error kinds and HTTP status text from nested runner or provider
 * failures. Producers that know the family set `diagnosticState`.
 */
const DIAGNOSTIC_TEXT_STATES: readonly (readonly [RegExp, ReadinessDiagnosticStateId])[] = [
  [/\bprovider-endpoint-invalid\b|\bapi-base-[a-z-]+\b/, 'endpoint-invalid'],
  [/\bprovider-credential-prefix-mismatch\b/, 'credential-family-mismatch'],
  [/\bprotocol-failure\b/, 'protocol-failure'],
  [
    /\b(?:http(?:\/\d+(?:\.\d+)?)?|status(?:[ _-]?code)?)["']?(?:\s*[:=]\s*|\s+)(?:\(\s*429\s*\)|["']?429\b(?!\.\d))|(?<![\w.+-])429\s+(?:too\s+many\s+requests|status\s+code)\b/i,
    'quota-rate-limit',
  ],
  [/\busage-limit\b/, 'quota-rate-limit'],
  [/\bconflicting-args\b/, 'conflicting-args'],
  [/\bspawn-not-found\b/, 'missing-binary'],
  [/\bincompatible-version\b/, 'incompatible-version'],
  [/\bunauthenticated\b/, 'unauthenticated'],
];

function errorTextStateId(check: ReadinessCheck): ReadinessDiagnosticStateId | null {
  const fields = [check.summary, check.fix, ...(check.details ?? [])];
  const matched = DIAGNOSTIC_TEXT_STATES.find(([pattern]) =>
    fields.some((field) => field !== undefined && pattern.test(field)),
  );
  return matched ? matched[1] : null;
}

export function deriveReadinessDiagnosticState(
  check: ReadinessCheck,
): ReadinessDiagnosticStateId | null {
  return check.diagnosticState ?? errorTextStateId(check);
}

export function readinessCheckRemediation(check: ReadinessCheck): string | null {
  if (check.fix) return check.fix;
  const stateId = deriveReadinessDiagnosticState(check);
  return stateId === null ? null : READINESS_DIAGNOSTIC_REMEDIATION[stateId];
}

/**
 * Metadata is a free-form bag that may hold identity-bearing values, so the JSON
 * surface publishes named fields only. `modelSelection` is published because a
 * consumer cannot otherwise tell automatic selection from an unset model — both
 * serialize their resolved model as absent.
 */
function checkModelSelection(check: ReadinessCheck): ReadinessModelSelection | undefined {
  const value = check.metadata?.modelSelection;
  return READINESS_MODEL_SELECTIONS.find((candidate) => candidate === value);
}

export function serializeReadinessCheckJson(check: ReadinessCheck): ReadinessDiagnosticCheckJson {
  const stateId = deriveReadinessDiagnosticState(check);
  const remediation = readinessCheckRemediation(check);
  const modelSelection = checkModelSelection(check);
  const { timeout, idleKillMs } = check.metadata ?? {};
  return {
    id: check.id,
    severity: check.severity,
    summary: check.summary,
    stateId,
    remediation,
    ...(check.details !== undefined && { details: check.details }),
    ...(check.nextAction !== undefined && { nextAction: check.nextAction }),
    ...(modelSelection !== undefined && { modelSelection }),
    ...(check.runnerCause !== undefined && { seats: check.runnerCause.seats }),
    ...(check.severity === 'warning' &&
      check.id.endsWith('.timeout-disables-watchdog') &&
      typeof timeout === 'number' &&
      typeof idleKillMs === 'number' && { timeout, idleKillMs }),
  };
}

export function serializeReadinessReportJson(report: ReadinessReport): ReadinessReportJson {
  return {
    generatedAt: report.generatedAt,
    projectDir: report.projectDir,
    status: report.status,
    counts: report.counts,
    nextAction: report.nextAction,
    checks: report.sections.flatMap((section) =>
      section.checks.map((check) => serializeReadinessCheckJson(check)),
    ),
    metadata: report.metadata,
  };
}
