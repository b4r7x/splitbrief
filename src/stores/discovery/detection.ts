import type { DetectionLanePublication } from '../../engine/detection/lane-channel.js';
import type { DetectionServiceResult } from '../../engine/detection/service/types.js';
import { modelCacheStore } from './model-cache/state.js';
import type { DiscoveryRefreshRequest } from './model-cache/types.js';
import type { CliToolDetection, ProviderDetection } from '../../core/discovery/detection/tool.js';
import type { ConfiguredProviderRuntime } from '../../engine/detection/provider-outcomes.js';

export const detectionStore = {
  get: modelCacheStore.getDetection,
  subscribe: modelCacheStore.subscribe,
  use: <S>(selector: (state: ReturnType<typeof modelCacheStore.getDetection>) => S): S =>
    modelCacheStore.use((state) => selector(state.detection)),
  reset: modelCacheStore.resetDetection,
  cancelRefresh: modelCacheStore.cancelRefresh,

  setDetection(input: {
    providers: readonly ProviderDetection[];
    cliTools: readonly CliToolDetection[];
    providerOutcomes?: readonly ConfiguredProviderRuntime[] | undefined;
  }): void {
    modelCacheStore.setDetection(input);
  },

  beginRefresh(input: Parameters<typeof modelCacheStore.beginRefresh>[0]): DiscoveryRefreshRequest {
    return modelCacheStore.beginRefresh(input);
  },

  publishLane(input: {
    lane: DetectionLanePublication;
    request: DiscoveryRefreshRequest;
  }): boolean {
    return modelCacheStore.publishLane(input);
  },

  publish(input: { result: DetectionServiceResult; request: DiscoveryRefreshRequest }): boolean {
    return modelCacheStore.publish(input);
  },
};
