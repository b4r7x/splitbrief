import { createStore, storeBase } from '../../create.js';
import type {
  CliToolDetection,
  ProviderDetection,
} from '../../../core/discovery/detection/tool.js';
import type { DetectedModel } from '../../../core/discovery/detection/model.js';
import {
  cloneCliToolDetection,
  cloneProviderDetection,
} from '../../../core/discovery/clone-detection.js';
import { cloneDetectedModel } from '../../../core/discovery/clone-model.js';
import type { ApiProviderId } from '../../../core/providers/api-catalog.js';
import type { ProviderId, RunnerKind } from '../../../core/schemas/enums.js';
import type { ModelsDevCatalog } from '../../../core/schemas/models-dev.js';
import {
  readClaudeCodeModelOptions,
  type ClaudeCodeModelOption,
} from '../../../core/providers/claude-code-options.js';
import { CLI_TOOL_IDS } from '../../../core/runners/cli-tool/catalog.js';
import type { CliToolId } from '../../../core/runners/cli-tool/types.js';
import type { ActiveRunnerRole } from '../../../core/runners/seat-roles.js';
import type { DetectionLanePublication } from '../../../engine/detection/lane-channel.js';
import type {
  DetectionService,
  DetectionServiceResult,
} from '../../../engine/detection/service/types.js';
import type { ConfiguredProviderRuntime } from '../../../engine/detection/provider-outcomes.js';
import type { ScopedCliCatalogRuntime } from '../../../engine/detection/cli-catalog-outcomes.js';
import { includes } from '../../../utils/type-guards.js';
import { deepFreeze } from '../../../utils/deep-freeze.js';
import { freezeModels, frozenSlice } from './freeze.js';
import { demotedForContextChange, laneApplied } from './apply-lanes.js';
import {
  cliCatalogValues,
  cloneScopedCliCatalogRuntime,
  findCliCatalogRuntime,
  freezeCliCatalogs,
  REMEMBERED_CLI_CATALOG_CONTEXT,
} from './reconcile-cli-catalogs.js';
import {
  cloneConfiguredProviderRuntime,
  configuredProviderConnectionKey,
  configuredProviderRoleKey,
  configuredProviderValues,
  freezeConfiguredProviders,
} from './reconcile-providers.js';
import { legacyOutcomes } from './refresh-lanes.js';
import {
  configuredProviderContextsMatch,
  initialRefresh,
  laneContext,
  sourceContextsMatch,
} from './lane-context.js';
import type {
  CliCatalogHydration,
  DetectionStoreState,
  DiscoveryRefreshRequest,
  DiscoveryRefreshState,
  DiscoverySourceContexts,
  DiscoverySourceRefresh,
  ModelCacheState,
} from './types.js';

function initialState(): ModelCacheState {
  const refresh = initialRefresh();
  return {
    detection: {
      providers: [],
      cliTools: [],
      providerOutcomes: [],
      cliCatalogOutcomes: [],
      refresh,
    },
    providers: {},
    configuredProviders: {},
    cliCatalogs: {},
    cliCatalogsLoaded: false,
    configuredProvidersLoaded: false,
    modelsDevCatalog: null,
    modelsDevFetchedAt: null,
    refresh,
  };
}

const store = createStore<ModelCacheState>(initialState);
let activeContexts: DiscoverySourceContexts | null = null;
let activeService: DetectionService | undefined;
let latestPublication: DiscoveryRefreshRequest | undefined;
const pendingPublications = new Map<
  DiscoveryRefreshRequest,
  { sources: Set<string>; cancel: (() => void) | undefined; cancelled: boolean }
>();
/** Visual fixtures pin these rows so captures do not depend on the operator's Claude account. */
let claudeCodeModelOptionsOverride: readonly ClaudeCodeModelOption[] | null = null;
let nextPublicationId = 0;

function laneMatchesContexts(
  lane: DetectionLanePublication,
  contexts: DiscoverySourceContexts,
): boolean {
  if (lane.lane !== 'configuredProvider') return laneContext(lane) === contexts[lane.lane];
  return lane.connections.every((connection) =>
    contexts.configuredProviders?.some(
      (expected) =>
        expected.role === connection.role &&
        expected.provider === connection.provider &&
        expected.contextKey === connection.contextKey,
    ),
  );
}

function publicationSources(lane: DetectionLanePublication): string[] {
  return lane.lane === 'configuredProvider'
    ? lane.connections.map(configuredProviderConnectionKey)
    : [lane.lane];
}

function clearPublications(): void {
  pendingPublications.clear();
  latestPublication = undefined;
  activeService = undefined;
}

