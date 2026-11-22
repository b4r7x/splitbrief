import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeConfig, defaultContext } from '#testing/helpers/factories/config.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { makeOpenAiSseResponse } from '#testing/helpers/faux/openai-sse.js';
import { localCatalogResponse, withLocalCatalog } from '#testing/helpers/faux/local-catalog.js';
import { watchSlowProbeLines } from '../../cli/slow-probe-line.js';
import { createApiPlanner } from '../planners/api.js';
import { createApiImplementer } from './api.js';

const remoteImplementerSeat = {
  provider: 'custom-endpoint',
  service: 'custom-endpoint',
  offering: 'payg',
  apiBase: 'https://custom-endpoint.example/v1',
  apiKey: 'custom-inline-key',
  model: 'custom/test',
} as const;

let projectDir: string;
let fetchMock: ReturnType<typeof vi.fn>;

const LOCAL_CATALOG = ['qwen2.5-coder:7b'];

function mockCompletion(completion: () => Response): void {
  fetchMock.mockImplementation(withLocalCatalog(LOCAL_CATALOG, completion));
}

/** The `file-bundle-v1` answer an api seat is prompted for. */
function bundle(path: string, action: 'create' | 'modify', content: string): string {
  return JSON.stringify({ version: 1, files: [{ path, action, content }] });
}

beforeEach(() => {
  projectDir = createTempDir('api-impl-test');
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanupTempDir(projectDir);
  vi.unstubAllGlobals();
});

