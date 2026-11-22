import * as confined from '../../../lib/fs/confined.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { MAX_CLI_CATALOG_READ_MODELS } from '../../../core/discovery/catalog-read-merge.js';
import { SPLITBRIEF_DIR } from '../../../core/paths.js';
import { CATALOG_CACHE_PATH, type RememberedCliCatalog } from './schema.js';
import { loadRememberedCatalogs, saveRememberedCatalogs } from './store.js';

const catalog: RememberedCliCatalog = {
  tool: 'opencode',
  models: [{ id: 'ollama/qwen3', supportsImages: false, nativeOrder: 0 }],
  namesProject: true,
  probedAt: 1_786_000_000_000,
};

describe('project CLI catalog storage', () => {
  let projectDir: string;

  beforeEach(async () => {
    projectDir = createTempDir('project-cli-catalogs');
    await mkdir(join(projectDir, SPLITBRIEF_DIR));
  });

  afterEach(() => cleanupTempDir(projectDir));

  it.each(['absent', 'valid old', 'malformed', 'unreadable'] as const)(
    'obsolete detection file is ignored for %s input',
    async (kind) => {
      const path = join(projectDir, SPLITBRIEF_DIR, 'detection-cache.json');
      const contents =
        kind === 'malformed'
          ? '{'
          : JSON.stringify({
              version: 7,
              contextKey: 'readiness',
              fetchedAt: 1,
              validatedAt: 1,
              generation: 1,
              requestId: 1,
              providers: [],
              cliTools: [],
              cliCatalogs: [catalog],
            });
      if (kind === 'unreadable') await mkdir(path);
      if (kind === 'valid old' || kind === 'malformed') await writeFile(path, contents);
      const read = vi.spyOn(confined, 'confinedReadFileAsync');
      try {
        expect(await loadRememberedCatalogs(projectDir)).toEqual([]);
        expect(read.mock.calls.map(([, file]) => file)).not.toContain(
          join(SPLITBRIEF_DIR, 'detection-cache.json'),
        );
      } finally {
        read.mockRestore();
      }

      await saveRememberedCatalogs(projectDir, [catalog]);

      expect(await loadRememberedCatalogs(projectDir)).toEqual([catalog]);
      if (kind === 'valid old' || kind === 'malformed') {
        expect(await readFile(path, 'utf8')).toBe(contents);
      } else {
        await expect(readFile(path)).rejects.toMatchObject({
          code: kind === 'unreadable' ? 'EISDIR' : 'ENOENT',
        });
      }
    },
  );

  it.each(['CLI-REFERENCE.md', 'TROUBLESHOOTING.md'])(
    '%s names the file written after a successful listing',
    async (guide) => {
      const docs = await readFile(new URL(`../../../../docs/${guide}`, import.meta.url), 'utf8');
      expect(docs.includes('.splitbrief/cli-catalogs.json')).toBe(true);
      expect(docs.includes('.splitbrief/detection-cache.json')).toBe(false);
    },
  );

  it('writes nothing before the project configuration directory exists', async () => {
    await rm(join(projectDir, SPLITBRIEF_DIR), { recursive: true });
    await saveRememberedCatalogs(projectDir, [catalog]);
    await expect(readFile(join(projectDir, CATALOG_CACHE_PATH))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await loadRememberedCatalogs(projectDir)).toEqual([]);
  });

  it('remembers first-miss marks and the complete allowed model set', async () => {
    const count = MAX_CLI_CATALOG_READ_MODELS;
    const models = Array.from({ length: count * 2 }, (_, index) => ({ id: `model-${index}` }));
    const firstMiss = { ...catalog, models, missingOnce: models.slice(count).map(({ id }) => id) };
    await saveRememberedCatalogs(projectDir, [firstMiss]);
    expect(await loadRememberedCatalogs(projectDir)).toEqual([firstMiss]);
  });

  it('keeps catalog metadata and rejects credentials and executable data', async () => {
    const metadata = {
      id: 'ollama/qwen3',
      displayName: 'Qwen 3',
      detail: 'Text only',
      contextLength: 32_000,
      releaseDate: '2026-02-01',
      nativeDefault: true,
      nativeHidden: false,
      nativeOrder: 0,
      nativeReasoningEfforts: ['low', 'high'],
      nativeDefaultReasoningEffort: 'low',
      supportsToolCalls: true,
      supportsImages: false,
      outputModalities: ['text'],
      capabilities: ['chat'],
    };
    const withExtra = {
      ...catalog,
      executable: { path: '/private/executable', fingerprint: 'receipt' },
      providerAuth: { kind: 'read', facts: [] },
      models: [
        { ...metadata, pricingProvenance: 'private' },
        { id: 'sk-credential' },
        { id: 'retained', detail: 'bearer private' },
      ],
      missingOnce: ['sk-credential', 'retained'],
    };
    await saveRememberedCatalogs(projectDir, [withExtra]);
    const raw = JSON.parse(await readFile(join(projectDir, CATALOG_CACHE_PATH), 'utf8'));
    expect(raw).toEqual({
      version: 1,
      catalogs: [
        {
          ...catalog,
          models: [metadata, { id: 'retained' }],
          missingOnce: ['retained'],
        },
      ],
    });
    expect(await loadRememberedCatalogs(projectDir)).toEqual(raw.catalogs);
  });

  it.runIf(process.platform !== 'win32')(
    'does not follow a project configuration symlink outside the project',
    async () => {
      const outside = createTempDir('cli-catalog-symlink-target');
      try {
        await rm(join(projectDir, SPLITBRIEF_DIR), { recursive: true });
        await symlink(outside, join(projectDir, SPLITBRIEF_DIR));
        const outsideFile = join(outside, 'cli-catalogs.json');
        const outsideCache = JSON.stringify({ version: 1, catalogs: [catalog] });
        await writeFile(outsideFile, outsideCache);

        expect(await loadRememberedCatalogs(projectDir)).toEqual([]);
        await saveRememberedCatalogs(projectDir, []);
        expect(await readFile(outsideFile, 'utf8')).toBe(outsideCache);
      } finally {
        cleanupTempDir(outside);
      }
    },
  );
});
