import { setImmediate } from 'node:timers/promises';
import { vi } from 'vitest';
import * as publication from '../../src/engine/detection/store-publication.js';
import * as cache from '../../src/engine/providers/models-dev/cache.js';

export function observeBackgroundDiscovery(): () => Promise<void> {
  const load = vi.spyOn(publication, 'loadDetectionForCurrentConfig');
  const refresh = vi.spyOn(publication, 'refreshDetectionForCurrentConfig');
  const seed = vi.spyOn(cache, 'loadModelsDevCatalogCache');
  let settled = 0;

  return async () => {
    for (;;) {
      const results = [...load.mock.results, ...refresh.mock.results, ...seed.mock.results];
      if (results.length === settled) return;
      await Promise.allSettled(results.map((result) => result.value));
      settled = results.length;
      // Let publication continuations start any refresh triggered by a crew change.
      await setImmediate();
    }
  };
}