describe('api implementer — OpenAI-compatible path', () => {
  it('shows one model hint followed by the API diagnostic', async () => {
    const diagnostic = 'The selected deployment does not exist.';
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: { message: diagnostic } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const config = makeConfig({ implementer: remoteImplementerSeat });
    const result = await createApiImplementer(config).implement({
      task: makeTask(),
      projectDir,
      config,
      context: defaultContext,
      onOutput: vi.fn(),
    });

    expect(result.error?.split('\n')).toEqual([
      'Model not available',
      expect.stringContaining('Check the model name'),
      expect.stringMatching(/^ {2}API error 400 from custom-endpoint: .*does not exist\./),
    ]);
  });

  it.each(['implement', 'retry'] as const)(
    'sends structured images in the outgoing %s request beside the correction text',
    async (method) => {
      const imagePath = join(projectDir, 'reference.png');
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
        'base64',
      );
      writeFileSync(imagePath, png);
      const bodies: unknown[] = [];
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.method === 'POST') bodies.push(JSON.parse(await request.text()));
        return makeOpenAiSseResponse([
          { content: bundle('src/image.ts', 'create', 'export const image = true;\n') },
        ]);
      });
      const config = makeConfig({ implementer: remoteImplementerSeat });
      const implementer = createApiImplementer(config);
      const call = {
        task: makeTask({ suggestedFiles: ['src/image.ts'], action: 'create' }),
        projectDir,
        config,
        context: defaultContext,
        onOutput: vi.fn(),
        images: [
          {
            id: 'reference',
            kind: 'image' as const,
            path: imagePath,
            mimeType: 'image/png',
            sizeBytes: png.length,
          },
        ],
        continuation: { steer: `Use this screenshot.\n[image:reference] = ${imagePath}` },
      };
      const result =
        method === 'implement'
          ? await implementer.implement(call)
          : await implementer.retry({
              ...call,
              kind: 'correction',
              attempt: 1,
              error: 'fix layout',
            });

      expect(result.success).toBe(true);
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatchObject({
        messages: [
          { role: 'system', content: expect.any(String) },
          {
            role: 'user',
            content: [
              { type: 'text', text: expect.stringContaining(`[image:reference] = ${imagePath}`) },
              {
                type: 'image_url',
                image_url: { url: `data:image/png;base64,${png.toString('base64')}` },
              },
            ],
          },
        ],
      });
      expect(readFileSync(join(projectDir, 'src/image.ts'), 'utf8')).toContain('image = true');
    },
  );

  it('reports the default local implementer unavailable when the endpoint refuses the connection, after contacting the model list', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));

    const implementer = createApiImplementer(makeConfig());

    expect(await implementer.isAvailable()).toBe(false);
    expect(String(fetchMock.mock.calls.at(-1)?.[0])).toContain('/api/tags');
  });

  it('reports the default local implementer available when the endpoint returns a non-empty model list', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ models: [{ name: 'qwen2.5-coder:7b' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const implementer = createApiImplementer(makeConfig());

    expect(await implementer.isAvailable()).toBe(true);
  });

  it('names a model list that has not answered at the availability gate after ten seconds and gives it one minute', async () => {
    let requested!: () => void;
    const listRequested = new Promise<void>((resolve) => {
      requested = resolve;
    });
    fetchMock.mockImplementation((_input: RequestInfo | URL, init?: RequestInit) => {
      requested();
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const lines: string[] = [];
    const stopLines = watchSlowProbeLines((line) => lines.push(line));
    try {
      const armedAt = Date.now();
      const pending = createApiImplementer(makeConfig()).isAvailable();
      await listRequested;

      await vi.advanceTimersByTimeAsync(10_000);
      expect(lines).toEqual(['Checking tools · Ollama model list 10s']);

      await vi.advanceTimersToNextTimerAsync();
      expect(Date.now() - armedAt).toBe(60_000);
      expect(await pending).toBe(false);
    } finally {
      stopLines();
      vi.useRealTimers();
    }
  });

  it('re-probes the endpoint on the next availability gate instead of latching the verdict', async () => {
    // The gate calls isAvailable() once per task iteration, so an implementer
    // unavailable for task N must be probed afresh for task N+1.
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const implementer = createApiImplementer(makeConfig());

    expect(await implementer.isAvailable()).toBe(false);

    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ models: [{ name: 'qwen2.5-coder:7b' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    expect(await implementer.isAvailable()).toBe(true);
  });

  it('states why the last availability check failed for an unreachable local endpoint', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const implementer = createApiImplementer(makeConfig());

    await implementer.isAvailable();
    expect(implementer.unavailabilityReason?.()).toBe('fetch failed');

    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ models: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await implementer.isAvailable();
    expect(implementer.unavailabilityReason?.()).toBe('the endpoint is unreachable');
  });

  it('reports unavailable when a referenced remote API key is missing', async () => {
    const original = process.env['CUSTOM_PROVIDER_KEY'];
    delete process.env['CUSTOM_PROVIDER_KEY'];
    try {
      const cfg = makeConfig({
        implementer: {
          provider: 'custom-endpoint',
          apiBase: 'https://example.com/v1',
          apiKey: 'env:CUSTOM_PROVIDER_KEY',
          model: 'custom/test',
        },
      });
      const implementer = createApiImplementer(cfg);

      expect(await implementer.isAvailable()).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      if (original === undefined) delete process.env['CUSTOM_PROVIDER_KEY'];
      else process.env['CUSTOM_PROVIDER_KEY'] = original;
    }
  });

  it('writes the bundled file to disk and returns success with usage', async () => {
    const code = bundle('src/hello.ts', 'create', 'export function hello() {\n  return "hi";\n}\n');
    mockCompletion(() => makeOpenAiSseResponse([{ content: code }, {}]));

    const implementer = createApiImplementer(makeConfig());
    const task = makeTask({ id: 'T001', suggestedFiles: ['src/hello.ts'], action: 'create' });

    const result = await implementer.implement({
      task,
      projectDir,
      config: makeConfig(),
      context: defaultContext,
      onOutput: vi.fn(),
    });

    expect(result.success).toBe(true);

    const written = readFileSync(join(projectDir, 'src/hello.ts'), 'utf-8');
    expect(written).toContain('export function hello()');
    expect(written).toContain('return "hi"');
  });

  it('aborts an in-flight API call without writing the task file', async () => {
    fetchMock.mockImplementation((input: unknown, init?: { signal?: AbortSignal }) => {
      if (String(input).includes('/api/')) {
        return Promise.resolve(localCatalogResponse(input, LOCAL_CATALOG));
      }
      return new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return;
        signal.addEventListener(
          'abort',
          () => {
            reject(signal.reason ?? new Error('Aborted'));
          },
          { once: true },
        );
      });
    });

    const controller = new AbortController();
    const implementer = createApiImplementer(makeConfig());
    const task = makeTask({ id: 'T010', suggestedFiles: ['src/signal.ts'], action: 'create' });
    const pending = implementer.implement({
      task,
      projectDir,
      config: makeConfig(),
      context: defaultContext,
      onOutput: vi.fn(),
      signal: controller.signal,
    });

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    controller.abort();
    const result = await pending;

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toBeTruthy();
    expect(existsSync(join(projectDir, 'src/signal.ts'))).toBe(false);
  });

  it('returns failure when the stream response is not a bundle', async () => {
    mockCompletion(() =>
      makeOpenAiSseResponse([{ content: 'I think you should try writing this yourself.' }]),
    );

    const implementer = createApiImplementer(makeConfig());
    const task = makeTask({ id: 'T002', suggestedFiles: ['src/nowrite.ts'], action: 'create' });

    const result = await implementer.implement({
      task,
      projectDir,
      config: makeConfig(),
      context: defaultContext,
      onOutput: vi.fn(),
    });

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toBe('response is not a bare JSON bundle object');
    expect(existsSync(join(projectDir, 'src/nowrite.ts'))).toBe(false);
  });

  it('returns failure with the error message when fetch rejects', async () => {
    fetchMock.mockRejectedValue(new Error('Connection timeout'));

    const implementer = createApiImplementer(makeConfig());
    const task = makeTask({ id: 'T003', suggestedFiles: ['src/failed.ts'], action: 'create' });

    const result = await implementer.implement({
      task,
      projectDir,
      config: makeConfig(),
      context: defaultContext,
      onOutput: vi.fn(),
    });

    expect(result.success).toBe(false);
    // The OpenAI SDK wraps network errors via its retry+timeout layer; the
    // observable surface is that the API call did not succeed and no file was
    // written.
    if (!result.success) expect(result.error).toBeTruthy();
    expect(existsSync(join(projectDir, 'src/failed.ts'))).toBe(false);
  }, 20_000);

  it.each(['planner', 'reviewer'] as const)('ordinary %s sends no temperature', async (seat) => {
    fetchMock.mockResolvedValue(makeOpenAiSseResponse([{ content: 'Finished.' }]));
    const config = makeConfig({ planner: { ...remoteImplementerSeat, kind: 'api' } });
    const call = createApiPlanner(config).typedCall({
      seat,
      projectDir,
      callbacks: { onOutput: () => {} },
    });

    await call.invoke({ prompt: 'Check the greeting.' });

    const init = fetchMock.mock.calls.at(-1)?.[1] as RequestInit | undefined;
    const body: unknown = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ model: remoteImplementerSeat.model, stream: true });
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it.each(['first BUILD', 'retried BUILD'])('ordinary %s sends no temperature', async (attempt) => {
    fetchMock.mockResolvedValue(
      makeOpenAiSseResponse([{ content: bundle('src/greet.ts', 'create', 'export const x = 1;') }]),
    );
    const config = makeConfig({ implementer: remoteImplementerSeat });
    const implementer = createApiImplementer(config);
    const call = {
      task: makeTask({ suggestedFiles: ['src/greet.ts'], action: 'create' }),
      projectDir,
      config,
      context: defaultContext,
      onOutput: vi.fn(),
    };
    const result =
      attempt === 'first BUILD'
        ? await implementer.implement(call)
        : await implementer.retry({ ...call, kind: 'correction', attempt: 2, error: 'Try again.' });

    expect(result.success).toBe(true);
    const init = fetchMock.mock.calls.at(-1)?.[1] as RequestInit | undefined;
    const body: unknown = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ model: remoteImplementerSeat.model, stream: true });
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  async function reasoningEffortSent(
    seat: Readonly<{ provider: string; apiBase: string; apiKey: string; model: string }>,
  ): Promise<string | undefined> {
    fetchMock.mockResolvedValue(
      makeOpenAiSseResponse([{ content: '```ts\nexport const x = 1;\n```' }]),
    );
    const cfg = makeConfig({ implementer: { ...seat, effort: 'high' } });
    await createApiImplementer(cfg).implement({
      task: makeTask({ id: 'T017', suggestedFiles: ['src/effort.ts'], action: 'create' }),
      projectDir,
      config: cfg,
      context: defaultContext,
      onOutput: vi.fn(),
    });
    const init = fetchMock.mock.calls.at(-1)?.[1] as { body?: string } | undefined;
    return (JSON.parse(String(init?.body)) as { reasoning_effort?: string }).reasoning_effort;
  }

  const apiSeat = (model: string) => ({ ...remoteImplementerSeat, model });

  it('never puts effort on the wire from an api seat, reasoning model or not', async () => {
    expect(await reasoningEffortSent(apiSeat('gpt-4o-mini'))).toBeUndefined();
    expect(await reasoningEffortSent(apiSeat('o3-mini'))).toBeUndefined();
  });

  it('retry() succeeds for both retry kinds without putting temperature on the wire', async () => {
    fetchMock.mockResolvedValue(
      makeOpenAiSseResponse([
        { content: bundle('src/retry.ts', 'create', 'export const x = 1;\n') },
        {},
      ]),
    );

    const cfg = makeConfig({
      implementer: remoteImplementerSeat,
    });
    const implementer = createApiImplementer(cfg);
    const task = makeTask({ id: 'T005', suggestedFiles: ['src/retry.ts'], action: 'create' });
    const baseRetry = {
      task,
      projectDir,
      config: cfg,
      context: defaultContext,
      onOutput: vi.fn(),
      error: 'previous failure',
      attempt: 2,
    };

    const correctionResult = await implementer.retry({ ...baseRetry, kind: 'correction' });
    expect(correctionResult.success).toBe(true);
    const correctionBody = JSON.parse(
      String((fetchMock.mock.calls.at(-1)?.[1] as { body?: string } | undefined)?.body),
    ) as { temperature?: number };
    expect(correctionBody.temperature).toBeUndefined();

    fetchMock.mockClear();
    // The correction retry created the file, so the consult retry rewrites what this
    // same task left on disk.
    fetchMock.mockResolvedValue(
      makeOpenAiSseResponse([
        { content: bundle('src/retry.ts', 'modify', 'export const x = 2;\n') },
        {},
      ]),
    );

    const consultResult = await implementer.retry({ ...baseRetry, kind: 'consult' });
    expect(consultResult.success).toBe(true);
    const consultBody = JSON.parse(
      String((fetchMock.mock.calls.at(-1)?.[1] as { body?: string } | undefined)?.body),
    ) as { temperature?: number };
    expect(consultBody.temperature).toBeUndefined();
  });

  it("sends the run's plan decisions on the first attempt and on a retry", async () => {
    fetchMock.mockImplementation(async () =>
      makeOpenAiSseResponse([
        { content: bundle('src/plan.ts', 'create', 'export const x = 1;\n') },
        {},
      ]),
    );
    const cfg = makeConfig({ implementer: remoteImplementerSeat });
    const implementer = createApiImplementer(cfg);
    const call = {
      task: makeTask({ id: 'T019', suggestedFiles: ['src/plan.ts'], action: 'create' }),
      projectDir,
      config: cfg,
      context: defaultContext,
      onOutput: vi.fn(),
      plan: {
        summary: 'Route every write through the registry.',
        decisions: [{ text: 'Keep the registry as the one source of truth', taskId: null }],
        criteria: [],
        checks: [],
        validation: null,
      },
    };

    await implementer.implement(call);
    await implementer.retry({ ...call, error: 'tsc failed', attempt: 1, kind: 'correction' });

    const bodies = fetchMock.mock.calls.map((args) =>
      String((args[1] as { body?: string } | undefined)?.body),
    );
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body).toContain('Keep the registry as the one source of truth');
    }
  });

  // The schema rejects this config at load (a custom provider has no catalog
  // default for `auto` to resolve to). The runtime guard is the backstop for
  // programmatically-built configs that never passed through the schema, so the
  // sentinel is assigned after parsing.
  it('returns failure when model is "auto" for an unknown provider', async () => {
    const cfg = makeConfig({
      implementer: {
        model: 'placeholder-model',
        provider: 'custom-unknown-provider',
        apiBase: 'http://localhost:9999',
        apiKey: 'x',
      },
    });
    cfg.implementer.model = 'auto';
    const implementer = createApiImplementer(cfg);
    const task = makeTask({ id: 'T006', suggestedFiles: ['src/auto.ts'], action: 'create' });

    const result = await implementer.implement({
      task,
      projectDir,
      config: cfg,
      context: defaultContext,
      onOutput: vi.fn(),
    });

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/API implementer requires an explicit model/);
  });

  it('omits max_tokens when the catalog reports no output ceiling', async () => {
    const code = '```ts\nexport const x = 1;\n```';
    mockCompletion(() => makeOpenAiSseResponse([{ content: code }]));

    const cfg = makeConfig({ implementer: { contextLength: 1_000_000 } });
    const implementer = createApiImplementer(cfg);
    const task = makeTask({ id: 'T007', suggestedFiles: ['src/clamp.ts'], action: 'create' });

    await implementer.implement({
      task,
      projectDir,
      config: cfg,
      context: defaultContext,
      onOutput: vi.fn(),
    });

    const init = fetchMock.mock.calls.at(-1)?.[1] as { body?: string } | undefined;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body).not.toHaveProperty('max_tokens');
  });

  it('budgets the prompt against the shared default when no contextLength is declared', async () => {
    const code = bundle('src/shared-default.ts', 'create', 'export const x = 1;\n');
    fetchMock.mockResolvedValue(makeOpenAiSseResponse([{ content: code }]));

    const cfg = makeConfig({
      implementer: { ...remoteImplementerSeat, contextLength: undefined },
    });
    const implementer = createApiImplementer(cfg);
    const task = makeTask({
      id: 'T018',
      suggestedFiles: ['src/shared-default.ts'],
      action: 'create',
    });

    const result = await implementer.implement({
      task,
      projectDir,
      config: cfg,
      context: defaultContext,
      onOutput: vi.fn(),
    });

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalled();
  });

  it('sends the configured inline apiKey as the Authorization bearer token', async () => {
    const code = bundle('src/or.ts', 'create', 'export const x = 1;\n');
    fetchMock.mockResolvedValue(makeOpenAiSseResponse([{ content: code }]));

    const cfg = makeConfig({
      implementer: {
        provider: 'custom-endpoint',
        model: 'custom/test',
        apiBase: 'https://example.com/v1',
        apiKey: 'custom-inline-key',
      },
    });
    const implementer = createApiImplementer(cfg);
    const task = makeTask({ id: 'T008', suggestedFiles: ['src/or.ts'], action: 'create' });

    const result = await implementer.implement({
      task,
      projectDir,
      config: cfg,
      context: defaultContext,
      onOutput: vi.fn(),
    });

    const request = new Request(fetchMock.mock.calls.at(0)?.[0], fetchMock.mock.calls.at(0)?.[1]);
    expect(request.headers.get('Authorization')).toBe('Bearer custom-inline-key');
    expect(result.success).toBe(true);
  });
});
