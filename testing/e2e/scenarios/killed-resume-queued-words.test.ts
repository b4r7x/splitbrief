import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { sessionsRoot } from '../../../src/core/paths.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import { cacheIdentity, persistSnapshot } from '../../../src/engine/providers/models-dev/store.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { readSteeringLog as readLog } from '../helpers/steer-e2e-workflow.js';
import {
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
} from '../helpers/stop-continue-fixture.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const VIEWPORT = { cols: 120, rows: 40 };
const WAIT = { timeout: 45_000, interval: 20 };
const WORDS = 'keep the greeting short';
const MODEL = 'fixture-text';

function sendCompletion(response: ServerResponse, text: string) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const frame = { id: 'fixture-build', object: 'chat.completion.chunk', created: 1, model: MODEL };
  response.write(
    `data: ${JSON.stringify({ ...frame, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`,
  );
  response.write(
    `data: ${JSON.stringify({ ...frame, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } })}\n\n`,
  );
  response.end('data: [DONE]\n\n');
}

// The process goes away during T001's API BUILD call. On `continue`, the run resets T001 and
// probes its BUILD seat (a model-list request) before it starts T001 again: the probe is held there.
it('review rr-fxpr F1: a message queued while a resume after the process went away gets ready to run the brief again says in the row and the composer that its call starts', {
  timeout: 240_000,
}, async () => {
  const target = createStopContinueFixture(() => '', { isolation: 'none' });
  const { tmpDir, projectDir, stateHome } = target;
  const home = useTrustHome('e2e-killed-resume-queued-words');
  const started = join(tmpDir, 'build-started');
  const probeHeld = join(tmpDir, 'probe-held');
  const bodies: string[] = [];
  const releaseProbe = Promise.withResolvers<void>();
  let resumed = false;
  let held = false;
  let sessionId = '';
  let buildCalls = 0;
  let serverFailure: unknown;
  const sinceResume = () => {
    const log = readLog(projectDir, sessionId);
    const resumedAt = log.findLastIndex(
      (entry) => entry.kind === 'event' && entry.type === 'workflow_resumed',
    );
    return resumedAt < 0 ? [] : log.slice(resumedAt);
  };
  const server = createServer((request, response) => {
    const serve = async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString('utf8');
      if (request.method === 'GET' && request.url?.endsWith('/models')) {
        // The BUILD seat's probe of the resumed pass, after the run planned its briefs.
        if (
          resumed &&
          !held &&
          sinceResume().some((entry) => entry.kind === 'event' && entry.type === 'tasks_planned')
        ) {
          held = true;
          writeFileSync(probeHeld, '');
          await releaseProbe.promise;
        }
        response.setHeader('Content-Type', 'application/json');
        response.end(
          request.url === '/api/v1/models'
            ? JSON.stringify({
                models: [
                  {
                    key: MODEL,
                    type: 'llm',
                    max_context_length: 200_000,
                    loaded_instances: [{ id: MODEL, context_length: 200_000 }],
                  },
                ],
              })
            : JSON.stringify({
                object: 'list',
                data: [{ id: MODEL, object: 'model', owned_by: 'fixture' }],
              }),
        );
        return;
      }
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
        throw new Error(`Unexpected API request: ${request.method} ${request.url}`);
      }
      buildCalls += 1;
      bodies.push(text);
      if (buildCalls === 1) {
        // The first process goes away during this call: it never gets an answer.
        writeFileSync(started, '');
        return;
      }
      sendCompletion(
        response,
        JSON.stringify({
          version: 1,
          files: [
            { path: MARKER_FILE, action: 'create', content: MARKER_SOURCE },
            { path: GREET_FILE, action: 'create', content: GREET_SOURCE },
          ],
        }),
      );
    };
    void serve().catch((cause: unknown) => {
      serverFailure = cause;
      response.statusCode = 500;
      response.end(String(cause));
    });
  });

  try {
    await new Promise<void>((resolveListening, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolveListening);
    });
    const address = server.address();
    if (address === null || typeof address === 'string')
      throw new Error('API server has no TCP address');
    const apiBase = `http://127.0.0.1:${address.port}/v1`;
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
    const config = loadConfig(projectDir).config;
    writeConfig(projectDir, {
      ...config,
      implementer: {
        kind: 'api',
        provider: 'lm-studio',
        service: 'lm-studio',
        offering: 'local',
        apiBase,
        model: MODEL,
        contextLength: 200_000,
      },
    });
    const env: Readonly<Record<string, string>> = {
      ...safeChildEnvironment(home.home),
      XDG_STATE_HOME: stateHome,
    };
    await trustDeclaredRunners({
      projectDir,
      config: loadConfig(projectDir).config,
      pathEnv: env.PATH ?? '',
    });
    const offline = join(tmpDir, 'offline.mjs');
    writeFileSync(
      offline,
      `const nativeFetch = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.hostname === '127.0.0.1') return nativeFetch(input, options);
  throw new Error('Network disabled in killed resume E2E');
};\n`,
    );

    const withCli = (
      args: readonly string[],
      observe: (session: {
        child: Parameters<Parameters<typeof runWithPtyChild>[1]>[0];
        screen: () => string;
        outcome: () => PtyExitEvent | undefined;
      }) => Promise<void>,
    ) =>
      runWithPtyChild(
        {
          requirement: 'required',
          argv: [
            '--import',
            offline,
            'dist/cli.js',
            ...args,
            '--allow-repo-runners',
            '--project',
            projectDir,
          ],
          spawnOptions: { name: 'xterm-256color', ...VIEWPORT, cwd: REPO_ROOT, env },
        },
        async (child) => {
          const terminal = new XtermHeadless.Terminal({
            ...VIEWPORT,
            allowProposedApi: true,
            convertEol: true,
            scrollback: 0,
            logLevel: 'off',
          });
          const exit = Promise.withResolvers<PtyExitEvent>();
          let outcome: PtyExitEvent | undefined;
          const exitListener = child.onExit((event) => {
            outcome = event;
            exit.resolve(event);
          });
          const dataListener = child.onData((data) => terminal.write(data));
          const screen = () =>
            Array.from(
              { length: VIEWPORT.rows },
              (_, row) => terminal.buffer.active.getLine(row)?.translateToString(true) ?? '',
            ).join('\n');
          try {
            await observe({ child, screen, outcome: () => outcome });
          } catch (cause) {
            throw new Error(screen(), { cause });
          } finally {
            if (outcome === undefined) await terminatePtyProcessGroup(child, exit.promise);
            await reapOrphanRunners(projectDir);
            dataListener.dispose();
            exitListener.dispose();
            terminal.dispose();
          }
        },
      );

    await withCli(['start', 'smoke'], async ({ child, outcome }) => {
      await expect.poll(() => existsSync(started), WAIT).toBe(true);
      const found = readdirSync(sessionsRoot(projectDir))[0];
      if (found === undefined) throw new Error('BUILD started without a run session');
      sessionId = found;
      process.kill(-child.pid, 'SIGKILL');
      await expect.poll(outcome, WAIT).toBeDefined();
    });

    const ref = { projectDir, sessionId };
    const killed = loadState(ref);
    expect(killed?.tasks[0]?.status).toBe('in_progress');
    expect(killed?.interruptedStep).toBeUndefined();

    resumed = true;
    await withCli(['continue', sessionId], async ({ child, screen }) => {
      const shows = (text: string) => vi.waitFor(() => expect(screen()).toContain(text), WAIT);
      await expect.poll(() => existsSync(probeHeld), WAIT).toBe(true);
      expect(loadState(ref)?.tasks[0]?.status).toBe('pending');
      // The screen paints who reads a message in the frame after the probe starts.
      await shows('Message BUILD on T001 · read when its call starts');
      const before = screen();

      child.write(WORDS);
      await shows(`› ${WORDS}`);
      child.write('\r');
      await shows('Queued for BUILD on T001 · read when its call');
      const after = screen();
      expect({
        composer: before.includes('Message BUILD on T001 · read when its call starts'),
        row: after.includes('Queued for BUILD on T001 · read when its call starts'),
        ends: `${before}\n${after}`.includes('read when its call ends'),
      }).toEqual({ composer: true, row: true, ends: false });

      releaseProbe.resolve();
      await expect.poll(() => bodies.length, WAIT).toBe(2);
      expect(bodies[1]).toContain(WORDS);
    });
    expect(serverFailure).toBeUndefined();
  } finally {
    releaseProbe.resolve();
    server.closeAllConnections();
    server.close();
    home.restore();
    cleanupTempDir(tmpDir);
  }
});