/** The one writer that rebuilds the frozen `detection` projection. */
function commit(next: ModelCacheState): void {
  const previous = store.get().detection;
  store.set({
    ...next,
    detection: deepFreeze({
      providers: frozenSlice(next.detection.providers, previous.providers, cloneProviderDetection),
      cliTools: frozenSlice(next.detection.cliTools, previous.cliTools, cloneCliToolDetection),
      providerOutcomes: frozenSlice(
        next.detection.providerOutcomes,
        previous.providerOutcomes,
        cloneConfiguredProviderRuntime,
      ),
      cliCatalogOutcomes: frozenSlice(
        next.detection.cliCatalogOutcomes,
        previous.cliCatalogOutcomes,
        cloneScopedCliCatalogRuntime,
      ),
      refresh: next.refresh,
    }),
  });
}

function resetAll(): void {
  activeContexts = null;
  clearPublications();
  nextPublicationId = 0;
  claudeCodeModelOptionsOverride = null;
  store.reset();
}

export const modelCacheStore = {
  ...storeBase(store),
  reset: resetAll,

  getDetection(): DetectionStoreState {
    return store.get().detection;
  },

  resetDetection(): void {
    activeContexts = null;
    clearPublications();
    const current = store.get();
    const refresh = initialRefresh();
    commit({
      ...current,
      detection: {
        providers: [],
        cliTools: [],
        providerOutcomes: [],
        cliCatalogOutcomes: [],
        refresh,
      },
      configuredProviders: {},
      cliCatalogs: {},
      cliCatalogsLoaded: false,
      configuredProvidersLoaded: false,
      refresh,
    });
  },

  setDetection(input: {
    providers: readonly ProviderDetection[];
    cliTools: readonly CliToolDetection[];
    providerOutcomes?: readonly ConfiguredProviderRuntime[] | undefined;
  }): void {
    const current = store.get();
    const providerOutcomes = input.providerOutcomes ?? [];
    commit({
      ...current,
      configuredProviders: freezeConfiguredProviders(providerOutcomes),
      detection: {
        ...current.detection,
        providers: input.providers,
        cliTools: input.cliTools,
        providerOutcomes,
      },
    });
  },

  cancelRefresh(): void {
    const pending = [...pendingPublications.values()].findLast(
      (entry) => !entry.cancelled && entry.cancel !== undefined,
    );
    if (pending === undefined) return;
    pending.cancelled = true;
    pending.cancel?.();
  },

  beginRefresh(input: {
    contexts: DiscoverySourceContexts;
    cancel?: (() => void) | undefined;
    service?: DetectionService | undefined;
  }): DiscoveryRefreshRequest {
    const { contexts } = input;
    const contextChanged =
      activeContexts !== null && !sourceContextsMatch(activeContexts, contexts);
    const connectionsChanged =
      activeContexts !== null && !configuredProviderContextsMatch(activeContexts, contexts);
    if (
      contextChanged ||
      connectionsChanged ||
      input.service === undefined ||
      input.service !== activeService
    ) {
      clearPublications();
    }
    activeContexts = contexts;
    activeService = input.service;
    const request = { id: ++nextPublicationId, contexts };
    latestPublication = request;
    const pendingProviders = contexts.configuredProviders ?? [];
    pendingPublications.set(request, {
      cancel: input.cancel,
      cancelled: false,
      sources: new Set([
        'readiness',
        'modelsDev',
        'cliModels',
        ...pendingProviders.map(configuredProviderConnectionKey),
      ]),
    });
    const current = store.get();
    const base = contextChanged
      ? demotedForContextChange(current, Date.now(), contexts.configuredProviders)
      : current;
    const refresh: DiscoveryRefreshState = {
      ...base.refresh,
      readiness: { ...base.refresh.readiness, refreshing: true },
      modelsDev: { ...base.refresh.modelsDev, refreshing: true },
      cliModels: { ...base.refresh.cliModels, refreshing: true },
      pendingProviders,
    };
    commit({ ...base, refresh });
    return request;
  },

  hydrateCliCatalogs(input: CliCatalogHydration): boolean {
    const current = store.get();
    if (current.cliCatalogsLoaded || input.catalogs.length === 0) return false;
    if (activeContexts === null) activeContexts = input.contexts;
    else if (!sourceContextsMatch(activeContexts, input.contexts)) return false;

    const remembered: ScopedCliCatalogRuntime[] = input.catalogs.map((entry) => ({
      connection: { tool: entry.tool, contextKey: REMEMBERED_CLI_CATALOG_CONTEXT },
      state: 'stale',
      models: entry.models.map(cloneDetectedModel),
      ...(entry.missingOnce === undefined ? {} : { missingOnce: [...entry.missingOnce] }),
      fetchedAt: entry.probedAt,
      validatedAt: entry.probedAt,
    }));
    commit({
      ...current,
      detection: { ...current.detection, cliCatalogOutcomes: remembered },
      cliCatalogs: freezeCliCatalogs(remembered),
    });
    return true;
  },

  /**
   * Progressive publication: one settled lane, scoped to its own source context
   * and its own last generation. Lanes touch disjoint state, so an early
   * models.dev catalog reaches the picker without waiting on the CLI probes.
   */
  publishLane(input: {
    lane: DetectionLanePublication;
    request: DiscoveryRefreshRequest;
  }): boolean {
    const { lane, request } = input;
    const current = store.get();
    const pending = pendingPublications.get(request);
    if (request !== latestPublication && pending === undefined) return false;
    if (!laneMatchesContexts(lane, request.contexts)) return false;

    const sources = publicationSources(lane);
    const providerPending = current.refresh.pendingProviders;
    const unsettled =
      lane.lane === 'configuredProvider'
        ? providerPending.some((connection) =>
            sources.includes(configuredProviderConnectionKey(connection)),
          )
        : current.refresh[lane.lane].refreshing;
    if (pending !== undefined) {
      for (const source of sources) pending.sources.delete(source);
      if (pending.sources.size === 0) pendingPublications.delete(request);
    }

    const otherReaders = [...pendingPublications].filter(([, reader]) =>
      sources.some((source) => reader.sources.has(source)),
    );
    if (lane.outcome.kind === 'not-run' && lane.outcome.reason === 'cancelled') {
      // The coordinator cancels the subscriber immediately. The source itself can
      // still complete for another reader of the same discovery context.
      if (!unsettled || otherReaders.length > 0) return true;
    }
    if (
      request !== latestPublication &&
      (!unsettled ||
        otherReaders.some(([other, reader]) => other.id > request.id && !reader.cancelled))
    ) {
      return false;
    }
    const next = laneApplied(current, lane);
    if (next === null) return false;
    const refresh =
      lane.lane === 'configuredProvider'
        ? {
            ...next.refresh,
            pendingProviders: providerPending.filter(
              (connection) => !sources.includes(configuredProviderConnectionKey(connection)),
            ),
          }
        : next.refresh;
    commit({ ...next, refresh });
    return true;
  },

  /**
   * Atomic publication of a whole result: accepted or rejected as a unit, so a
   * result whose lanes disagree about their source contexts — or whose lanes a
   * newer publication already outran — publishes nothing and says so. Applies
   * the same lane transitions as `publishLane` in one transition.
   */
  publish(input: { result: DetectionServiceResult; request: DiscoveryRefreshRequest }): boolean {
    const current = store.get();
    if (input.request !== latestPublication) return false;
    const generation = input.result.generation ?? current.refresh.generation + 1;
    if (generation < current.refresh.generation) return false;
    const outcomes =
      input.result.outcomes ?? legacyOutcomes(input.result, input.request.contexts, generation);

    const lanes: readonly DetectionLanePublication[] = [
      { lane: 'readiness', outcome: outcomes.readiness },
      { lane: 'modelsDev', outcome: outcomes.modelsDev },
      { lane: 'cliModels', outcome: outcomes.cliModels },
      ...(outcomes.configuredProviders ?? []),
    ];
    if (lanes.some((lane) => !laneMatchesContexts(lane, input.request.contexts))) return false;
    const next = lanes.reduce<ModelCacheState | null>(
      (state, lane) => (state === null ? null : laneApplied(state, lane)),
      current,
    );
    if (next === null) return false;
    // Lanes derive the top-level generation from themselves, so an all-not-run
    // result would leave it behind the generation the caller published under.
    pendingPublications.delete(input.request);
    const refresh = {
      ...next.refresh,
      generation: Math.max(next.refresh.generation, generation),
      pendingProviders: [],
    };
    commit({ ...next, refresh });
    return true;
  },

  setProviderModels(provider: ProviderId, models: DetectedModel[]): void {
    const current = store.get();
    const cache = { models: freezeModels(models), fetchedAt: Date.now(), isStale: false };
    store.set({
      ...current,
      providers: {
        ...current.providers,
        [provider]: cache,
      },
    });
  },

  getProviderModels(provider: ProviderId, kind?: RunnerKind): readonly DetectedModel[] | null {
    const current = store.get();
    // The CLI catalog lane answers CLI runners only: an API runner named
    // `opencode` is a custom endpoint and must not read the local CLI rows.
    if (kind !== 'api' && includes(CLI_TOOL_IDS, provider)) {
      // A remembered row is not an authoritative answer until a live lane has
      // run, and a tool with two executables stays ambiguous.
      if (!current.cliCatalogsLoaded) return null;
      return findCliCatalogRuntime(cliCatalogValues(current.cliCatalogs), provider)?.models ?? null;
    }
    const roleScoped = configuredProviderValues(current.configuredProviders).filter(
      (entry) => entry.connection.provider === provider,
    );
    if (roleScoped.length > 0)
      return roleScoped.length === 1 ? (roleScoped[0]?.models ?? null) : null;
    const cache = current.providers[provider];
    return cache?.models ?? null;
  },

  isProviderModelCacheStale(provider: ProviderId, kind?: RunnerKind): boolean {
    const current = store.get();
    if (kind !== 'api' && includes(CLI_TOOL_IDS, provider)) {
      // Mirrors getProviderModels: nothing is authoritative before a live lane.
      if (!current.cliCatalogsLoaded) return false;
      return (
        findCliCatalogRuntime(cliCatalogValues(current.cliCatalogs), provider)?.state === 'stale'
      );
    }
    const roleScoped = configuredProviderValues(current.configuredProviders).filter(
      (entry) => entry.connection.provider === provider,
    );
    if (roleScoped.length > 0) {
      return roleScoped.length === 1 && roleScoped[0]?.state === 'stale';
    }
    return current.providers[provider]?.isStale ?? false;
  },

  getScopedProviderRuntime(input: {
    role: ActiveRunnerRole;
    provider: ApiProviderId;
  }): ConfiguredProviderRuntime | null | undefined {
    const current = store.get();
    // Keyed by the seat that actually asked. The reviewer shares the planner's
    // admission tier but never its connection, so it answers from its own row
    // or from nothing — when no `reviewer:` block is configured, discovery
    // publishes an explicit planner-derived reviewer outcome to fill it.
    const match =
      current.configuredProviders[
        configuredProviderRoleKey({ role: input.role, provider: input.provider })
      ];
    const expected = activeContexts?.configuredProviders?.find(
      (connection) => connection.role === input.role && connection.provider === input.provider,
    );
    if (expected !== undefined && match?.connection.contextKey !== expected.contextKey) return null;
    if (Object.keys(current.configuredProviders).length === 0) return undefined;
    // Mirrors the CLI axis: a demoted row still answers, but until a live
    // readiness lane runs under this context absence stays unknown rather than
    // authoritative, so a role the new context has not probed keeps its
    // bundled default.
    if (!current.configuredProvidersLoaded) return match ?? undefined;
    return match ?? null;
  },

  getCliCatalogRuntime(input: { tool: CliToolId }): ScopedCliCatalogRuntime | null | undefined {
    const current = store.get();
    const match = findCliCatalogRuntime(cliCatalogValues(current.cliCatalogs), input.tool);
    // Before a live catalog lane completes, a remembered row still answers but
    // absence stays "unknown", never authoritative.
    if (!current.cliCatalogsLoaded) return match ?? undefined;
    return match;
  },

  /**
   * Seeds the catalog from its own disk cache so the model column is populated
   * on the first paint. It never replaces a catalog a live lane delivered, never
   * rewrites a lane that has already spoken, and dates itself by the snapshot.
   */
  hydrateModelsDevCatalog(input: {
    catalog: ModelsDevCatalog;
    fetchedAt: number;
    validatedAt: number;
  }): boolean {
    const current = store.get();
    if (current.modelsDevCatalog !== null) return false;
    const previous = current.refresh.modelsDev;
    const modelsDev: DiscoverySourceRefresh =
      previous.outcome === 'uninitialized'
        ? {
            ...previous,
            outcome: 'stale',
            fetchedAt: input.fetchedAt,
            validatedAt: input.validatedAt,
          }
        : previous;
    const refresh: DiscoveryRefreshState = { ...current.refresh, modelsDev };
    commit({
      ...current,
      modelsDevCatalog: deepFreeze(input.catalog),
      modelsDevFetchedAt: input.fetchedAt,
      refresh,
    });
    return true;
  },

  getModelsDevCatalog(): ModelsDevCatalog | null {
    return store.get().modelsDevCatalog;
  },

  __testSetClaudeCodeModelOptions(options: readonly ClaudeCodeModelOption[]): void {
    claudeCodeModelOptionsOverride = options;
  },

  getClaudeCodeModelOptions(): readonly ClaudeCodeModelOption[] {
    return claudeCodeModelOptionsOverride ?? readClaudeCodeModelOptions();
  },
};
