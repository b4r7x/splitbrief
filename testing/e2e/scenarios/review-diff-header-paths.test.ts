import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { sessionsRoot } from '../../../src/core/paths.js';
import { deriveRunStatus } from '../../../src/core/sessions/run/status.js';
import { cacheIdentity, persistSnapshot } from '../../../src/engine/providers/models-dev/store.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { passingVerdict } from '#testing/helpers/typed-planner.js';
import {
  cli,
  createStopContinueFixture,
  readState,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

const MODEL = 'fixture-diff-headers';
const SUB_CONFIG = 'project b/config.json';
const QUOTED_UNICODE = 'dir/café "quoted".txt';
const DOLLAR_FILE = 'file$$.txt';
const CHECK_FILE = 'src/check.test.mjs';

function sendCompletion(response: ServerResponse, text: string): void {
  response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const frame = { id: 'fixture-review', object: 'chat.completion.chunk', created: 1, model: MODEL };
  response.write(
    `data: ${JSON.stringify({ ...frame, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`,
  );
  response.write(
    `data: ${JSON.stringify({ ...frame, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } })}\n\n`,
  );
  response.end('data: [DONE]\n\n');
}

async function startReviewApiServer(verdict: unknown): Promise<{
  apiBase: string;
  receivedPrompts: string[];
  getFailure: () => unknown;
  close: () => Promise<void>;
}> {
  const receivedPrompts: string[] = [];
  let serverFailure: unknown;
  const server = createServer((request, response) => {
    const serve = async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString('utf8');
      if (request.method === 'GET' && request.url === '/api/v1/models') {
        response.setHeader('Content-Type', 'application/json');
        response.end(
          JSON.stringify({
            models: [
              {
                key: MODEL,
                type: 'llm',
                max_context_length: 200_000,
                loaded_instances: [{ id: MODEL, context_length: 200_000 }],
              },
            ],
          }),
        );
        return;
      }
      if (request.method === 'GET' && request.url === '/v1/models') {
        response.setHeader('Content-Type', 'application/json');
        response.end(
          JSON.stringify({
            object: 'list',
            data: [{ id: MODEL, object: 'model', owned_by: 'fixture' }],
          }),
        );
        return;
      }
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
        throw new Error(`Unexpected API request: ${request.method} ${request.url}`);
      }
      receivedPrompts.push(text);
      sendCompletion(response, JSON.stringify(verdict));
    };
    void serve().catch((cause: unknown) => {
      serverFailure = cause;
      response.statusCode = 500;
      response.end(String(cause));
    });
  });
  await new Promise<void>((resolveListening, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListening);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('API server has no TCP address');
  }
  return {
    apiBase: `http://127.0.0.1:${address.port}/v1`,
    receivedPrompts,
    getFailure: () => serverFailure,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolveClosed) => server.close(() => resolveClosed()));
    },
  };
}

