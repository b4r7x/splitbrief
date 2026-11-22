import type { ModelsDevCatalogSnapshot } from '../../engine/providers/models-dev/cache.js';
import type { modelCacheStore } from './model-cache/state.js';
export type ModelsDevCatalogHydrator = Pick<typeof modelCacheStore, 'hydrateModelsDevCatalog'>;

/** The models.dev catalog is global and context-free; it carries no source contexts. */
export function hydrateModelsDevCatalogIntoStores(
  input: Readonly<{
    cache: ModelsDevCatalogHydrator;
    snapshot: ModelsDevCatalogSnapshot;
  }>,
): boolean {
  return input.cache.hydrateModelsDevCatalog({
    catalog: input.snapshot.catalog,
    fetchedAt: input.snapshot.fetchedAt,
    validatedAt: input.snapshot.validatedAt,
  });
}
