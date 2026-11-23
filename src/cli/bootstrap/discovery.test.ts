import * as confined from '../../lib/fs/confined.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { observeBackgroundDiscovery } from '#testing/helpers/discovery-observer.js';
import * as os from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { enableDebugLog, loggedDiagnostics } from '#testing/helpers/debug-log.js';
import { resetLoggerForTests } from '../../lib/logger.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { saveRememberedCatalogs } from '../../engine/detection/cache/store.js';
import { resolveSeatDisplayName } from '../../engine/providers/model/display-names.js';
import {
  MODELS_DEV_CATALOG_PARSER_VERSION,
  MODELS_DEV_CATALOG_URL,
  cacheIdentity,
} from '../../engine/providers/models-dev/store.js';
import { modelCacheStore } from '../../stores/discovery/model-cache/state.js';
import { configStore } from '../../stores/project/config.js';
import { detectionStore } from '../../stores/discovery/detection.js';
import { installDiagnosticSink } from '../../lib/warn.js';
import { loadDiscovery, loadRememberedCatalog, teardownDiscovery } from './discovery.js';

vi.mock('node:os', async (original) => ({
  ...(await original<typeof os>()),
  homedir: vi.fn(),
}));

let projectDir: string;

beforeEach(() => {
  projectDir = createTempDir('remembered-catalog');
  resetAllStores();
  vi.mocked(os.homedir).mockReturnValue(projectDir);
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network probe'));
});

afterEach(() => {
  vi.restoreAllMocks();
  resetLoggerForTests();
  resetAllStores();
  cleanupTempDir(projectDir);
});

it.each(['absent', 'valid old', 'malformed', 'unreadable'] as const)(
  'obsolete detection file is ignored for %s input',
  async (kind) => {
    const runner = { kind: 'cli', tool: 'codex', model: 'gpt-6-luna' } as const;
    writeConfig(projectDir, makeConfig({ implementer: runner }));
    const path = join(projectDir, '.splitbrief', 'detection-cache.json');
    if (kind === 'valid old') {
      writeFileSync(
        path,
        JSON.stringify({
          version: 7,
          contextKey: 'old-context',
          fetchedAt: 1,
          validatedAt: 1,
          generation: 8,
          requestId: 9,
          providers: [],
          cliTools: [],
          cliCatalogs: [
            {
              tool: 'codex',
              models: [{ id: 'gpt-6-luna', displayName: 'Old label' }],
              probedAt: 1,
            },
          ],
        }),
      );
    }
    if (kind === 'malformed') writeFileSync(path, '{');
    if (kind === 'unreadable') mkdirSync(path);
    const oldContents =
      kind === 'valid old' || kind === 'malformed' ? readFileSync(path, 'utf8') : undefined;

    const read = vi.spyOn(confined, 'confinedReadFileAsync');
    await loadRememberedCatalog(projectDir);
    expect(read.mock.calls.map(([, file]) => file)).not.toContain(
      '.splitbrief/detection-cache.json',
    );

    expect(modelCacheStore.getProviderModels('codex')).toBeNull();
    expect(resolveSeatDisplayName(runner, 'implementer', modelCacheStore)).not.toBe('Old label');
    expect(existsSync(path)).toBe(kind !== 'absent');
    if (oldContents !== undefined) expect(readFileSync(path, 'utf8')).toBe(oldContents);
  },
);

it('loads remembered model labels without running discovery', async () => {
  const runner = { kind: 'cli', tool: 'codex', model: 'gpt-6-luna' } as const;
  writeConfig(projectDir, makeConfig({ implementer: runner }));
  await saveRememberedCatalogs(projectDir, [
    { tool: 'codex', models: [{ id: 'gpt-6-luna', displayName: 'GPT-6-Luna' }], probedAt: 1 },
  ]);

  await loadRememberedCatalog(projectDir);

  expect(resolveSeatDisplayName(runner, 'implementer', modelCacheStore)).toBe('GPT-6-Luna');
  expect(modelCacheStore.get().refresh.readiness.outcome).toBe('uninitialized');
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it('loads the remembered models.dev catalog when there is no tool snapshot', async () => {
  const path = cacheIdentity({}).cachePath;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      sourceUrl: MODELS_DEV_CATALOG_URL,
      parserVersion: MODELS_DEV_CATALOG_PARSER_VERSION,
      fetchedAt: 1,
      validatedAt: 1,
      catalog: {
        openai: {
          id: 'openai',
          models: { 'gpt-6-luna': { id: 'gpt-6-luna', name: 'GPT-6-Luna' } },
        },
      },
    }),
  );

  await loadRememberedCatalog(projectDir);

  expect(modelCacheStore.getModelsDevCatalog()?.openai?.models['gpt-6-luna']?.name).toBe(
    'GPT-6-Luna',
  );
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it('reports a configuration failure when catalog loading cannot continue', async () => {
  mkdirSync(join(projectDir, '.splitbrief'), { recursive: true });
  writeFileSync(join(projectDir, '.splitbrief', 'config.yaml'), 'version: invalid');
  enableDebugLog(projectDir);
  await expect(loadRememberedCatalog(projectDir)).resolves.toBeUndefined();
  const logged = loggedDiagnostics(projectDir).join('\n');
  expect(logged).toContain('Could not load model names');
  expect(logged).toContain('Unsupported config version');
  expect(modelCacheStore.getProviderModels('codex')).toBeNull();
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it('shows a failed tool check on the feedback line', async () => {
  const settleDiscovery = observeBackgroundDiscovery();
  writeConfig(projectDir, makeConfig());
  configStore.load(projectDir);
  const beginRefresh = vi.spyOn(detectionStore, 'beginRefresh').mockImplementation(() => {
    throw new Error('probe defect');
  });
  const shown: [string, string][] = [];
  const release = installDiagnosticSink((message, presentation) =>
    shown.push([message, presentation]),
  );
  try {
    await loadDiscovery(projectDir);
    await settleDiscovery();
  } finally {
    release();
    teardownDiscovery();
  }

  expect(beginRefresh).toHaveBeenCalledOnce();
  expect(shown).toEqual([['Could not check your tools: probe defect', 'feedback']]);
});

it('shows a failed tool check after a crew change on the feedback line', async () => {
  const settleDiscovery = observeBackgroundDiscovery();
  writeConfig(projectDir, makeConfig());
  configStore.load(projectDir);
  const beginRefresh = vi.spyOn(detectionStore, 'beginRefresh').mockImplementation(() => {
    throw new Error('probe defect');
  });
  const shown: [string, string][] = [];
  const release = installDiagnosticSink((message, presentation) =>
    shown.push([message, presentation]),
  );
  try {
    await loadDiscovery(projectDir);
    await settleDiscovery();
    const shownAtLoad = shown.length;
    writeConfig(
      projectDir,
      makeConfig({ implementer: { kind: 'cli', tool: 'opencode', model: 'openai/gpt-5' } }),
    );
    configStore.load(projectDir);
    await settleDiscovery();

    expect(beginRefresh).toHaveBeenCalledTimes(2);
    expect(shown.slice(shownAtLoad)).toEqual([
      ['Could not check your tools: probe defect', 'feedback'],
    ]);
  } finally {
    release();
    teardownDiscovery();
  }
});
