import { mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { writeConfig } from '../../../src/core/config/load/io.js';
import { sessionsRoot } from '../../../src/core/paths.js';
import { deriveRunStatus } from '../../../src/core/sessions/run/status.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { passingReviewVerdict } from '#testing/helpers/typed-planner.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import { forwardTerminalReplies } from '../helpers/terminal-replies.js';
import {
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  PLAN_ANSWER,
} from '../helpers/stop-continue-fixture.js';

const FEATURE = 'Add a greeting helper';
const CUSTOM_PATH = '/v1beta/openai';
const API_KEY = 'fixture-custom-api-key';
const MODELS = { PLAN: 'fixture-plan', BUILD: 'fixture-build', REVIEW: 'fixture-review' } as const;
const ChatSchema = z.object({
  model: z.string(),
  messages: z.array(z.object({ content: z.string() })),
});
const BUILD_ANSWER = {
  version: 1,
  files: [
    { path: GREET_FILE, action: 'create', content: GREET_SOURCE },
    { path: MARKER_FILE, action: 'create', content: MARKER_SOURCE },
  ],
};

type Seat = keyof typeof MODELS;
type RequestRecord = {
  method: string | undefined;
  path: string | undefined;
  authorization: string | undefined;
};
type ChatCall = { seat: Seat; model: string; path: string };
type FixtureOptions = {
  seat: Seat;
  isolation: 'none' | 'worktree';
  listStatus?: 401;
  stopDuringBuild?: () => void;
};

function replyFor(chat: z.infer<typeof ChatSchema>) {
  const prompt = chat.messages.map(({ content }) => content).join('\n');
  if (chat.model === MODELS.REVIEW || /^# (Final|Task) Implementation Review$/m.test(prompt)) {
    return { seat: 'REVIEW', reply: passingReviewVerdict(prompt) } as const;
  }
  return chat.model === MODELS.BUILD
    ? ({ seat: 'BUILD', reply: BUILD_ANSWER } as const)
    : ({ seat: 'PLAN', reply: PLAN_ANSWER } as const);
}

async function startEndpoint(options: FixtureOptions) {
  const requests: RequestRecord[] = [];
  const chats: ChatCall[] = [];
  let firstBuild = true;
  const server = createServer((request, response) => {
    const serve = async () => {
      const {
        method,
        url: path,
        headers: { authorization },
      } = request;
      requests.push({ method, path, authorization });
      if (authorization !== `Bearer ${API_KEY}`) {
        response.writeHead(403).end();
        return;
      }
      if (method === 'GET' && path === `${CUSTOM_PATH}/models`) {
        response.writeHead(options.listStatus ?? 200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: [{ id: MODELS[options.seat] }] }));
        return;
      }
      if (method === 'GET' && path === '/v1/models') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: Object.values(MODELS).map((id) => ({ id })) }));
        return;
      }
      if (
        method !== 'POST' ||
        (path !== `${CUSTOM_PATH}/chat/completions` && path !== '/v1/chat/completions')
      ) {
        response.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const chat = ChatSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      const { seat, reply } = replyFor(chat);
      chats.push({ seat, model: chat.model, path });
      if (seat === 'BUILD' && firstBuild) {
        firstBuild = false;
        if (options.stopDuringBuild !== undefined) {
          options.stopDuringBuild();
          return;
        }
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const choices = [
        {
          index: 0,
          delta: { role: 'assistant', content: JSON.stringify(reply) },
          finish_reason: 'stop',
        },
      ];
      response.end(
        `data: ${JSON.stringify({ id: 'fixture-chat', model: chat.model, choices })}\n\ndata: [DONE]\n\n`,
      );
    };
    void serve().catch((cause: unknown) => {
      response.writeHead(500).end(String(cause));
    });
  });
  await new Promise<void>((ready, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', ready);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP endpoint');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    requests,
    chats,
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}

async function withCustomRun(
  options: FixtureOptions,
  run: (target: Awaited<ReturnType<typeof createFixture>>) => Promise<void>,
): Promise<void> {
  await withTempDir('custom-api-list', async (dir) => {
    const endpoint = await startEndpoint(options);
    try {
      await run(createFixture(dir, options, endpoint));
    } finally {
      await endpoint.close();
    }
  });
}

