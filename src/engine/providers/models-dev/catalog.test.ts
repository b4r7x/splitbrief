import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchModelsDevCatalogWithCache, getModelsForProvider } from './catalog.js';
import { getModelsDevEntries } from '../model/resolution.js';
import type { ModelsDevCatalog } from '../../../core/schemas/models-dev.js';
import { setupFetchMock } from '#testing/helpers/fetch-mock.js';
import { makeModelCacheAccessor } from '#testing/helpers/factories/model-cache.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';

const FIXTURE: ModelsDevCatalog = {
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic',
    models: {
      'claude-sonnet-4-6': {
        id: 'claude-sonnet-4-6',
        name: 'Claude Sonnet 4.6',

        limit: { context: 200000, output: 8192 },
        temperature: true,
        reasoning: true,
        modalities: { input: ['text', 'image'], output: ['text'] },
      },
      'claude-haiku-3': {
        id: 'claude-haiku-3',
        name: 'Claude Haiku 3',

        limit: { context: 200000, output: 4096 },
      },
    },
  },
  lmstudio: {
    id: 'lmstudio',
    name: 'LM Studio',
    models: {
      'qwen2.5-7b': {
        id: 'qwen2.5-7b',
        name: 'Qwen 2.5 7B',

        limit: { context: 32768 },
      },
    },
  },
  ollama: {
    id: 'ollama',
    name: 'Ollama',
    models: {
      'llama3.2': {
        id: 'llama3.2',
        name: 'Llama 3.2',

        limit: { context: 131072 },
      },
    },
  },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    models: {
      'gpt-4o': {
        id: 'gpt-4o',
        name: 'GPT-4o',

        limit: { context: 128000 },
      },
      'gpt-5.4': {
        id: 'gpt-5.4',
        name: 'GPT-5.4',

        limit: { context: 400000 },
      },
    },
  },
};