describe('e2e: review reads special-path diff headers end to end', () => {
  let fixture: StopContinueFixture | undefined;
  let restorePath: (() => void) | undefined;
  let home: ReturnType<typeof useTrustHome> | undefined;

  afterEach(() => {
    vi.unstubAllEnvs();
    restorePath?.();
    home?.restore();
    if (fixture !== undefined) cleanupTempDir(fixture.tmpDir);
    fixture = undefined;
    restorePath = undefined;
    home = undefined;
  });

  it('delivers project b/config.json and quoted Unicode diffs to an API reviewer with core.quotePath=false', async () => {
    home = useTrustHome('e2e-diff-headers-home');
    const plan = makePlanProposal({
      summary: 'Add a project b config and a quoted Unicode note.',
      decisions: [],
      criteria: [{ id: 'C1', text: 'Both files exist.', checkIds: ['T001-K1'] }],
      tasks: [
        makeTaskSpec({
          id: 'T001',
          title: 'Create both files',
          intent: 'Write project b/config.json and dir/café "quoted".txt.',
          criteria: ['C1'],
          suggestedFiles: [SUB_CONFIG, QUOTED_UNICODE, CHECK_FILE],
          checks: [{ id: 'T001-K1', kind: 'test', value: CHECK_FILE }],
        }),
      ],
    });
    const verdict = passingVerdict({ kind: 'final', taskIds: ['T001'], criterionIds: ['C1'] });
    const api = await startReviewApiServer(verdict);

    try {
      fixture = createStopContinueFixture(() => '');
      const target = fixture;
      restorePath = activateSafeCliShimPath(target.tmpDir);

      const plannerPath = join(target.tmpDir, 'planner.mjs');
      const implementerPath = join(target.tmpDir, 'implementer.mjs');
      writeFileSync(
        plannerPath,
        `for await (const chunk of process.stdin) void chunk;
process.stdout.write(${JSON.stringify(JSON.stringify({ result: plan }))});
`,
      );
      writeFileSync(
        implementerPath,
        `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('project b', { recursive: true });
mkdirSync('dir', { recursive: true });
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(SUB_CONFIG)}, '{"name":"sub-b"}\\n');
writeFileSync(${JSON.stringify(QUOTED_UNICODE)}, 'bonjour quoted\\n');
writeFileSync(${JSON.stringify(CHECK_FILE)}, 'export const ok = true;\\n');
console.log('Implemented T001');
`,
      );

      const identity = cacheIdentity({ cacheDir: join(home.home, '.splitbrief', 'cache') });
      await persistSnapshot(identity, {
        sourceUrl: identity.sourceUrl,
        parserVersion: identity.parserVersion,
        catalogState: 'populated',
        fetchedAt: Date.now(),
        validatedAt: Date.now(),
        catalog: {
          lmstudio: {
            id: 'lmstudio',
            models: {
              [MODEL]: {
                id: MODEL,
                limit: { context: 200_000 },
                modalities: { input: ['text'], output: ['text'] },
              },
            },
          },
        },
      });

      const baseFiles: Record<string, string> = {};
      for (const path of ['.gitignore', 'tools/planner.mjs', 'tools/implementer.mjs']) {
        baseFiles[path] = readFileSync(join(target.projectDir, path), 'utf8');
      }
      createTestGitRepo(target.projectDir, {
        ...baseFiles,
        'config.json': '{"name":"root","v":1}\n',
      });
      execFileSync('git', ['config', 'core.quotePath', 'false'], {
        cwd: target.projectDir,
        stdio: 'pipe',
      });
      // Leave config.json dirty before start so a misparsed suffix collides with notRunFiles.
      writeFileSync(join(target.projectDir, 'config.json'), '{"name":"root","v":2}\n');

      const config = loadConfig(target.projectDir).config;
      if (config.planner.kind !== 'shell' || config.implementer.kind !== 'agent') {
        throw new Error('Expected local shell and agent fixture runners');
      }
      writeConfig(target.projectDir, {
        ...config,
        planner: { ...config.planner, args: [plannerPath] },
        implementer: { ...config.implementer, args: [implementerPath] },
        reviewer: {
          kind: 'api',
          provider: 'lm-studio',
          service: 'lm-studio',
          offering: 'local',
          apiBase: api.apiBase,
          model: MODEL,
          contextLength: 200_000,
        },
        workflow: { ...config.workflow, approve: 'none' },
      });

      const offline = join(target.tmpDir, 'offline.mjs');
      writeFileSync(
        offline,
        `const nativeFetch = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.hostname === '127.0.0.1') return nativeFetch(input, options);
  throw new Error('Network disabled in diff-header E2E');
};
`,
      );
      vi.stubEnv('NODE_OPTIONS', `--import=${offline}`);

      const run = await cli(target, ['start', 'special paths'], { timeoutMs: 100_000 });
      expect(api.getFailure()).toBeUndefined();
      expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(0);
      expect(api.receivedPrompts).toHaveLength(1);
      expect(api.receivedPrompts[0]).toContain('sub-b');
      expect(api.receivedPrompts[0]).toContain('bonjour quoted');
      expect(api.receivedPrompts[0]).not.toContain('\\"v\\":2');

      const sessions = readdirSync(sessionsRoot(target.projectDir));
      expect(sessions).toHaveLength(1);
      const sessionId = sessions[0];
      if (sessionId === undefined) throw new Error('Missing session');
      expect(
        deriveRunStatus({
          reviewNone: false,
          state: readState(target, sessionId),
          liveness: 'not-alive',
        }),
      ).toEqual({ kind: 'ready-to-apply', override: false });
    } finally {
      await api.close();
    }
  });

  it('delivers a pre-run edited file$$.txt diff to an API reviewer without losing the dollar sign', async () => {
    home = useTrustHome('e2e-diff-dollar-home');
    const plan = makePlanProposal({
      summary: 'Update file$$.txt on top of the pre-run edit.',
      decisions: [],
      criteria: [{ id: 'C1', text: 'file$$.txt holds the run edit.', checkIds: ['T001-K1'] }],
      tasks: [
        makeTaskSpec({
          id: 'T001',
          title: 'Update file$$.txt',
          intent: 'Write the new version of file$$.txt.',
          criteria: ['C1'],
          suggestedFiles: [DOLLAR_FILE, CHECK_FILE],
          checks: [{ id: 'T001-K1', kind: 'test', value: CHECK_FILE }],
        }),
      ],
    });
    const verdict = passingVerdict({ kind: 'final', taskIds: ['T001'], criterionIds: ['C1'] });
    const api = await startReviewApiServer(verdict);

    try {
      fixture = createStopContinueFixture(() => '');
      const target = fixture;
      restorePath = activateSafeCliShimPath(target.tmpDir);

      const plannerPath = join(target.tmpDir, 'planner.mjs');
      const implementerPath = join(target.tmpDir, 'implementer.mjs');
      writeFileSync(
        plannerPath,
        `for await (const chunk of process.stdin) void chunk;
process.stdout.write(${JSON.stringify(JSON.stringify({ result: plan }))});
`,
      );
      writeFileSync(
        implementerPath,
        `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(DOLLAR_FILE)}, 'v2-prerun\\nv3-run\\n');
writeFileSync(${JSON.stringify(CHECK_FILE)}, 'export const ok = true;\\n');
console.log('Implemented T001');
`,
      );

      const identity = cacheIdentity({ cacheDir: join(home.home, '.splitbrief', 'cache') });
      await persistSnapshot(identity, {
        sourceUrl: identity.sourceUrl,
        parserVersion: identity.parserVersion,
        catalogState: 'populated',
        fetchedAt: Date.now(),
        validatedAt: Date.now(),
        catalog: {
          lmstudio: {
            id: 'lmstudio',
            models: {
              [MODEL]: {
                id: MODEL,
                limit: { context: 200_000 },
                modalities: { input: ['text'], output: ['text'] },
              },
            },
          },
        },
      });

      const baseFiles: Record<string, string> = {};
      for (const path of ['.gitignore', 'tools/planner.mjs', 'tools/implementer.mjs']) {
        baseFiles[path] = readFileSync(join(target.projectDir, path), 'utf8');
      }
      createTestGitRepo(target.projectDir, {
        ...baseFiles,
        [DOLLAR_FILE]: 'v1-base\n',
      });
      // Leave file$$.txt dirty before start so review reconstructs its diff with diffFileEntries.
      writeFileSync(join(target.projectDir, DOLLAR_FILE), 'v2-prerun\n');

      const config = loadConfig(target.projectDir).config;
      if (config.planner.kind !== 'shell' || config.implementer.kind !== 'agent') {
        throw new Error('Expected local shell and agent fixture runners');
      }
      writeConfig(target.projectDir, {
        ...config,
        planner: { ...config.planner, args: [plannerPath] },
        implementer: { ...config.implementer, args: [implementerPath] },
        reviewer: {
          kind: 'api',
          provider: 'lm-studio',
          service: 'lm-studio',
          offering: 'local',
          apiBase: api.apiBase,
          model: MODEL,
          contextLength: 200_000,
        },
        workflow: { ...config.workflow, approve: 'none' },
      });

      const offline = join(target.tmpDir, 'offline.mjs');
      writeFileSync(
        offline,
        `const nativeFetch = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.hostname === '127.0.0.1') return nativeFetch(input, options);
  throw new Error('Network disabled in diff-header E2E');
};
`,
      );
      vi.stubEnv('NODE_OPTIONS', `--import=${offline}`);

      const run = await cli(target, ['start', 'dollar path'], { timeoutMs: 100_000 });
      expect(api.getFailure()).toBeUndefined();
      expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(0);
      expect(api.receivedPrompts).toHaveLength(1);
      expect(api.receivedPrompts[0]).toContain('diff --git a/file$$.txt b/file$$.txt');
      expect(api.receivedPrompts[0]).toContain('+v3-run');
      expect(api.receivedPrompts[0]).not.toContain('diff --git a/file$.txt');
      expect(api.receivedPrompts[0]).not.toContain('diff --git \\"a/file$$.txt\\"');

      const sessions = readdirSync(sessionsRoot(target.projectDir));
      expect(sessions).toHaveLength(1);
      const sessionId = sessions[0];
      if (sessionId === undefined) throw new Error('Missing session');
      expect(
        deriveRunStatus({
          reviewNone: false,
          state: readState(target, sessionId),
          liveness: 'not-alive',
        }),
      ).toEqual({ kind: 'ready-to-apply', override: false });
    } finally {
      await api.close();
    }
  });
});