function createFixture(
  dir: string,
  options: FixtureOptions,
  endpoint: Awaited<ReturnType<typeof startEndpoint>>,
) {
  const projectDir = join(realpathSync(dir), 'project');
  const stateHome = join(dir, 'state');
  const home = join(dir, 'home');
  mkdirSync(home);
  createTestGitRepo(projectDir, { '.gitignore': '.splitbrief/\n', 'README.md': '# Greeting\n' });

  function api(seat: Seat) {
    return {
      kind: 'api' as const,
      provider: 'fixture-api',
      service: 'fixture-api',
      offering: 'payg' as const,
      model: MODELS[seat],
      apiBase: `${endpoint.origin}${seat === options.seat ? `${CUSTOM_PATH}/` : '/v1'}`,
      apiKey: API_KEY,
      contextLength: 200_000,
    };
  }
  writeConfig(
    projectDir,
    makeConfig({
      planner: api('PLAN'),
      implementer: api('BUILD'),
      ...(options.seat === 'PLAN' ? {} : { reviewer: api('REVIEW') }),
      workflow: { isolation: options.isolation, approve: 'none' },
      validation: { endChecks: false, testCommand: 'node --version' },
    }),
  );

  const preload = join(dir, 'loopback-only.mjs');
  writeFileSync(
    preload,
    `const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.protocol === 'data:' || url.origin === ${JSON.stringify(endpoint.origin)}) {
    return nativeFetch(input, init);
  }
  return Promise.reject(new Error('Fixture endpoint only'));
};
`,
  );
  const argv = ['--import', preload, 'dist/cli.js'];
  const project = ['--project', projectDir];
  const cli = (args: readonly string[], onSpawn?: (pid: number | undefined) => void) =>
    spawnCli({ args: [...argv, ...args, ...project], stateHome, timeoutMs: 30_000, onSpawn });

  function sessionId(): string {
    const entries = readdirSync(sessionsRoot(projectDir));
    expect(entries).toHaveLength(1);
    const [id] = entries;
    if (id === undefined) throw new Error('No session was saved');
    return id;
  }

  return { endpoint, cli, argv, project, projectDir, home, stateHome, sessionId };
}

type Target = ReturnType<typeof createFixture>;

async function startFromSetup(target: Target): Promise<void> {
  const cols = 140;
  const rows = 42;
  await runWithPtyChild(
    {
      requirement: 'required',
      argv: [...target.argv, 'init', '--reconfigure', ...target.project],
      spawnOptions: {
        cwd: resolve(import.meta.dirname, '../../..'),
        name: 'xterm-256color',
        cols,
        rows,
        env: { ...safeChildEnvironment(target.home), XDG_STATE_HOME: target.stateHome },
      },
    },
    async (child) => {
      const terminal = new XtermHeadless.Terminal({
        cols,
        rows,
        allowProposedApi: true,
        convertEol: true,
        scrollback: 0,
      });
      const exited = Promise.withResolvers<PtyExitEvent>();
      let didExit = false;
      const data = child.onData((chunk) => terminal.write(chunk));
      const replies = forwardTerminalReplies(terminal, child);
      const exit = child.onExit((event) => {
        didExit = true;
        exited.resolve(event);
      });
      const screen = () =>
        Array.from(
          { length: rows },
          (_, row) => terminal.buffer.active.getLine(row)?.translateToString(true) ?? '',
        ).join('\n');
      const waitForText = (text: string) =>
        vi.waitFor(
          () => expect(screen(), JSON.stringify(target.endpoint.requests)).toContain(text),
          { timeout: 15_000 },
        );
      try {
        await waitForText('Set up your crew');
        await waitForText('Fixture Plan');
        child.write('\x1b[F');
        await waitForText('⏎ continue');
        child.write('\r');
        await waitForText('Describe your feature');
        child.write(FEATURE);
        await waitForText(FEATURE);
        child.write('\r');
        await waitForText('Ready to apply');
        child.write('\x11');
        await vi.waitFor(() => expect(didExit).toBe(true), { timeout: 5_000 });
        expect(await exited.promise).toMatchObject({ exitCode: 0 });
      } finally {
        try {
          if (!didExit) await terminatePtyProcessGroup(child, exited.promise);
        } finally {
          exit.dispose();
          data.dispose();
          replies.dispose();
          terminal.dispose();
        }
      }
    },
  );
}

function expectCustomRequests(target: Target): void {
  const list = target.endpoint.requests.filter(({ method }) => method === 'GET');
  expect(list).toContainEqual({
    method: 'GET',
    path: `${CUSTOM_PATH}/models`,
    authorization: `Bearer ${API_KEY}`,
  });
  expect(
    list
      .map(({ path }) => path)
      .filter((path) => path !== `${CUSTOM_PATH}/models` && path !== '/v1/models'),
  ).toEqual([]);
}