describe('getModelsForProvider', () => {
  it('maps Models.dev models to DetectedModel[] with paid and sparse pricing fields', () => {
    const models = getModelsForProvider(FIXTURE, 'anthropic');
    expect(models).toHaveLength(2);
    const sonnet = models.find((m) => m.id === 'claude-sonnet-4-6');
    const haiku = models.find((m) => m.id === 'claude-haiku-3');
    expect(sonnet).toMatchObject({
      id: 'claude-sonnet-4-6',

      contextLength: 200000,
      maxOutputTokens: 8192,
      supportsTemperature: true,
      supportsReasoning: true,
      supportsImages: true,
    });
    expect(haiku).toMatchObject({
      id: 'claude-haiku-3',
    });
  });

  it('normalizes legacy context_over_200k when no equivalent explicit tier exists', () => {});

  it.each([{ providerId: 'lm-studio', modelId: 'qwen2.5-7b' }] as const)(
    'maps models.dev catalog aliases to $providerId',
    ({ providerId, modelId }) => {
      const models = getModelsForProvider(FIXTURE, providerId);
      expect(models).toHaveLength(1);
      expect(models.at(0)?.id).toBe(modelId);
    },
  );

  it('leaves maxOutputTokens undefined when limit.output is absent', () => {
    const models = getModelsForProvider(FIXTURE, 'ollama');
    expect(models.at(0)?.maxOutputTokens).toBeUndefined();
  });

  it.each([
    { label: 'unknown provider', catalog: FIXTURE, providerId: 'openrouter' },
    { label: 'empty catalog', catalog: {}, providerId: 'openai' },
  ] as const)('returns empty array for $label', ({ catalog, providerId }) => {
    expect(getModelsForProvider(catalog, providerId)).toEqual([]);
  });

  it('preserves models.dev metadata alongside pricing without conflating release and update dates', () => {
    const catalog: ModelsDevCatalog = {
      openai: {
        id: 'openai',
        models: {
          'openai/gpt-5.4-20260101': {
            id: 'openai/gpt-5.4-20260101',
            name: 'GPT 5.4 Pinned',
            status: 'deprecated',

            limit: { input: 128_000, context: 256_000, output: 32_768 },
            modalities: { input: ['text', 'image'], output: ['text', 'audio'] },
            tool_call: true,
            structured_output: false,
            release_date: '2025-12-01',
            last_updated: '2026-02-14',
          },
        },
      },
    };
    const [model] = getModelsForProvider(catalog, 'openai');

    expect(model).toMatchObject({
      id: 'openai/gpt-5.4-20260101',
      providerId: 'openai',
      modelId: 'openai/gpt-5.4-20260101',
      displayName: 'GPT 5.4 Pinned',
      lifecycle: 'deprecated',

      maximumInputTokens: 128_000,
      maximumContextTokens: 256_000,
      maximumOutputTokens: 32_768,
      inputModalities: ['text', 'image'],
      outputModalities: ['text', 'audio'],
      supportsToolCalls: true,
      supportsStructuredOutput: false,
      releaseDate: '2025-12-01',
      updatedDate: '2026-02-14',
    });
    expect(model?.contextLength).toBe(256_000);
    expect(model?.maxOutputTokens).toBe(32_768);
  });

  it('maps models.dev reasoning_options into the model ladder', () => {
    const catalog: ModelsDevCatalog = {
      anthropic: {
        id: 'anthropic',
        models: {
          'claude-opus-5': {
            id: 'claude-opus-5',
            reasoning_options: [
              { type: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] },
            ],
          },
          'claude-sonnet-5': {
            id: 'claude-sonnet-5',
            reasoning_options: [
              { type: 'toggle' },
              { type: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] },
            ],
          },
          'claude-haiku-4-5': {
            id: 'claude-haiku-4-5',
            reasoning_options: [{ type: 'budget_tokens', min: 1024 }],
          },
          'toggle-only': { id: 'toggle-only', reasoning_options: [{ type: 'toggle' }] },
          'empty-options': { id: 'empty-options', reasoning_options: [] },
          'effort-without-values': {
            id: 'effort-without-values',
            reasoning_options: [{ type: 'effort' }],
          },
          'no-reasoning-options': { id: 'no-reasoning-options' },
        },
      },
    };

    const byId = new Map(
      getModelsForProvider(catalog, 'anthropic').map((model) => [model.id, model]),
    );

    expect(byId.get('claude-opus-5')?.nativeReasoningEfforts).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(byId.get('claude-sonnet-5')?.nativeReasoningEfforts).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(byId.get('claude-haiku-4-5')?.nativeReasoningEfforts).toEqual([]);
    expect(byId.get('toggle-only')?.nativeReasoningEfforts).toEqual([]);
    expect(byId.get('empty-options')?.nativeReasoningEfforts).toEqual([]);
    expect(byId.get('effort-without-values')?.nativeReasoningEfforts).toEqual([]);
    expect(byId.get('no-reasoning-options')).not.toHaveProperty('nativeReasoningEfforts');
  });

  it('preserves metadata through the live resolver without rewriting a provider-qualified ID', () => {
    const catalog: ModelsDevCatalog = {
      ollama: {
        id: 'ollama',
        models: {
          'openai/gpt-5.4-20260101': {
            id: 'openai/gpt-5.4-20260101',
            name: 'GPT 5.4 Pinned',
            status: 'active',
            limit: { input: 64_000, context: 128_000, output: 16_000 },
            modalities: { input: ['text'], output: ['text'] },
            tool_call: true,
            structured_output: true,
            release_date: '2025-11-18',
            last_updated: '2026-02-14',
          },
        },
      },
    };

    const [model] = getModelsDevEntries({
      providerId: 'ollama',
      cache: makeModelCacheAccessor({ catalog }),
    });

    expect(model).toMatchObject({
      id: 'openai/gpt-5.4-20260101',
      providerId: 'ollama',
      modelId: 'openai/gpt-5.4-20260101',
      displayName: 'GPT 5.4 Pinned',
      lifecycle: 'active',
      maximumInputTokens: 64_000,
      maximumContextTokens: 128_000,
      maximumOutputTokens: 16_000,
      inputModalities: ['text'],
      outputModalities: ['text'],
      supportsToolCalls: true,
      supportsStructuredOutput: true,
      releaseDate: '2025-11-18',
      updatedDate: '2026-02-14',
    });
  });

  it('merges sparse records for one exact source identity without discarding metadata', () => {
    const catalog: ModelsDevCatalog = {
      openai: {
        id: 'openai',
        models: {
          base: {
            id: 'openai/acme/model:latest',
            limit: { input: 128_000, context: 256_000 },
            modalities: { input: ['text', 'image'] },
            release_date: '2025-10-01',
          },
          details: {
            id: 'openai/acme/model:latest',
            name: 'Acme Latest',
            status: 'active',
            limit: { output: 32_768 },
            modalities: { output: ['text'] },
            tool_call: true,
            structured_output: true,
            last_updated: '2026-02-14',
          },
        },
      },
    };

    const models = getModelsForProvider(catalog, 'openai');
    const [model] = models;

    expect(models).toHaveLength(1);
    expect(model).toMatchObject({
      id: 'openai/acme/model:latest',
      providerId: 'openai',
      modelId: 'openai/acme/model:latest',
      displayName: 'Acme Latest',
      lifecycle: 'active',
      maximumInputTokens: 128_000,
      maximumContextTokens: 256_000,
      maximumOutputTokens: 32_768,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      supportsToolCalls: true,
      supportsStructuredOutput: true,
      releaseDate: '2025-10-01',
      updatedDate: '2026-02-14',
    });
  });

  it('keeps the reasoning ladder when sparse records for one identity merge', () => {
    const catalog: ModelsDevCatalog = {
      openai: {
        id: 'openai',
        models: {
          'ladder-base': {
            id: 'ladder',
            reasoning_options: [{ type: 'effort', values: ['low'] }],
          },
          'ladder-details': {
            id: 'ladder',
            reasoning_options: [{ type: 'effort', values: ['medium', 'high'] }],
          },
          'silent-base': {
            id: 'silent',
            reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
          },
          'silent-details': { id: 'silent', name: 'Silent Details' },
        },
      },
    };

    const byId = new Map(getModelsForProvider(catalog, 'openai').map((model) => [model.id, model]));

    expect(byId.get('ladder')?.nativeReasoningEfforts).toEqual(['medium', 'high']);
    expect(byId.get('silent')).toMatchObject({
      displayName: 'Silent Details',
      nativeReasoningEfforts: ['low', 'high'],
    });
  });
});

describe('the cached Models.dev catalog', () => {
  setupFetchMock();
  let cacheDir: string;

  beforeEach(() => {
    cacheDir = createTempDir('models-dev-cached-catalog');
  });

  afterEach(() => cleanupTempDir(cacheDir));

  it('fetches and reuses a parsed catalog', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(FIXTURE));
    const options = { cacheDir, now: () => 1_700_000_000_000 };
    expect(await fetchModelsDevCatalogWithCache(options)).toMatchObject({
      kind: 'fresh',
      snapshot: { catalog: FIXTURE },
    });
    expect(await fetchModelsDevCatalogWithCache(options)).toMatchObject({
      kind: 'cached',
      snapshot: { catalog: FIXTURE },
    });
  });

  it('reports a failed catalog request without a cache', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response('error', { status: 500 }));
    expect(await fetchModelsDevCatalogWithCache({ cacheDir })).toMatchObject({
      kind: 'failed',
      failure: { kind: 'http-error', message: expect.stringContaining('HTTP 500') },
    });
  });
});
