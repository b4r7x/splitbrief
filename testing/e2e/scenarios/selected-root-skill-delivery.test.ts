import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { sessionsRoot } from '../../../src/core/paths.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { hasErrnoCode } from '../../../src/utils/errno.js';
import { readRunRecord } from '../../../src/core/sessions/run/record-io.js';
import { prependPath, writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { makeOpenAiSseResponse } from '#testing/helpers/faux/openai-sse.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { guidanceConsult } from '#testing/helpers/typed-planner.js';
import { PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import {
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  PLAN_ANSWER,
  readState,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

const SELECTION = ['agents-root', 'house-style'];
const ROOT = 'ROOT-RULE-7EAE';
const ROOT_SOURCE = `Use rule ${ROOT} and preserve the literal \uFFFD character.\n`;
const REFERENCE = 'STYLE-REFERENCE-1F5A';
const FAILED_CHECK = 'SKILL-REPLAY-CHECK-FAILED';
const FEATURE = 'Add a greeting helper';
const PLAN_QUESTION = 'Keep the greeting helper?';
const EDITED_ROOT = 'Use the revised greeting rule.';
const WAIT = { timeout: 40_000, interval: 100 };
const VIEWPORT = { cols: 150, rows: 38 };
const CLI_ENTRYPOINT = 'dist/cli.js';
const STATUS = readFileSync(
  join(import.meta.dirname, '../../fixtures/command-code/status.txt'),
  'utf8',
)
  .split(/\r?\n/u)
  .slice(2)
  .join('\n');

const CLI_BUILD = { kind: 'cli', tool: 'command-code', contextLength: 200_000 } as const;
const API_BUILD = {
  kind: 'api',
  provider: 'custom-endpoint',
  service: 'custom-endpoint',
  offering: 'payg',
  apiBase: 'https://fixture.example/v1',
  apiKey: 'fixture',
  model: 'fixture',
  contextLength: 400_000,
} as const;

type BuildDispatch = 'routed BUILD' | 'replacement CLI→API' | 'replacement API→CLI';

let trustHome: ReturnType<typeof useTrustHome>;

beforeEach(() => {
  trustHome = useTrustHome('selected-root-skill-replay');
});

afterEach(() => {
  trustHome.restore();
});

async function installReplay(
  target: StopContinueFixture,
  bin: string,
  home: string,
  dispatch?: BuildDispatch,
  planQuestion = false,
): Promise<string> {
  mkdirSync(join(home, '.commandcode'), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, '.commandcode', 'auth.json'), '{"apiKey":"fixture"}\n', { mode: 0o600 });
  const config = loadConfig(target.projectDir).config;
  if (config.planner.kind !== 'shell') throw new Error('the replay requires a shell planner');
  const planner = join(target.tmpDir, 'planner.mjs');
  writeConfig(target.projectDir, {
    ...config,
    planner: planQuestion ? CLI_BUILD : { ...config.planner, args: [planner] },
    implementer:
      dispatch === undefined || dispatch === 'replacement CLI→API' ? CLI_BUILD : API_BUILD,
    ...(dispatch === 'routed BUILD' && {
      implementerProfiles: { default: 'api', profiles: { api: API_BUILD, cli: CLI_BUILD } },
    }),
    ...(dispatch !== undefined && {
      validation: { ...config.validation, testCommand: 'node ./tools/check.mjs' },
    }),
    reviewer: 'none',
  });
  writeFileSync(
    planner,
    readFileSync(join(target.projectDir, 'tools', 'planner.mjs'), 'utf8').replace(
      'const PLAN =',
      `(await import('node:fs')).writeFileSync(${JSON.stringify(join(target.tmpDir, 'plan-stdin'))}, prompt);
const PLAN =`,
    ),
  );
  const skill = join(target.projectDir, '.claude', 'skills', 'house-style');
  mkdirSync(join(skill, 'references'), { recursive: true });
  writeFileSync(
    join(target.projectDir, 'AGENTS.md'),
    planQuestion ? `Use rule ${ROOT}.\n` : ROOT_SOURCE,
  );
  writeFileSync(
    join(skill, 'SKILL.md'),
    '---\nname: House style\n---\nCheck the style reference.\n',
  );
  writeFileSync(join(skill, 'references', 'style.md'), REFERENCE);
  if (dispatch !== undefined) {
    writeFileSync(
      join(target.projectDir, 'tools', 'check.mjs'),
      `import { readFileSync } from 'node:fs';
if (readFileSync(${JSON.stringify(GREET_FILE)}, 'utf8').includes(${JSON.stringify(FAILED_CHECK)})) {
  console.error(${JSON.stringify(FAILED_CHECK)});
  process.exitCode = 1;
}`,
    );
  }

  const capture = join(target.tmpDir, 'build-calls.jsonl');
  writeFakeNodeCli(
    bin,
    'cmd',
    `
const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log(${JSON.stringify(CLI_TOOL_CATALOG['command-code'].compatibility.testedVersion)}); process.exit(0); }
if (args[0] === 'status') { console.log(${JSON.stringify(STATUS)}); process.exit(0); }
if (args.includes('--help')) { console.log('Command Code fixture'); process.exit(0); }
if (!args.includes('-p')) process.exit(1);
const prompt = readFileSync(0, 'utf8');
function reply(finalText) {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', sessionId: 'skill-replay', stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }, durationMs: 10, finalText }));
}
if (args.includes('--permission-mode')) {
  const planCalls = ${JSON.stringify(join(target.tmpDir, 'plan-calls.jsonl'))};
  const first = !existsSync(planCalls);
  appendFileSync(planCalls, JSON.stringify(prompt) + '\\n');
  const question = { result: { kind: 'questions', questions: [{ id: 'greeting', text: ${JSON.stringify(PLAN_QUESTION)}, choices: null, default: 'Yes' }] } };
  reply(JSON.stringify(first ? question : ${JSON.stringify(PLAN_ANSWER)}));
  process.exit(0);
}
const capture = ${JSON.stringify(capture)};
const first = !existsSync(capture);
const native = readFileSync('AGENTS.md', 'utf8');
appendFileSync(capture, JSON.stringify({ seat: 'cli', cwd: process.cwd(), prompt, native }) + '\\n');
if (first && ${dispatch === undefined || dispatch === 'replacement CLI→API'}) {
  process.on('SIGINT', () => process.exit(0));
  setInterval(() => {}, 10_000);
} else {
  mkdirSync('src', { recursive: true });
  const greet = ${JSON.stringify(GREET_SOURCE)};
  const needsRetry = ${dispatch !== undefined} && !prompt.includes(${JSON.stringify(FAILED_CHECK)});
  writeFileSync(${JSON.stringify(GREET_FILE)}, needsRetry ? '// ${FAILED_CHECK}\\n' + greet : greet);
  writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
  reply('Implemented the greeting.');
}
`,
  );
  const offline = join(target.tmpDir, 'offline.mjs');
  const apiReplies = await Promise.all(
    (['create', 'modify'] as const).map((action) =>
      makeOpenAiSseResponse([
        {
          content: JSON.stringify({
            version: 1,
            files: [
              {
                path: GREET_FILE,
                action,
                content: action === 'create' ? `// ${FAILED_CHECK}\n${GREET_SOURCE}` : GREET_SOURCE,
              },
              { path: MARKER_FILE, action, content: MARKER_SOURCE },
            ],
          }),
        },
      ]).text(),
    ),
  );
  writeFileSync(
    offline,
    `import { appendFileSync, existsSync } from 'node:fs';
const entry = process.argv[1];
if (entry?.endsWith('/src/cli.ts') || entry?.endsWith('/dist/cli.js')) {
  appendFileSync(${JSON.stringify(join(target.tmpDir, 'cli-entrypoints'))}, entry + '\\n');
}
const capture = ${JSON.stringify(capture)};
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.origin === 'https://fixture.example' && url.pathname === '/v1/models') {
    return Response.json({ data: [{ id: 'fixture' }] });
  }
  if (url.origin === 'https://fixture.example' && url.pathname === '/v1/chat/completions') {
    const first = !existsSync(capture);
    const body = await request.text();
    appendFileSync(capture, JSON.stringify({ seat: 'api', prompt: body }) + '\\n');
    if (first && ${dispatch === 'replacement API→CLI'}) {
      return new Promise((_, reject) => {
        const keepAlive = setInterval(() => {}, 10_000);
        request.signal.addEventListener('abort', () => {
          clearInterval(keepAlive);
          reject(request.signal.reason);
        }, { once: true });
      });
    }
    const replies = ${JSON.stringify(apiReplies)};
    return new Response(replies[Number(body.includes(${JSON.stringify(FAILED_CHECK)}))], {
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }
  throw new Error('Network disabled for skills replay');
};\n`,
  );
  return offline;
}

function sessionOf(target: StopContinueFixture): string {
  const sessionId = readActive(realpathSync(target.projectDir));
  if (sessionId === null) throw new Error('the stopped run did not save an active session');
  return sessionId;
}

function interrupt(pid: number): void {
  try {
    process.kill(-pid, 'SIGINT');
  } catch (error) {
    if (!hasErrnoCode(error, 'ESRCH')) throw error;
  }
}

function runCli(
  target: StopContinueFixture,
  args: readonly string[],
  mode: '--plain' | '--json' = '--plain',
  onSpawn?: (pid: number | undefined) => void,
) {
  return spawnCli({
    args: [CLI_ENTRYPOINT, ...args, mode, '--allow-repo-runners', '--project', target.projectDir],
    stateHome: target.stateHome,
    timeoutMs: 60_000,
    reapProjectDir: target.projectDir,
    onSpawn,
  });
}

async function runHeadless(
  target: StopContinueFixture,
  mode: '--plain' | '--json',
  capture: string,
  replaceBuild?: typeof CLI_BUILD | typeof API_BUILD,
) {
  let pid: number | undefined;
  const started = runCli(
    target,
    ['start', FEATURE, '--skills', SELECTION.join(',')],
    mode,
    (childPid) => {
      pid = childPid;
    },
  );
  let earlyExit: string | undefined;
  void started.then(({ exitCode, stderr }) => {
    earlyExit = `The start exited with ${exitCode}.\n${stderr}`;
  });
  try {
    await expect.poll(() => existsSync(capture) || earlyExit || false, WAIT).toBe(true);
  } finally {
    if (pid !== undefined) interrupt(pid);
    await started;
  }
  const sessionId = sessionOf(target);
  expect(readState(target, sessionId).selectedSkills).toEqual(SELECTION);
  if (replaceBuild !== undefined) {
    const { config } = loadConfig(target.projectDir);
    writeConfig(target.projectDir, { ...config, implementer: replaceBuild });
  }
  const continued = await runCli(target, ['continue'], mode);
  expect(continued.exitCode, continued.stderr).toBe(0);
  return sessionId;
}

async function runTui(
  target: StopContinueFixture,
  home: string,
  offline: string,
  capture: string,
  planQuestion = false,
) {
  const env: Readonly<Record<string, string>> = {
    ...safeChildEnvironment(home, [join(target.tmpDir, 'bin')]),
    XDG_STATE_HOME: target.stateHome,
  };
  await trustDeclaredRunners({
    projectDir: target.projectDir,
    config: loadConfig(target.projectDir).config,
    pathEnv: env.PATH ?? '',
  });
  const result = await runWithPtyChild(
    {
      requirement: 'required',
      argv: [
        '--import',
        offline,
        CLI_ENTRYPOINT,
        '--allow-repo-runners',
        '--project',
        target.projectDir,
      ],
      spawnOptions: {
        name: 'xterm-256color',
        ...VIEWPORT,
        cwd: resolve(import.meta.dirname, '../../..'),
        env,
      },
    },
    async (child) => {
      const exited = Promise.withResolvers<PtyExitEvent>();
      const exitListener = child.onExit(exited.resolve);
      const terminal = new XtermHeadless.Terminal({
        ...VIEWPORT,
        allowProposedApi: true,
        convertEol: true,
      });
      const onData = child.onData((data) => terminal.write(data));
      const screen = () =>
        Array.from(
          { length: VIEWPORT.rows },
          (_, row) => terminal.buffer.active.getLine(row)?.translateToString(true) ?? '',
        ).join('\n');
      try {
        await expect.poll(screen, WAIT).toContain('Describe your feature');
        child.write('/skills');
        await expect.poll(screen, WAIT).toContain('› /skills');
        child.write(PTY_SUBMIT_INPUT);
        await expect.poll(screen, WAIT).toContain('Skills for every seat · 0 selected');
        await expect.poll(screen, WAIT).toContain('AGENTS.md');
        await expect.poll(screen, WAIT).toContain('House style');
        child.write('\x01');
        await expect.poll(screen, WAIT).toContain('Skills for every seat · 2 selected');
        child.write('\r');
        await expect.poll(screen, WAIT).toContain('skills: House style, AGENTS.md');
        child.write(FEATURE);
        await expect.poll(screen, WAIT).toContain(`› ${FEATURE}`);
        child.write(PTY_SUBMIT_INPUT);
        if (planQuestion) {
          await expect.poll(screen, WAIT).toContain(PLAN_QUESTION);
          await expect.poll(screen, WAIT).toContain('send answers');
          const sessionId = sessionOf(target);
          writeFileSync(join(target.projectDir, 'AGENTS.md'), EDITED_ROOT);
          const planCalls = join(target.tmpDir, 'plan-calls.jsonl');
          await expect
            .poll(() => {
              if (readFileSync(planCalls, 'utf8').trim().split('\n').length === 2) return true;
              if (readState(target, sessionId).pendingPlannerConversation?.answered === false) {
                child.write(PTY_SUBMIT_INPUT);
              }
              return screen();
            }, WAIT)
            .toBe(true);
          return sessionId;
        }
        await expect.poll(() => existsSync(capture) || screen(), WAIT).toBe(true);
        child.write('\x1b');
        await expect.poll(screen, WAIT).toContain('Stop options');
        child.write('\x1b');
        await expect.poll(screen, WAIT).toContain('Back to sessions');
        const sessionId = sessionOf(target);
        expect(readState(target, sessionId).selectedSkills).toEqual(['house-style', 'agents-root']);
        child.write('\t');
        await expect.poll(screen, WAIT).not.toContain('Back to sessions');
        child.write('\r');
        await expect.poll(() => readState(target, sessionId).phase, WAIT).toBe('complete');
        return sessionId;
      } finally {
        await terminatePtyProcessGroup(child, exited.promise);
        onData.dispose();
        exitListener.dispose();
        terminal.dispose();
      }
    },
  );
  if (typeof result !== 'string') throw new Error('the TUI replay did not return a session');
  return result;
}

async function withReplay(
  run: (
    target: StopContinueFixture,
    home: string,
    offline: string,
    capture: string,
  ) => Promise<void>,
  dispatch?: BuildDispatch,
  planQuestion = false,
) {
  const guidance = JSON.stringify(guidanceConsult('Fix the failed greeting check.'));
  const first = createStopContinueFixture(() => '', {
    isolation: 'none',
    consult: () =>
      `(prompt) => prompt.includes('# Consult on a failing task') ? ${JSON.stringify(guidance)} : undefined`,
  });
  const target = { ...first, projectDir: realpathSync(first.projectDir) };
  const bin = join(target.tmpDir, 'bin');
  mkdirSync(bin);
  const restorePath = prependPath(bin);
  const capture = join(target.tmpDir, 'build-calls.jsonl');

  try {
    const offline = await installReplay(target, bin, trustHome.home, dispatch, planQuestion);
    vi.stubEnv('NODE_OPTIONS', `--import=${offline}`);
    await run(target, trustHome.home, offline, capture);
  } finally {
    vi.unstubAllEnvs();
    restorePath();
    cleanupTempDir(target.tmpDir);
  }
}

it('sends the selected snapshot when the root changes while a PLAN question waits', async () => {
  await withReplay(
    async (target, home, offline, capture) => {
      await runTui(target, home, offline, capture, true);
      const planCalls = join(target.tmpDir, 'plan-calls.jsonl');
      const prompts = readFileSync(planCalls, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).toContain('Apply the root instructions in `AGENTS.md`');
      expect(prompts[0]).not.toContain(ROOT);
      expect(prompts[1]).toContain(ROOT);
      expect(prompts[1]).not.toContain(EDITED_ROOT);
      for (const prompt of prompts) expect(prompt).toContain(REFERENCE);
    },
    undefined,
    true,
  );
});

async function runTuiToggledSkill(
  target: StopContinueFixture,
  home: string,
  offline: string,
  startWithBoth = false,
) {
  const env: Readonly<Record<string, string>> = {
    ...safeChildEnvironment(home, [join(target.tmpDir, 'bin')]),
    XDG_STATE_HOME: target.stateHome,
  };
  await trustDeclaredRunners({
    projectDir: target.projectDir,
    config: loadConfig(target.projectDir).config,
    pathEnv: env.PATH ?? '',
  });
  await runWithPtyChild(
    {
      requirement: 'required',
      argv: [
        '--import',
        offline,
        CLI_ENTRYPOINT,
        '--allow-repo-runners',
        '--project',
        target.projectDir,
      ],
      spawnOptions: {
        name: 'xterm-256color',
        ...VIEWPORT,
        cwd: resolve(import.meta.dirname, '../../..'),
        env,
      },
    },
    async (child) => {
      const exited = Promise.withResolvers<PtyExitEvent>();
      const exitListener = child.onExit(exited.resolve);
      const terminal = new XtermHeadless.Terminal({
        ...VIEWPORT,
        allowProposedApi: true,
        convertEol: true,
      });
      const onData = child.onData((data) => terminal.write(data));
      const screen = () =>
        Array.from(
          { length: VIEWPORT.rows },
          (_, row) => terminal.buffer.active.getLine(row)?.translateToString(true) ?? '',
        ).join('\n');
      try {
        await expect.poll(screen, WAIT).toContain('Describe your feature');
        child.write('/skills agents-root');
        await expect.poll(screen, WAIT).toContain('› /skills agents-root');
        child.write(PTY_SUBMIT_INPUT);
        await expect.poll(screen, WAIT).toContain('skills: AGENTS.md');
        if (startWithBoth) {
          child.write('/skills house-style');
          await expect.poll(screen, WAIT).toContain('› /skills house-style');
          child.write(PTY_SUBMIT_INPUT);
          await expect.poll(screen, WAIT).toContain('House style');
          await expect
            .poll(() => screen().includes('skills:') && /skills:.*House style/.test(screen()), WAIT)
            .toBe(true);
        }
        child.write(FEATURE);
        await expect.poll(screen, WAIT).toContain(`› ${FEATURE}`);
        child.write(PTY_SUBMIT_INPUT);
        await expect.poll(screen, WAIT).toContain(PLAN_QUESTION);
        await expect.poll(screen, WAIT).toContain('send answers');
        const sessionId = sessionOf(target);
        writeFileSync(join(target.projectDir, 'AGENTS.md'), EDITED_ROOT);
        const toggle = startWithBoth ? 'agents-root' : 'house-style';
        for (const word of startWithBoth ? ['Detached', 'Attached'] : ['Attached', 'Detached']) {
          child.write(`/skills ${toggle}`);
          await expect.poll(screen, WAIT).toContain(`/skills ${toggle}`);
          child.write(PTY_SUBMIT_INPUT);
          await expect
            .poll(screen, WAIT)
            .toContain(`${word}: ${startWithBoth ? 'AGENTS.md' : 'House style'}`);
        }
        child.write('\t');
        await expect.poll(screen, WAIT).not.toContain('Questions paused');
        const planCalls = join(target.tmpDir, 'plan-calls.jsonl');
        await expect
          .poll(() => {
            if (readFileSync(planCalls, 'utf8').trim().split('\n').length === 2) return true;
            if (readState(target, sessionId).pendingPlannerConversation?.answered === false) {
              child.write(PTY_SUBMIT_INPUT);
            }
            return screen();
          }, WAIT)
          .toBe(true);
      } finally {
        await terminatePtyProcessGroup(child, exited.promise);
        onData.dispose();
        exitListener.dispose();
        terminal.dispose();
      }
    },
  );
}

it('review F1: a skill toggled on and off while a PLAN question waits keeps the selected snapshot', async () => {
  await withReplay(
    async (target, home, offline) => {
      await runTuiToggledSkill(target, home, offline);
      const prompts = readFileSync(join(target.tmpDir, 'plan-calls.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).toContain('Apply the root instructions in `AGENTS.md`');
      expect(prompts[1]).toContain(ROOT);
      expect(prompts[1]).not.toContain(EDITED_ROOT);
    },
    undefined,
    true,
  );
});

it.each(['TUI', '--plain', '--json'] as const)(
  'keeps one selected root across a mixed-crew start and continue in %s',
  async (mode) => {
    await withReplay(async (target, home, offline, capture) => {
      const sessionId =
        mode === 'TUI'
          ? await runTui(target, home, offline, capture)
          : await runHeadless(target, mode, capture);
      const state = readState(target, sessionId);
      expect(state.phase).toBe('complete');
      const reopened = readRunRecord({ projectDir: target.projectDir, sessionId }, true);
      expect(reopened.status).toEqual({ kind: 'closed', as: 'complete' });
      expect(reopened.hydration).toMatchObject({
        kind: 'loaded',
        state: { selectedSkills: mode === 'TUI' ? ['house-style', 'agents-root'] : SELECTION },
      });
      const planner = readFileSync(join(target.tmpDir, 'plan-stdin'), 'utf8');
      expect(planner.split(ROOT).length - 1).toBe(1);
      expect(planner.split(REFERENCE).length - 1).toBe(1);
      const calls = readFileSync(capture, 'utf8').trim().split('\n');
      expect(calls).toHaveLength(2);
      const entrypoints = readFileSync(join(target.tmpDir, 'cli-entrypoints'), 'utf8')
        .trim()
        .split('\n');
      expect.soft(entrypoints).toHaveLength(mode === 'TUI' ? 1 : 2);
      for (const entrypoint of entrypoints) expect.soft(entrypoint).toMatch(/\/dist\/cli\.js$/u);
      for (const line of calls) {
        const { cwd, prompt, native } = JSON.parse(line);
        expect(cwd).toBe(target.projectDir);
        expect(native.split(ROOT).length - 1).toBe(1);
        expect.soft(prompt.split(ROOT).length - 1).toBe(0);
        expect(prompt.split(REFERENCE).length - 1).toBe(1);
      }
    });
  },
);

it.each(['routed BUILD', 'replacement CLI→API', 'replacement API→CLI'] as const)(
  'sends the selected skill to the real %s request and retry',
  async (dispatch) => {
    await withReplay(async (target, _home, _offline, capture) => {
      let sessionId: string;
      if (dispatch === 'routed BUILD') {
        const result = await runCli(target, ['start', FEATURE, '--skills', SELECTION.join(',')]);
        expect(result.exitCode, result.stderr).toBe(0);
        const sessions = readdirSync(sessionsRoot(target.projectDir));
        expect(sessions).toHaveLength(1);
        sessionId = sessions[0] ?? '';
      } else {
        sessionId = await runHeadless(
          target,
          '--plain',
          capture,
          dispatch === 'replacement CLI→API' ? API_BUILD : CLI_BUILD,
        );
      }

      const state = readState(target, sessionId);
      expect(state.phase, JSON.stringify(state.pendingRecovery)).toBe('complete');
      expect(state.selectedSkills).toEqual(SELECTION);
      const calls = readFileSync(capture, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(calls.map(({ seat }) => seat)).toEqual(
        dispatch === 'routed BUILD'
          ? ['cli', 'cli']
          : dispatch === 'replacement CLI→API'
            ? ['cli', 'api', 'api']
            : ['api', 'cli', 'cli'],
      );
      expect(calls.at(-2)?.prompt).not.toContain(FAILED_CHECK);
      expect(calls.at(-1)?.prompt).toContain(FAILED_CHECK);
      for (const { seat, prompt, native } of calls) {
        expect.soft(prompt.split(ROOT).length - 1, seat).toBe(seat === 'api' ? 1 : 0);
        expect(prompt.split(REFERENCE).length - 1).toBe(1);
        if (seat === 'cli') expect(native).toBe(ROOT_SOURCE);
      }
    }, dispatch);
  },
);

it('audit G-L5a: reattaching the first selected skill keeps the original PLAN instructions', async () => {
  await withReplay(
    async (target, home, offline) => {
      await runTuiToggledSkill(target, home, offline, true);
      const prompts = readFileSync(join(target.tmpDir, 'plan-calls.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(prompts[0]).toContain(REFERENCE);
      expect(prompts[1]).toContain(ROOT);
    },
    undefined,
    true,
  );
});