function expectComplete(target: Target, workspace: 'checkout' | 'worktree'): void {
  expect(loadState({ projectDir: target.projectDir, sessionId: target.sessionId() })).toMatchObject(
    {
      phase: 'complete',
      tasks: [{ id: 'T001', status: 'done' }],
      workspace: { kind: workspace },
    },
  );
}

describe('custom API model-list paths', () => {
  it.each([
    { seat: 'PLAN', isolation: 'worktree', mode: 'tui' },
    { seat: 'BUILD', isolation: 'none', mode: '--plain' },
    { seat: 'REVIEW', isolation: 'worktree', mode: '--json' },
  ] as const)('starts with a custom $seat model listed below a non-v1 base', async (row) => {
    await withCustomRun(row, async (target) => {
      if (row.mode === 'tui') {
        await startFromSetup(target);
      } else {
        const started = await target.cli(['start', FEATURE, row.mode]);
        expect(
          started.exitCode,
          `${started.stdout}\n${started.stderr}\n${JSON.stringify(target.endpoint.requests)}`,
        ).toBe(0);
      }
      expectCustomRequests(target);
      const reviewModel = row.seat === 'PLAN' ? MODELS.PLAN : MODELS.REVIEW;
      expect(target.endpoint.chats).toEqual(
        (['PLAN', 'BUILD', 'REVIEW'] as const).map((seat) => ({
          seat,
          model: seat === 'REVIEW' ? reviewModel : MODELS[seat],
          path: `${seat === row.seat || (seat === 'REVIEW' && row.seat === 'PLAN') ? CUSTOM_PATH : '/v1'}/chat/completions`,
        })),
      );
      expectComplete(target, row.isolation === 'none' ? 'checkout' : 'worktree');
    });
  });

  it('continues with the saved custom base', async () => {
    let pid: number | undefined;
    await withCustomRun(
      {
        seat: 'BUILD',
        isolation: 'worktree',
        stopDuringBuild: () => {
          if (pid === undefined) throw new Error('The CLI has no process group');
          process.kill(-pid, 'SIGTERM');
        },
      },
      async (target) => {
        const stopped = await target.cli(['start', FEATURE, '--plain'], (childPid) => {
          pid = childPid;
        });
        expect(
          stopped.exitCode,
          `${stopped.stdout}\n${stopped.stderr}\n${JSON.stringify(target.endpoint.requests)}`,
        ).toBe(143);
        const sessionId = target.sessionId();
        const ref = { projectDir: target.projectDir, sessionId };
        const saved = loadState(ref);
        if (saved === null) throw new Error('No saved run to continue');
        expect(
          deriveRunStatus({ reviewNone: false, state: saved, liveness: 'not-alive' }),
        ).toMatchObject({
          kind: 'open',
          stop: { kind: 'stopped', on: { kind: 'paused', at: 'mid-step' } },
          resumeAt: { kind: 'brief', taskId: 'T001' },
        });

        target.endpoint.requests.length = 0;
        target.endpoint.chats.length = 0;
        const resumed = await target.cli(['continue', sessionId, '--json']);
        expect(resumed.exitCode, `${resumed.stdout}\n${resumed.stderr}`).toBe(0);
        expectCustomRequests(target);
        expect(target.endpoint.chats[0]).toEqual({
          seat: 'BUILD',
          model: MODELS.BUILD,
          path: `${CUSTOM_PATH}/chat/completions`,
        });
        expectComplete(target, 'worktree');
      },
    );
  });

  it('shows the actual list error when the endpoint refuses the request', async () => {
    await withCustomRun({ seat: 'PLAN', isolation: 'none', listStatus: 401 }, async (target) => {
      const refused = await target.cli(['start', FEATURE, '--plain']);
      const output = `${refused.stdout}\n${refused.stderr}`;
      expect(refused.exitCode, output).toBe(1);
      expect(output).toContain('HTTP 401');
      expect(target.endpoint.requests.filter(({ path }) => path !== '/v1/models')).toEqual([
        {
          method: 'GET',
          path: `${CUSTOM_PATH}/models`,
          authorization: `Bearer ${API_KEY}`,
        },
      ]);
      expect(target.endpoint.requests.every(({ method }) => method === 'GET')).toBe(true);
    });
  });
});
