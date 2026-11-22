import { existsSync } from 'node:fs';
import { getSplitbriefPath } from '../../../core/paths.js';
import {
  confinedReadFileAsync,
  confinedWriteFileInExistingDirAsync,
} from '../../../lib/fs/confined.js';
import { buildCatalogCache } from './codec.js';
import { CATALOG_CACHE_PATH, CatalogCacheSchema, type RememberedCliCatalog } from './schema.js';

export async function loadRememberedCatalogs(
  projectDir: string,
): Promise<readonly RememberedCliCatalog[]> {
  try {
    const raw = await confinedReadFileAsync(projectDir, CATALOG_CACHE_PATH);
    if (raw === null) return [];
    const parsed = CatalogCacheSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.catalogs : [];
  } catch {
    return [];
  }
}

/** Writes only into an existing project configuration directory. */
export async function saveRememberedCatalogs(
  projectDir: string,
  catalogs: readonly RememberedCliCatalog[],
): Promise<void> {
  if (!existsSync(getSplitbriefPath(projectDir))) return;
  const cache = buildCatalogCache(catalogs);
  if (cache === null) return;
  try {
    await confinedWriteFileInExistingDirAsync(
      projectDir,
      CATALOG_CACHE_PATH,
      JSON.stringify(cache),
    );
  } catch {
    // A failed save leaves the live rows and any previous record available.
  }
}
