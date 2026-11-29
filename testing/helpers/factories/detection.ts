import type { ConfiguredProviderOutcome } from '../../../src/engine/detection/provider-outcomes.js';
import type { ConfiguredProviderPublication } from '../../../src/engine/detection/lane-channel.js';
import * as discovery from '../../../src/engine/detection/detect.js';
import * as detectionService from '../../../src/engine/detection/service/create.js';
import { modelCacheStore } from '../../../src/stores/discovery/model-cache/state.js';
import { detectionStore } from '../../../src/stores/discovery/detection.js';
import type {
  DetectionRefreshOutcomes,
  DetectionServiceResult,
} from '../../../src/engine/detection/service/types.js';
import type {
  DiscoveryRefreshRequest,
  DiscoverySourceContexts,
} from '../../../src/stores/discovery/model-cache/types.js';
import { mkdirSync } from 'node:fs';
import type {
  CliReadinessState,
  ProviderDetection,
  CliToolDetection,
} from '../../../src/core/discovery/detection/tool.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import type { CliToolId } from '../../../src/core/runners/cli-tool/types.js';
import { formatDigestBoundExecutableFingerprint } from '../../../src/core/discovery/detection/executable.js';
import type {
  AuthFact,
  ExecutableFact,
  CompatibilityFact,
} from '../../../src/core/discovery/runner-evidence.js';
import type { CliAuthState } from '../../../src/core/discovery/detection/tool.js';
import { saveRememberedCatalogs } from '../../../src/engine/detection/cache/store.js';
import type { RememberedCliCatalog } from '../../../src/engine/detection/cache/schema.js';
import { getSplitbriefPath } from '../../../src/core/paths.js';
import type { CliReadinessFacts } from '../../../src/core/schemas/readiness.js';
import {
  cliDetectionState,
  cliReadinessFactsFromDetection,
  cliReadinessRemediation,
} from '../../../src/core/readiness/cli-remediation.js';

const PROBE_EXECUTABLE = Object.freeze({
  path: '/opt/splitbrief/bin/cli-tool',
  fingerprint: Object.freeze({ dev: 1, ino: 2, size: 3, mtimeMs: 4 }),
});

export const PROBED_AT = 1_786_000_000_000;

/**
 * The probe facts a readiness state is derived from. Every field is an input to
 * the real `deriveCliReadiness`, so a combination that no longer derives its
 * state is rejected below instead of being fabricated into existence.
 */
export function cliReadinessFactsFor(
  state: CliReadinessState,
  tool: CliToolId = 'codex',
): CliReadinessFacts {
  const testedVersion = CLI_TOOL_CATALOG[tool].compatibility.testedVersion;
  const base = {
    tool,
    enabled: true,
    installation: 'installed',
    executable: { path: PROBE_EXECUTABLE.path, fingerprint: { ...PROBE_EXECUTABLE.fingerprint } },
    trust: 'trusted',
    installedVersion: testedVersion,
    testedVersion,
    compatibility: 'compatible',
    auth: 'authenticated',
    probedAt: PROBED_AT,
  } as const satisfies CliReadinessFacts;

  switch (state) {
    case 'ready':
      return base;
    case 'disabled':
      return { ...base, enabled: false };
    case 'unavailable':
      return {
        ...base,
        installation: 'unavailable',
        executable: null,
        trust: 'not-checked',
        installedVersion: null,
        compatibility: 'not-checked',
        auth: 'not-checked',
      };
    case 'untrusted':
      return {
        ...base,
        trust: 'untrusted',
        installedVersion: null,
        compatibility: 'not-checked',
        auth: 'not-checked',
      };
    case 'incompatible':
      return { ...base, compatibility: 'incompatible', auth: 'not-checked' };
    case 'unverified':
      return { ...base, compatibility: 'unverified', auth: 'not-checked' };
    case 'unauthenticated':
      return { ...base, auth: 'unauthenticated' };
  }
}

const AUTH_FACTS: Record<CliAuthState, AuthFact> = {
  authenticated: 'verified',
  unauthenticated: 'missing',
  keyring: 'keyring',
  unknown: 'unknown',
  timeout: 'timeout',
  'not-required': 'not-required',
  'not-checked': 'not-run',
};

