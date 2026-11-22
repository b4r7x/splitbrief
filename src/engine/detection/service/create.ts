import { createDetectionCoordinator } from '../coordinator/create.js';
import { withinTtl } from '../coordinator/snapshots.js';
import type { Config } from '../../../core/schemas/config.js';
import { createProductionDetectionDeps } from '../deps.js';
import { createLaneChannel } from '../lane-channel.js';
import { loadLanes, READINESS_TTL_MS } from './load.js';
import { sourceContext, uninitializedResult } from './results.js';
import type {
  DetectionServiceResult,
  DetectionDeps,
  DetectionRefreshInput,
  DetectionService,
  DetectionServiceState,
} from './types.js';

function loadKey(input: Readonly<{ deps: DetectionDeps; projectDir: string | undefined }>): string {
  return [
    input.projectDir ?? 'process',
    sourceContext({ deps: input.deps, projectDir: input.projectDir, source: 'readiness' }),
    sourceContext({ deps: input.deps, projectDir: input.projectDir, source: 'modelsDev' }),
    sourceContext({ deps: input.deps, projectDir: input.projectDir, source: 'cliModels' }),
    input.deps.offline === true ? 'offline' : 'online',
  ]
    .map((part) => encodeURIComponent(part))
    .join('|');
}

function loadDetection(
  state: DetectionServiceState,
  input: DetectionRefreshInput,
): Promise<DetectionServiceResult> {
  const { deps, projectDir, onLane, signal } = input;
  const key = loadKey({ deps, projectDir });
  const pending = signal === undefined ? state.pendingLoads.get(key) : undefined;
  if (pending !== undefined) {
    if (onLane !== undefined) pending.channel.listen(onLane);
    return pending.promise;
  }

  const channel = createLaneChannel();
  if (onLane !== undefined) channel.listen(onLane);
  const generation = state.nextGeneration + 1;
  state.nextGeneration = generation;
  const promise = loadLanes(state, {
    deps,
    projectDir,
    mode: 'automatic',
    signal,
    generation,
    channel,
  }).finally(() => {
    if (state.pendingLoads.get(key)?.promise === promise) state.pendingLoads.delete(key);
  });
  if (signal === undefined) state.pendingLoads.set(key, { promise, channel });
  return promise;
}

function refreshDetection(
  state: DetectionServiceState,
  input?: DetectionRefreshInput,
): Promise<DetectionServiceResult> {
  if (input === undefined) return Promise.resolve(uninitializedResult(state.nextGeneration));

  const channel = createLaneChannel();
  if (input.onLane !== undefined) channel.listen(input.onLane);
  const generation = state.nextGeneration + 1;
  state.nextGeneration = generation;
  return loadLanes(state, {
    deps: input.deps,
    projectDir: input.projectDir,
    mode: 'manual',
    signal: input.signal,
    generation,
    channel,
  });
}

function shutdown(state: DetectionServiceState): Promise<void> {
  state.acceptingSaves = false;
  state.coordinator.shutdown();
  return state.pendingSave;
}

export function createDetectionService() {
  const state: DetectionServiceState = {
    clock: Date.now,
    coordinator: createDetectionCoordinator({ now: () => state.clock() }),
    pendingSave: Promise.resolve(),
    acceptingSaves: true,
    nextGeneration: 0,
    pendingLoads: new Map(),
    persistedRequestIds: new Set(),
    modelsDevCacheOutcomes: new Map(),
  };
  return {
    readCliToolReadiness(input: Readonly<{ projectDir: string; config: Config }>) {
      const { readiness: contextKey } = createProductionDetectionDeps(input).sourceContexts;
      const snapshot = state.coordinator.snapshot({ source: 'readiness', contextKey });
      if (snapshot === undefined) return undefined;
      const now = state.clock();
      const old = snapshot.stale || !withinTtl({ snapshot, now, ttlMs: READINESS_TTL_MS });
      return {
        tools: snapshot.value.cliTools,
        ageMs: old ? Math.max(0, now - snapshot.fetchedAt) : undefined,
      };
    },
    loadDetection: (input: DetectionRefreshInput) => loadDetection(state, input),
    refreshDetection: (input?: DetectionRefreshInput) => refreshDetection(state, input),
    getPendingSave: () => state.pendingSave,
    shutdown: () => shutdown(state),
  };
}

const defaultService = createDetectionService();

export const readCliToolReadiness = defaultService.readCliToolReadiness;

export function getDefaultDetectionService(): DetectionService {
  return defaultService;
}
