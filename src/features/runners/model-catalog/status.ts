import type {
  CliToolDetection,
  ProviderDetection,
} from '../../../core/discovery/detection/tool.js';
import { cliProviderAuthFacts } from '../../../core/discovery/detection/auth.js';
import type { CliReadinessState } from '../../../core/discovery/detection/tool.js';
import type { SavedCatalog, SavedCatalogOf } from '../../../core/discovery/catalog-read-merge.js';
import type { CliToolDescriptor } from '../../../core/runners/cli-tool/types.js';
import { servedProviders } from '../../../core/runners/route-auth.js';
import {
  cliDetectionDiagnostic,
  type PickerStatusState,
  thenRecheck,
} from '../../../core/readiness/cli-remediation.js';
import type {
  ConfiguredProviderConnection,
  ConfiguredProviderRuntime,
} from '../../../engine/detection/provider-outcomes.js';

export type PickerOptionStatus =
  | {
      state: 'ready';
      remediation: null;
      /**
       * Deduplicated provider names from the tool's own credential listing, or,
       * when it stores no credential, the providers its model listing serves.
       * Present only when a provider oracle ran; absent for presence-derived
       * readiness.
       */
      configuredProviders?: readonly string[] | undefined;
    }
  | { state: Exclude<PickerStatusState, 'ready'>; remediation: string };

/**
 * The CLI verdicts and any checks in flight are independent of remembered model rows.
 */
export type PickerDetectionSnapshot = Readonly<{
  cliTools: readonly CliToolDetection[];
  providers: readonly ProviderDetection[];
  checkingCliTools?: boolean;
  pendingProviders?: readonly ConfiguredProviderConnection[];
  /** Memory-only role/provider outcomes for the active configured connections. */
  providerOutcomes?: readonly ConfiguredProviderRuntime[] | undefined;
  /** Each CLI tool's own model listing, which tells a provider set up in the tool's config. */
  cliCatalog?: SavedCatalogOf | undefined;
  hasApiKeyOverride?: (provider: string) => boolean;
}>;

function findCliDetection(
  detections: PickerDetectionSnapshot,
  tool: string,
): CliToolDetection | undefined {
  return detections.cliTools.find((item) => item.tool === tool);
}

const PROVIDER_SIGN_IN_REMEDIATION = `Sign in or configure a provider, ${thenRecheck('picker')}. Free models require sign-in.`;

/**
 * A provider-dependent CLI's own credential listing outranks presence-derived
 * auth, but only on the auth axis: trust, compatibility, and availability
 * blockers stand. An unread credential listing resolves nothing
 * so the presence-derived diagnostic keeps governing. A tool that stores no
 * credential is ready on the providers its model listing serves.
 */
function providerFactStatus(
  descriptor: CliToolDescriptor,
  detection: CliToolDetection,
  state: CliReadinessState,
  catalog: SavedCatalog | null | undefined,
): PickerOptionStatus | undefined {
  if (descriptor.auth.kind !== 'provider-dependent') return undefined;
  const facts = cliProviderAuthFacts(detection.evidence.providerAuth);
  if (facts === undefined) return undefined;
  if (state !== 'ready' && state !== 'unauthenticated') {
    return undefined;
  }
  const providers =
    facts.length > 0
      ? [...new Set(facts.map((fact) => fact.provider))]
      : servedProviders({
          tool: detection.tool,
          providerAuth: detection.evidence.providerAuth,
          catalog,
        });
  if (providers.length === 0) {
    return { state: 'unauthenticated', remediation: PROVIDER_SIGN_IN_REMEDIATION };
  }
  return { state: 'ready', remediation: null, configuredProviders: providers };
}

export function deriveCliStatus(
  descriptor: CliToolDescriptor,
  detections: PickerDetectionSnapshot,
): PickerOptionStatus {
  const cliDetection = findCliDetection(detections, descriptor.id);
  if (cliDetection === undefined)
    return detections.checkingCliTools === true
      ? { state: 'checking', remediation: 'Checking version and sign-in…' }
      : { state: 'unchecked', remediation: 'Press ctrl+r to check this tool.' };
  const diagnostic = cliDetectionDiagnostic(cliDetection, 'picker');
  return (
    providerFactStatus(
      descriptor,
      cliDetection,
      diagnostic.state,
      detections.cliCatalog?.(cliDetection.tool),
    ) ?? diagnostic
  );
}

export function resolveCliVersion(
  tool: string,
  detections: PickerDetectionSnapshot,
): string | undefined {
  const version = findCliDetection(detections, tool)?.evidence.compatibility;
  return version !== undefined && 'installedVersion' in version
    ? (version.installedVersion ?? undefined)
    : undefined;
}

export function isSelectable(status: PickerOptionStatus): boolean {
  return status.state === 'ready';
}