export function makeCliToolDetection(facts: CliReadinessFacts): CliToolDetection {
  const { tool, installedVersion, testedVersion, probedAt, providerAuth } = facts;
  let executable: ExecutableFact = { kind: facts.trust === 'untrusted' ? 'untrusted' : 'missing' };
  if (facts.trust === 'trusted' && facts.executable !== null) {
    const { path, fingerprint } = facts.executable;
    const digest = formatDigestBoundExecutableFingerprint({
      fingerprint,
      contentDigest: '0'.repeat(64),
    });
    if (digest === null) throw new Error('Invalid test executable fingerprint');
    executable = {
      kind: 'trusted',
      identity: {
        canonicalPath: path,
        realPath: path,
        platformFileId: `${fingerprint.dev}:${fingerprint.ino}`,
        fingerprint: digest,
        resolvedAt: probedAt,
      },
    };
  }
  const compatibility: CompatibilityFact =
    (facts.compatibility === 'compatible' || facts.compatibility === 'incompatible') &&
    installedVersion !== null
      ? { kind: facts.compatibility, installedVersion, testedVersion }
      : facts.compatibility === 'timeout'
        ? { kind: 'timeout', installedVersion: null, testedVersion }
        : { kind: 'unknown', installedVersion, testedVersion };
  const contextKey = `test:${tool}`;
  return {
    tool,
    evidence: {
      runner: {
        id: tool,
        kind: 'cli',
        locality: 'unknown',
        enabled: facts.enabled ? 'enabled' : 'disabled',
      },
      context: { key: contextKey, observedAt: probedAt, source: 'fresh' },
      installation: facts.installation === 'installed' ? 'installed' : 'missing',
      executable,
      compatibility,
      auth: AUTH_FACTS[facts.auth],
      credential:
        facts.auth === 'authenticated'
          ? 'present'
          : facts.auth === 'unauthenticated'
            ? 'absent'
            : 'unknown',
      endpoint: { kind: 'not-run' },
      catalog: { kind: 'not-run' },
      modelRun: { kind: 'unknown', selectionId: 'unselected', observedAt: probedAt, contextKey },
      ...(providerAuth === undefined ? {} : { providerAuth }),
    },
  };
}

function cliDetectionDiagnostic(detection: CliToolDetection) {
  const state = cliDetectionState(detection);
  return state === 'ready'
    ? { state, remediation: null }
    : {
        state,
        remediation: cliReadinessRemediation(
          cliReadinessFactsFromDetection(detection),
          state,
          'picker',
        ),
      };
}

type DetectionPresentation = CliReadinessFacts & {
  diagnostic: ReturnType<typeof cliDetectionDiagnostic>;
  selectedModel?: string | undefined;
};

export function detectionPresentation(detection: CliToolDetection): DetectionPresentation;
export function detectionPresentation(
  detection: CliToolDetection | undefined,
): DetectionPresentation | undefined;
export function detectionPresentation(
  detection: CliToolDetection | undefined,
): DetectionPresentation | undefined {
  if (detection === undefined) return undefined;
  return {
    ...cliReadinessFactsFromDetection(detection),
    diagnostic: cliDetectionDiagnostic(detection),
    ...(detection.selectedModel === undefined ? {} : { selectedModel: detection.selectedModel }),
  };
}

export function cliDetectionFor(
  state: CliReadinessState,
  tool: CliToolId = 'codex',
  overrides: Partial<CliReadinessFacts> = {},
): CliToolDetection {
  const detection = makeCliToolDetection({ ...cliReadinessFactsFor(state, tool), ...overrides });
  const actual = cliDetectionState(detection);
  if (actual !== state) {
    throw new Error(`readiness facts for ${tool} derive "${actual}", not "${state}"`);
  }
  return detection;
}

export function cliDetectionsFor(
  state: CliReadinessState,
  tools: readonly CliToolId[],
): CliToolDetection[] {
  return tools.map((tool) => cliDetectionFor(state, tool));
}

export async function rememberCliCatalogs(
  projectDir: string,
  catalogs: readonly RememberedCliCatalog[],
): Promise<void> {
  mkdirSync(getSplitbriefPath(projectDir), { recursive: true });
  await saveRememberedCatalogs(projectDir, catalogs);
}

