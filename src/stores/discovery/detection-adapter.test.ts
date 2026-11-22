import { beforeEach, describe, expect, it } from 'vitest';
import { hydrateModelsDevCatalogIntoStores } from './detection-adapter.js';
import type { ModelsDevCatalogSnapshot } from '../../engine/providers/models-dev/cache.js';
import { detectionStore } from './detection.js';
import { modelCacheStore } from './model-cache/state.js';
const contexts = {
  readiness: 'readiness|adapter-hydration',
  modelsDev: 'modelsDev|adapter-hydration',
  cliModels: 'cliModels|adapter-hydration',
};

const catalogSnapshot: ModelsDevCatalogSnapshot = {
  sourceUrl: 'https://models.dev/api.json',
  parserVersion: 'models-dev-api-json-v1',
  catalog: { anthropic: { id: 'anthropic', models: { 'claude-opus-5': { id: 'claude-opus-5' } } } },
  catalogState: 'populated',
  fetchedAt: 1_700_000_000_000,
  validatedAt: 1_700_000_000_500,
};

describe('hydrateModelsDevCatalogIntoStores', () => {
  beforeEach(() => {
    modelCacheStore.reset();
  });

  it('seeds the catalog and marks the lane remembered with the snapshot fetchedAt', () => {
    expect(
      hydrateModelsDevCatalogIntoStores({ cache: modelCacheStore, snapshot: catalogSnapshot }),
    ).toBe(true);

    expect(modelCacheStore.getModelsDevCatalog()).toEqual(catalogSnapshot.catalog);
    expect(modelCacheStore.get()).toMatchObject({
      modelsDevFetchedAt: catalogSnapshot.fetchedAt,
      refresh: {
        modelsDev: {
          outcome: 'stale',
          fetchedAt: catalogSnapshot.fetchedAt,
          validatedAt: catalogSnapshot.validatedAt,
          error: null,
        },
      },
    });
  });

  it('seeds independently of the detection contexts a refresh is running under', () => {
    detectionStore.beginRefresh({ contexts });

    expect(
      hydrateModelsDevCatalogIntoStores({ cache: modelCacheStore, snapshot: catalogSnapshot }),
    ).toBe(true);
    expect(modelCacheStore.getModelsDevCatalog()).toEqual(catalogSnapshot.catalog);
  });
});
