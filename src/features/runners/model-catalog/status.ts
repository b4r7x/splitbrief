import type {
  CliToolDetection,
  ProviderDetection,
} from '../../../core/discovery/detection/tool.js';
import type { SavedCatalogOf } from '../../../core/discovery/catalog-read-merge.js';
import type { CliToolDescriptor } from '../../../core/runners/cli-tool/types.js';
import {
  cliReadinessFactsFromDetection,
  cliReadinessRemediation,
  cliToolReadiness,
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

export function deriveCliStatus(
  descriptor: CliToolDescriptor,
  detections: PickerDetectionSnapshot,
): PickerOptionStatus {
  const cliDetection = findCliDetection(detections, descriptor.id);
  if (cliDetection === undefined)
    return detections.checkingCliTools === true
      ? { state: 'checking', remediation: 'Checking version and sign-in…' }
      : { state: 'unchecked', remediation: 'Press ctrl+r to check this tool.' };
  const { state, configuredProviders } = cliToolReadiness(
    cliDetection,
    detections.cliCatalog?.(cliDetection.tool),
  );
  if (state === 'ready') {
    return {
      state,
      remediation: null,
      ...(configuredProviders !== undefined && { configuredProviders }),
    };
  }
  return {
    state,
    remediation:
      configuredProviders === undefined
        ? cliReadinessRemediation(cliReadinessFactsFromDetection(cliDetection), state, 'picker')
        : PROVIDER_SIGN_IN_REMEDIATION,
  };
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