export async function rememberDetectedTools(
  projectDir: string,
  cliTools: CliToolDetection[],
  catalogs: readonly RememberedCliCatalog[] = [],
): Promise<void> {
  const { onTestFinished, vi } = await import('vitest');
  const original = discovery.detectAvailableCliTools;
  const originalReadiness = detectionService.readCliToolReadiness;
  const previousReadiness = vi.isMockFunction(originalReadiness)
    ? originalReadiness.getMockImplementation()
    : originalReadiness;
  const readiness = vi
    .spyOn(detectionService, 'readCliToolReadiness')
    .mockImplementation((input) =>
      input.projectDir === projectDir
        ? { tools: cliTools, ageMs: undefined }
        : previousReadiness?.(input),
    );
  const toolCheck = vi.spyOn(discovery, 'detectAvailableCliTools').mockImplementation((options) => {
    if (options?.projectDir !== projectDir) return original(options);
    const tools = options.tools;
    return Promise.resolve(
      tools === undefined ? cliTools : cliTools.filter(({ tool }) => tools.includes(tool)),
    );
  });
  onTestFinished(() => {
    toolCheck.mockRestore();
    readiness.mockRestore();
  });
  if (catalogs.length > 0) await rememberCliCatalogs(projectDir, catalogs);
}

export function seedStaleDiscovery(input: {
  providers: readonly ProviderDetection[];
  cliTools: readonly CliToolDetection[];
  fetchedAt: number;
  validatedAt: number;
  generation: number;
  requestId: number;
  contexts: DiscoverySourceContexts;
  cliCatalogs?: readonly RememberedCliCatalog[] | undefined;
}): boolean {
  if (input.cliCatalogs !== undefined) {
    const hydrated = modelCacheStore.hydrateCliCatalogs({
      catalogs: input.cliCatalogs,
      contexts: input.contexts,
    });
    if (input.providers.length === 0 && input.cliTools.length === 0) return hydrated;
  }
  const request = detectionStore.beginRefresh({ contexts: input.contexts });
  return detectionStore.publishLane({
    request,
    lane: {
      lane: 'readiness',
      outcome: {
        kind: 'stale',
        snapshot: {
          source: 'readiness',
          contextKey: input.contexts.readiness,
          generation: input.generation,
          requestId: input.requestId,
          fetchedAt: input.fetchedAt,
          validatedAt: input.validatedAt,
          stale: true,
          value: { providers: [...input.providers], cliTools: [...input.cliTools] },
        },
      },
    },
  });
}

export function failedDiscoveryResult(
  request: DiscoveryRefreshRequest,
  generation: number,
): DetectionServiceResult {
  const failed = (source: 'readiness' | 'cli-models') => ({
    kind: 'failed' as const,
    source,
    contextKey: source === 'readiness' ? request.contexts.readiness : request.contexts.cliModels,
    generation,
    requestId: request.id,
    checkedAt: generation,
    error: { kind: 'request-failed' as const, message: 'Tool discovery failed.' },
  });
  const outcomes: DetectionRefreshOutcomes = {
    readiness: failed('readiness'),
    modelsDev: {
      kind: 'failed',
      source: 'models-dev',
      contextKey: request.contexts.modelsDev,
      generation,
      requestId: request.id,
      checkedAt: generation,
      failure: { kind: 'request-failed', message: 'Model discovery failed.' },
    },
    cliModels: failed('cli-models'),
  };
  return {
    providers: [],
    cliTools: [],
    catalog: null,
    cliModels: [],
    generation,
    outcomes,
  };
}

export function configuredProviderLane(
  configured: ConfiguredProviderOutcome,
  generation: number,
): ConfiguredProviderPublication {
  const { connection } = configured;
  return {
    lane: 'configuredProvider',
    connections: [connection],
    outcome: {
      kind: 'fresh',
      origin: 'request',
      snapshot: {
        source: `configured-provider:${connection.role}`,
        contextKey: connection.contextKey,
        generation,
        requestId: generation,
        fetchedAt: generation * 100,
        validatedAt: generation * 100,
        stale: false,
        value: [configured],
      },
    },
  };
}
