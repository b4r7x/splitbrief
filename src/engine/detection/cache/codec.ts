import type { z } from 'zod';
import type { DetectedModel } from '../../../core/discovery/detection/model.js';
import {
  CATALOG_CACHE_VERSION,
  CatalogCacheSchema,
  type CatalogCache,
  type CachedModel,
  CachedModelSchema,
  hasSensitiveCacheValue,
  type RememberedCliCatalog,
  type CachedCliCatalogSchema,
} from './schema.js';

/** Projects models to the cached subset, dropping any row that fails sanitization. */
function cachedModels(models: readonly DetectedModel[]): CachedModel[] {
  const sanitized: CachedModel[] = [];
  for (const model of models) {
    const result = CachedModelSchema.safeParse({
      id: model.id,
      ...(model.displayName === undefined || hasSensitiveCacheValue(model.displayName)
        ? {}
        : { displayName: model.displayName }),
      ...(model.detail === undefined || hasSensitiveCacheValue(model.detail)
        ? {}
        : { detail: model.detail }),
      ...(model.contextLength === undefined ? {} : { contextLength: model.contextLength }),
      // A non-ISO release date drops the field, not the whole row.
      ...(model.releaseDate === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(model.releaseDate)
        ? {}
        : { releaseDate: model.releaseDate }),
      ...(model.nativeOrder === undefined ? {} : { nativeOrder: model.nativeOrder }),
      ...(model.nativeDefault === undefined ? {} : { nativeDefault: model.nativeDefault }),
      ...(model.nativeHidden === undefined ? {} : { nativeHidden: model.nativeHidden }),
      ...(model.nativeReasoningEfforts === undefined
        ? {}
        : { nativeReasoningEfforts: [...model.nativeReasoningEfforts] }),
      ...(model.nativeDefaultReasoningEffort === undefined
        ? {}
        : { nativeDefaultReasoningEffort: model.nativeDefaultReasoningEffort }),
      ...(model.supportsToolCalls === undefined
        ? {}
        : { supportsToolCalls: model.supportsToolCalls }),
      ...(model.supportsImages === undefined ? {} : { supportsImages: model.supportsImages }),
      ...(model.outputModalities === undefined
        ? {}
        : { outputModalities: [...model.outputModalities] }),
      ...(model.capabilities === undefined ? {} : { capabilities: [...model.capabilities] }),
    });
    if (result.success) sanitized.push(result.data);
  }
  return sanitized;
}

function cachedCliCatalog(catalog: RememberedCliCatalog): z.input<typeof CachedCliCatalogSchema> {
  const models = cachedModels(catalog.models);
  const modelIds = new Set(models.map((model) => model.id));
  return {
    tool: catalog.tool,
    models,
    ...(catalog.missingOnce === undefined
      ? {}
      : { missingOnce: catalog.missingOnce.filter((id) => modelIds.has(id)) }),
    ...(catalog.namesProject === true ? { namesProject: true } : {}),
    probedAt: catalog.probedAt,
  };
}

export function buildCatalogCache(catalogs: readonly RememberedCliCatalog[]): CatalogCache | null {
  const result = CatalogCacheSchema.safeParse({
    version: CATALOG_CACHE_VERSION,
    catalogs: catalogs.map(cachedCliCatalog),
  });
  return result.success ? result.data : null;
}
