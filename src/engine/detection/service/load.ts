import { createRunnerReadinessReads } from '../runner-evidence/readiness-read.js';
import type { ConfiguredProviderPublication, LaneChannel } from '../lane-channel.js';
import { refreshModelsDev, modelsDevCatalogValue } from '../models-dev-lane.js';
import {
  sourceContext,
  cloneProjection,
  sourceError,
  cloneCliModels,
  sourceValue,
  EMPTY_PROJECTION,
  EMPTY_CLI_MODELS,
  resultGeneration,
} from './results.js';
import { queueSave } from './save.js';
import type {
  DetectionServiceResult,
  DetectionDeps,
  DetectionRefreshOutcomes,
  DetectionServiceState,
} from './types.js';

export const READINESS_TTL_MS = 5 * 60 * 1_000;
// The catalog lane is keyed by tool and executable context, so a snapshot
// inside the window belongs to the same executable that produced it.
const CLI_MODELS_TTL_MS = 5 * 60 * 1_000;

export async function loadLanes(
  state: DetectionServiceState,
  input: Readonly<{
    deps: DetectionDeps;
    projectDir: string | undefined;
    mode: 'automatic' | 'manual';
    generation: number;
    channel: LaneChannel;
    signal: AbortSignal | undefined;
  }>,
): Promise<DetectionServiceResult> {
  state.clock = input.deps.now ?? Date.now;
  const coordinator = state.coordinator;
  const readinessReads = createRunnerReadinessReads();
  const readinessContext = sourceContext({
    deps: input.deps,
    projectDir: input.projectDir,
    source: 'readiness',
  });
  const modelsDevContext = sourceContext({
    deps: input.deps,
    projectDir: input.projectDir,
    source: 'modelsDev',
  });
  const cliModelsContext = sourceContext({
    deps: input.deps,
    projectDir: input.projectDir,
    source: 'cliModels',
  });
  const providerReads = input.deps.configuredProviders;
  if (!input.signal?.aborted) {
    coordinator.retainConfiguredProviders(new Set(providerReads?.map((read) => read.source)));
  }
  const configuredProviders = providerReads?.map(
    async ({ source, contextKey, connections, read }): Promise<ConfiguredProviderPublication> => {
      const outcome = await coordinator.refresh({
        source,
        contextKey,
        ttlMs: READINESS_TTL_MS,
        mode: input.mode,
        offline: input.deps.offline,
        signal: input.signal,
        load: read,
        error: () => ({
          kind: 'request-failed',
          message: 'Configured provider catalog refresh failed.',
        }),
      });
      const lane = { lane: 'configuredProvider', connections, outcome } as const;
      input.channel.announce(lane);
      return lane;
    },
  );
  const [readiness, modelsDev, cliModels, providers] = await Promise.all([
    coordinator
      .refresh({
        source: 'readiness',
        contextKey: readinessContext,
        ttlMs: READINESS_TTL_MS,
        mode: input.mode,
        offline: input.deps.offline,
        signal: input.signal,
        load: async (signal) =>
          cloneProjection(await input.deps.detectAll({ signal, readinessReads })),
        error: () => sourceError('readiness'),
      })
      .then((outcome) => {
        input.channel.announce({ lane: 'readiness', outcome });
        return outcome;
      }),
    refreshModelsDev({
      contextKey: modelsDevContext,
      deps: input.deps,
      mode: input.mode,
      coordinator,
      cacheOutcomes: state.modelsDevCacheOutcomes,
      signal: input.signal,
    }).then((outcome) => {
      input.channel.announce({ lane: 'modelsDev', outcome });
      return outcome;
    }),
    coordinator
      .refresh({
        source: 'cli-models',
        contextKey: cliModelsContext,
        ttlMs: CLI_MODELS_TTL_MS,
        mode: input.mode,
        offline: input.deps.offline,
        signal: input.signal,
        load: async (signal) =>
          cloneCliModels(
            await input.deps.discoverAllCliTools({ signal, mode: input.mode, readinessReads }),
          ),
        error: () => sourceError('cli-models'),
      })
      .then((outcome) => {
        input.channel.announce({ lane: 'cliModels', outcome });
        queueSave(state, { projectDir: input.projectDir, outcome });
        return outcome;
      }),
    configuredProviders === undefined ? undefined : Promise.all(configuredProviders),
  ]);
  const outcomes: DetectionRefreshOutcomes = {
    readiness,
    modelsDev,
    cliModels,
    ...(providers === undefined ? {} : { configuredProviders: providers }),
  };

  const detection = cloneProjection(sourceValue(readiness, EMPTY_PROJECTION));
  const cliModelsValue = cloneCliModels(sourceValue(cliModels, EMPTY_CLI_MODELS));
  return {
    providers: detection.providers,
    ...(providers === undefined
      ? {}
      : {
          configuredProviderOutcomes: providers.flatMap(({ outcome }) => sourceValue(outcome, [])),
        }),
    cliTools: detection.cliTools,
    catalog: modelsDevCatalogValue(modelsDev),
    cliModels: cliModelsValue,
    generation: resultGeneration(outcomes, input.generation),
    outcomes,
  };
}
