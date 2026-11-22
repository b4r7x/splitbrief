import { z } from 'zod';
import { KNOWN_API_PROVIDER_IDS } from '../../providers/api-catalog.js';
import type { CliToolId } from '../../runners/cli-tool/types.js';
import type { RunnerEvidence } from '../runner-evidence.js';
import { DetectedModelSchema } from './model.js';

export const CLI_READINESS_STATES = [
  'ready',
  'unavailable',
  'untrusted',
  'unauthenticated',
  'incompatible',
  'unverified',
  'disabled',
] as const;
export const CliReadinessStateSchema = z.enum(CLI_READINESS_STATES);
export type CliReadinessState = z.infer<typeof CliReadinessStateSchema>;

export const NON_READY_CLI_READINESS_STATES = Object.freeze(
  CLI_READINESS_STATES.filter(
    (state): state is Exclude<CliReadinessState, 'ready'> => state !== 'ready',
  ),
);

export const CliTrustStateSchema = z.enum(['trusted', 'untrusted', 'not-checked']);
export type CliTrustState = z.infer<typeof CliTrustStateSchema>;

export const CliCompatibilityStateSchema = z.enum([
  'compatible',
  'incompatible',
  'unverified',
  'timeout',
  'not-checked',
]);
export type CliCompatibilityState = z.infer<typeof CliCompatibilityStateSchema>;

export const CliAuthStateSchema = z.enum([
  'authenticated',
  'unauthenticated',
  'keyring',
  'unknown',
  'timeout',
  'not-required',
  'not-checked',
]);
export type CliAuthState = z.infer<typeof CliAuthStateSchema>;

export type CliDiagnostic =
  | Readonly<{ state: 'ready'; remediation: null }>
  | Readonly<{ state: Exclude<CliReadinessState, 'ready'>; remediation: string }>;

/** The canonical facts observed for a CLI tool and its host model selection. */
export type CliToolDetection = Readonly<{
  tool: CliToolId;
  evidence: RunnerEvidence;
  selectedModel?: string | undefined;
}>;

/**
 * Mirrors the engine's provider catalog failure kinds
 * (PROVIDER_CATALOG_FAILURE_KINDS in src/engine/providers/types.ts); core
 * cannot import engine. providerDetectionFromOutcome assigns the engine kind
 * to this type, so a divergence fails the typecheck there.
 */
export const PROVIDER_DETECTION_FAILURE_KINDS = [
  'endpoint-invalid',
  'missing-credential',
  'invalid-credential',
  'policy-denied',
  'privacy-filtered',
  'guardrail-filtered',
  'offline',
  'timeout',
  'malformed',
  'request-failed',
] as const;
export const ProviderDetectionFailureKindSchema = z.enum(PROVIDER_DETECTION_FAILURE_KINDS);

/**
 * Legacy presentation wire contract. Its `available` and `hasKey` fields do
 * not independently authorize workflow start. `failure` is absent on payloads
 * cached before it existed; consumers treat undefined as unknown.
 */
export const ProviderDetectionSchema = z
  .object({
    provider: z.enum(KNOWN_API_PROVIDER_IDS),
    available: z.boolean(),
    models: z.array(DetectedModelSchema).optional(),
    isLocal: z.boolean(),
    hasKey: z.boolean().optional(),
    failure: ProviderDetectionFailureKindSchema.optional(),
    error: z.string().optional(),
  })
  .strict();
export type ProviderDetection = z.infer<typeof ProviderDetectionSchema>;
