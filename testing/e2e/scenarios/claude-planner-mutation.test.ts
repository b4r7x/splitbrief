import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import {
  activateSafeCliShimPath,
  installCompatibleCliShim,
} from '#testing/helpers/compatible-cli-shim.js';
import { detectionPresentation } from '#testing/helpers/factories/detection.js';
import { acrossNoticeEdges } from '#testing/helpers/notice-text.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { seedSignInFile } from '#testing/helpers/sign-in-home.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome as createTrustHome } from '#testing/helpers/trust-home.js';
import { appendMessage } from '../../../src/core/sessions/log/writer.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { createEventBus } from '../../../src/engine/events/bus.js';
import { plainUserMessage } from '../../../src/core/types/user-input.js';
import { runWorkflow } from '../../../src/engine/orchestrator/run/workflow.js';
import { prepareExecution } from '../../../src/engine/runners/prepare-execution/prepare.js';
import { TEST_WORKFLOW_SINKS } from '#testing/helpers/orchestrator-context.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { PLAN_JSON_FILE, sessionDir } from '../../../src/core/paths.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { detectAvailableCliTools } from '../../../src/engine/detection/detect.js';
import { CATALOG_CACHE_PATH } from '../../../src/engine/detection/cache/schema.js';
import { settleMidCallDeliveries } from '../../../src/engine/orchestrator/queue/mid-call.js';
import * as confined from '../../../src/lib/fs/confined.js';
import { HeadlessJsonRecordSchema } from '../../../src/engine/events/public-json.js';
import { openHaltedRun, settleOpenedRuns } from '../helpers/halted-run-screen.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import {
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  PLAN_ANSWER,
} from '../helpers/stop-continue-fixture.js';

const TRACKED_FILE = 'init.txt';
const FIRST_EDIT = 'Claude changed the tracked file\n';
const RETRY_EDIT = 'Claude changed the tracked file again\n';
const SESSION = 'claude-plan-mutation-session';
const failure = (path: string) =>
  `Planning failed: CLI planner produced unexpected filesystem mutations: ${path}`;
const FAILURE = failure(TRACKED_FILE);
const QUESTIONS = {
  result: {
    kind: 'questions',
    questions: [{ id: 'Q1', text: 'Which name?', choices: null, default: 'World' }],
  },
};

type Control = {
  path: string;
  text: string;
  once?: boolean;
  mismatch?: boolean;
  fails?: boolean;
  foregroundFailure?: boolean;
  role?: 'summary' | 'queue';
};

function installClaudePlanner(bin: string, editControl: string, argvLog: string): void {
  const version = CLI_TOOL_CATALOG['claude-code'].compatibility.testedVersion;
  writeFakeNodeCli(
    bin,
    'claude',
    `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('claude ${version}'); process.exit(0); }
if (args[0] === 'auth') { console.log('{"loggedIn":true}'); process.exit(0); }
const finish = (prompt) => {
  if (!args.includes('-p')) throw new Error('Unexpected Claude probe ' + args.join(' '));
  const log = ${JSON.stringify(argvLog)};
  const first = !fs.existsSync(log);
  fs.appendFileSync(log, JSON.stringify({ args, cwd: process.cwd(), prompt }) + '\\n');
  const control = ${JSON.stringify(editControl)};
  const edit = fs.existsSync(control) ? JSON.parse(fs.readFileSync(control)) : null;
  if (edit?.hold) {
    setInterval(() => {}, 60_000);
    return;
  }
  const applying = edit && (edit.role === 'queue' ? prompt.includes('queued test note') : edit.role === 'summary' ? prompt.toLowerCase().includes('summariz') : true);
  if (applying) {
    if (edit.once) fs.unlinkSync(control);
    fs.writeFileSync(edit.path, edit.text);
  }
  const rejected = applying && edit.mismatch;
  const id = rejected ? 'wrong-thread' : ${JSON.stringify(SESSION)};
  const emit = entry => console.log(JSON.stringify({ session_id: id, ...entry }));
  emit({ type: 'system', subtype: 'init' });
  if ((applying && edit.fails) || (!first && !applying && edit?.foregroundFailure)) {
    emit({ type: 'result', result: 'Claude could not finish the call', is_error: true });
    process.exitCode = 1;
  } else {
    const answer = first && edit?.role === 'queue' ? ${JSON.stringify(QUESTIONS)} : ${JSON.stringify(PLAN_ANSWER)};
    emit({ type: 'result', result: 'Previous discussion summary', structured_output: answer });
  }
};
if (args.includes('--input-format')) {
  const lines = require('node:readline').createInterface({ input: process.stdin });
  lines.once('line', (line) => {
    finish(line);
    lines.close();
    process.stdin.destroy();
  });
} else {
  finish(fs.readFileSync(0, 'utf8'));
}
`,
  );
}

async function withClaudeFixture(
  isolation: 'worktree' | 'none',
  run: (setup: Awaited<ReturnType<typeof setupClaudeFixture>>) => Promise<void>,
): Promise<void> {
  const fixture = createStopContinueFixture(
    () => `
import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
`,
    { isolation },
  );
  const home = createTrustHome('e2e-claude-planner-mutation-home');
  seedSignInFile(home.home, 'claude-code');
  const bin = join(fixture.tmpDir, 'bin');
  mkdirSync(bin);
  const restorePath = activateSafeCliShimPath(bin);
  try {
    await run(await setupClaudeFixture(fixture, bin));
  } finally {
    resetAllStores();
    vi.unstubAllEnvs();
    restorePath();
    home.restore();
    cleanupTempDir(fixture.tmpDir);
  }
}

async function setupClaudeFixture(
  fixture: ReturnType<typeof createStopContinueFixture>,
  bin: string,
) {
  const { projectDir, stateHome, tmpDir } = fixture;
  const editControl = join(tmpDir, 'planner-edit');
  const argvLog = join(tmpDir, 'planner-argv');
  installClaudePlanner(bin, editControl, argvLog);
  const config = {
    ...loadConfig(projectDir).config,
    planner: { kind: 'cli', tool: 'claude-code', model: 'sonnet' } as const,
    reviewer: 'none' as const,
  };
  writeConfig(projectDir, config);
  await trustDeclaredRunners({ projectDir, config, pathEnv: process.env.PATH ?? '' });
  const tools = await detectAvailableCliTools({ projectDir, tools: ['claude-code'] });
  expect(
    detectionPresentation(tools[0])?.diagnostic.state,
    JSON.stringify(detectionPresentation(tools[0])?.diagnostic),
  ).toBe('ready');
  const readyReplacement = async () => {
    const shim = installCompatibleCliShim({ directory: bin, tool: 'codex' });
    vi.stubEnv('CODEX_HOME', join(shim.sessionStateHome, '.codex'));
    const [row] = await detectAvailableCliTools({ projectDir, tools: ['codex'] });
    expect(detectionPresentation(row)?.diagnostic.state).toBe('ready');
  };
  const offline = join(tmpDir, 'offline.mjs');
  writeFileSync(
    offline,
    "globalThis.fetch = async () => { throw new Error('Network disabled'); };\n",
  );
  const cli = (...args: string[]) =>
    spawnCli({
      args: [
        '--import',
        offline,
        'dist/cli.js',
        ...args,
        '--allow-repo-runners',
        '--project',
        projectDir,
      ],
      stateHome,
      timeoutMs: 45_000,
      reapProjectDir: projectDir,
    });
  function ref() {
    vi.stubEnv('XDG_STATE_HOME', stateHome);
    const sessionId = readActive(projectDir);
    if (sessionId === null) throw new Error('The run saved no session');
    return { projectDir, sessionId };
  }
  function calls(): { args: string[]; cwd: string; prompt: string }[] {
    return readFileSync(argvLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  }
  async function prepareStart(signal: AbortSignal) {
    vi.stubEnv('XDG_STATE_HOME', stateHome);
    const prepared = await prepareExecution({
      projectDir,
      feature: 'smoke',
      effectiveConfig: config,
      configWarnings: [],
      policy: {
        purpose: 'new-workflow',
        interaction: 'headless',
        allowRepoRunners: true,
        allowHooks: false,
        unverifiedAuth: 'allowed',
      },
      signal,
    });
    if (prepared.kind !== 'prepared') throw new Error(`Start was not prepared: ${prepared.kind}`);
    return prepared.execution;
  }
  return {
    fixture,
    projectDir,
    config,
    editControl,
    cli,
    ref,
    calls,
    prepareStart,
    readyReplacement,
    edit: (control: Control) => writeFileSync(editControl, JSON.stringify(control)),
  };
}

it('aligns the wrapped Claude PLAN timeout headline at 60 columns', () =>
  withClaudeFixture(
    'none',
    async ({ fixture, projectDir, config, editControl, cli, readyReplacement }) => {
      await readyReplacement();
      writeConfig(projectDir, { ...config, planner: { ...config.planner, timeout: 4_000 } });
      writeFileSync(editControl, JSON.stringify({ hold: true }));

      const plain = await cli('start', 'smoke', '--plain');
      expect(plain.exitCode, `${plain.stdout}\n${plain.stderr}`).toBe(1);
      expect(plain.stderr).toContain('Planning failed: Claude Code CLI timed out after 4s');

      const { screen } = await openHaltedRun(fixture, {
        heading: 'Change PLAN tool',
        cliOutput: plain,
        viewport: { cols: 60, rows: 18, isSmall: true },
      });
      try {
        const frame = stripAnsiStyles(screen.lastFrame());
        const lines = frame.split('\n');
        const headline = lines.findIndex((line) =>
          line.includes('Seat down · Planning failed: Claude Code CLI timed out'),
        );
        expect(headline, frame).toBeGreaterThanOrEqual(0);
        expect(lines[headline + 1], frame).toMatch(/^\s*[|│] after 4s +[|│] *$/u);
      } finally {
        screen.unmount();
        await settleOpenedRuns();
      }
    },
  ));

it.each([
  ['worktree', 'worktree'],
  ['checkout', 'none'],
] as const)(
  'Claude PLAN changes init.txt and the %s run stops before approval',
  (mode, isolation) =>
    withClaudeFixture(isolation, async (setup) => {
      const { fixture, projectDir, edit, editControl, cli, readyReplacement } = setup;
      await readyReplacement();
      edit({ path: TRACKED_FILE, text: FIRST_EDIT });
      const plain = await cli('start', 'smoke', '--plain');
      expect(plain.exitCode, `${plain.stdout}\n${plain.stderr}`).toBe(1);
      expect(plain.stderr).toContain(FAILURE);

      const { screen, ref, state } = await openHaltedRun(fixture, {
        heading: 'Change PLAN tool',
        cliOutput: plain,
        viewport: { cols: 60, rows: 18, isSmall: true },
      });
      try {
        const frame = stripAnsiStyles(screen.lastFrame());
        const panel = frame.split('\n').filter((line) => /^\s*[|│]/u.test(line));
        expect(acrossNoticeEdges(panel.join('\n')), frame).toContain(FAILURE);
        expect(frame).toContain('Try again');
        expect(state).toMatchObject({
          phase: 'planning',
          tasks: [],
          pendingRecovery: { reason: 'planner-call-failed', message: FAILURE },
          workspace: { kind: mode },
        });
      } finally {
        screen.unmount();
        await settleOpenedRuns();
      }

      if (state.workspace === undefined) throw new Error('Expected a saved run workspace');
      const workspaceFile = join(state.workspace.path, TRACKED_FILE);
      const checkoutFile = join(projectDir, TRACKED_FILE);
      const planFile = join(sessionDir(projectDir, ref.sessionId), PLAN_JSON_FILE);
      expect(existsSync(planFile)).toBe(false);
      expect(readFileSync(workspaceFile, 'utf8')).toBe(FIRST_EDIT);
      expect(readFileSync(checkoutFile, 'utf8')).toBe(mode === 'checkout' ? FIRST_EDIT : 'init');

      edit({ path: TRACKED_FILE, text: RETRY_EDIT });
      const json = await cli('continue', ref.sessionId, '--action', 'retry', '--json');
      expect(json.exitCode, json.stderr).toBe(1);
      const records = json.stdout
        .trim()
        .split('\n')
        .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
      expect(records).toContainEqual(
        expect.objectContaining({
          type: 'event',
          data: expect.objectContaining({ type: 'error', phase: 'planning', message: FAILURE }),
        }),
      );
      expect(records).toContainEqual(
        expect.objectContaining({
          type: 'recovery_required',
          sessionId: ref.sessionId,
          reason: 'planner-call-failed',
          message: FAILURE,
        }),
      );
      expect(existsSync(planFile)).toBe(false);
      expect(readFileSync(workspaceFile, 'utf8')).toBe(RETRY_EDIT);

      unlinkSync(editControl);
      const clean = await cli('continue', ref.sessionId, '--action', 'retry', '--plain');
      expect(clean.exitCode, `${clean.stdout}\n${clean.stderr}`).toBe(0);
      expect(readFileSync(planFile, 'utf8')).toContain(PLAN_ANSWER.result.summary);
      expect(loadState(ref)).toMatchObject({ tasks: [{ id: 'T001', status: 'done' }] });
      expect(readFileSync(checkoutFile, 'utf8')).toBe(mode === 'checkout' ? RETRY_EDIT : 'init');
    }),
);

it.each([
  ['econnreset.test.ts', false],
  ['insufficient credits.txt', false],
  ['session_not_found.json', true],
  ['econnreset.test.ts', true],
] as const)('keeps %s as a file-change halt with resumed PLAN=%s', (path, resume) =>
  withClaudeFixture('none', async ({ cli, ref, edit, calls }) => {
    if (resume) {
      edit({ path: TRACKED_FILE, text: FIRST_EDIT, once: true });
      expect((await cli('start', 'smoke', '--plain')).stderr).toContain(FAILURE);
      const state = loadState(ref());
      if (state === null) throw new Error('Expected a saved run');
      saveState(ref(), { ...state, plannerSessionId: SESSION });
    }

    edit({ path, text: 'writer', once: true });
    const result = resume
      ? await cli('continue', ref().sessionId, '--action', 'retry', '--plain')
      : await cli('start', 'smoke', '--plain');
    expect(result.stderr).toContain(failure(path));
    expect(result.exitCode).toBe(1);
    expect(loadState(ref())?.pendingRecovery).toMatchObject({
      reason: 'planner-call-failed',
      message: failure(path),
    });
    expect(calls()).toHaveLength(resume ? 2 : 1);
    if (resume) expect(loadState(ref())?.plannerSessionId).toBe(SESSION);
  }),
);

it('discards an unconfirmed Claude thread before a reopened manual retry', () =>
  withClaudeFixture('none', async ({ cli, ref, edit, calls }) => {
    edit({ path: TRACKED_FILE, text: FIRST_EDIT, once: true });
    expect((await cli('start', 'smoke', '--plain')).stderr).toContain(FAILURE);
    const run = ref();
    const state = loadState(run);
    if (state === null) throw new Error('Expected a saved run');
    saveState(run, { ...state, plannerSessionId: SESSION });

    edit({ path: TRACKED_FILE, text: RETRY_EDIT, mismatch: true, once: true });
    expect((await cli('continue', run.sessionId, '--action', 'retry', '--plain')).stderr).toContain(
      FAILURE,
    );
    expect(loadState(run)).toMatchObject({ plannerSessionId: null });

    const clean = await cli('continue', run.sessionId, '--action', 'retry', '--plain');
    expect(clean.exitCode, `${clean.stdout}\n${clean.stderr}`).toBe(0);
    expect(calls()[1]?.args).toContain('--resume');
    expect(calls()[2]?.args).not.toContain('--resume');
  }));

it.each([
  ['none', 'freeform', false],
  ['none', 'auto', true],
  ['none', 'structured', false],
  ['worktree', 'freeform', true],
  ['worktree', 'auto', false],
  ['worktree', 'structured', true],
] as const)(
  'saves recovery actions after a %s resume with a %s summary write, child fails=%s',
  async (isolation, compactionFormat, fails) => {
    for (const replacement of [false, true]) {
      await withClaudeFixture(
        isolation,
        async ({ cli, config, ref, edit, calls, projectDir, readyReplacement }) => {
          if (replacement) await readyReplacement();
          edit({ path: TRACKED_FILE, text: FIRST_EDIT, once: true });
          expect((await cli('start', 'smoke', '--plain')).stderr).toContain(FAILURE);
          const run = ref();
          for (let index = 0; index < 12; index += 1) {
            appendMessage(run, {
              role: index % 2 === 0 ? 'user' : 'assistant',
              phase: 'planning',
              text: `Prior turn ${index}`,
            });
          }
          writeConfig(projectDir, {
            ...config,
            workflow: { ...config.workflow, compactionThreshold: 10, compactionFormat },
          });
          edit({ path: 'summary-edited.txt', text: 'summary wrote this', role: 'summary', fails });

          const stopped = await cli('continue', run.sessionId, '--action', 'retry', '--plain');
          expect(stopped.stderr).toContain(failure('summary-edited.txt'));
          expect(stopped.exitCode).toBe(1);
          const saved = loadState(run);
          expect(saved?.pendingRecovery).toMatchObject({
            reason: 'planner-call-failed',
            message: failure('summary-edited.txt'),
            availableActions: replacement
              ? ['retry-same-worker', 'switch-seat', 'end-run']
              : ['retry-same-worker', 'end-run'],
          });
          expect(calls()).toHaveLength(2);
          if (saved?.workspace === undefined) throw new Error('Expected a saved run workspace');
          expect(calls()[1]?.cwd).toBe(realpathSync(saved.workspace.path));
          expect(existsSync(join(sessionDir(projectDir, run.sessionId), PLAN_JSON_FILE))).toBe(
            false,
          );
        },
      );
    }
  },
);

it.each([false, true])('reopens a stopped PLAN write, child fails=%s', async (fails) => {
  for (const replacement of [false, true]) {
    await withClaudeFixture('none', async ({ fixture, edit, prepareStart, readyReplacement }) => {
      if (replacement) await readyReplacement();
      const controller = new AbortController();
      const prepared = await prepareStart(controller.signal);
      edit({ path: TRACKED_FILE, text: FIRST_EDIT, fails });
      const bus = createEventBus();
      bus.subscribe((event) => {
        if (
          event.type === (fails ? 'runner_call_error' : 'runner_call_completed') &&
          event.phase === 'planning'
        ) {
          controller.abort();
        }
      });
      await runWorkflow({
        prepared,
        eventBus: bus,
        signal: controller.signal,
        sinks: TEST_WORKFLOW_SINKS,
        callbacks: {
          onApprovalNeeded: async () => ({ approved: false }),
          onComplete: () => {},
        },
      });
      expect(controller.signal.aborted).toBe(true);
      const { screen, state } = await openHaltedRun(fixture, { heading: FAILURE });
      try {
        expect(state.pendingRecovery?.availableActions).toEqual(
          replacement
            ? ['retry-same-worker', 'switch-seat', 'end-run']
            : ['retry-same-worker', 'end-run'],
        );
        expect(stripAnsiStyles(screen.lastFrame()).includes('Change PLAN tool')).toBe(replacement);
      } finally {
        screen.unmount();
        await settleOpenedRuns();
      }
    });
  }
});

it.each([
  { fails: false, foregroundFailure: false },
  { fails: true, foregroundFailure: false },
  { fails: false, foregroundFailure: true },
])(
  'reopens the halt for a queued write, child fails=$fails, foreground fails=$foregroundFailure',
  async ({ fails, foregroundFailure }) => {
    for (const replacement of foregroundFailure ? [true] : [false, true]) {
      await withClaudeFixture(
        'none',
        async ({ fixture, projectDir, edit, calls, prepareStart, readyReplacement }) => {
          if (replacement) await readyReplacement();
          const controller = new AbortController();
          const prepared = await prepareStart(controller.signal);
          edit({
            path: 'queued-edit.txt',
            text: 'queued turn wrote this',
            role: 'queue',
            fails,
            foregroundFailure,
            once: true,
          });
          const bus = createEventBus();
          const queued = Promise.withResolvers<void>();
          const reply = Promise.withResolvers<ReturnType<typeof plainUserMessage>>();
          const discovery = Promise.withResolvers<void>();
          const releaseDiscovery = Promise.withResolvers<void>();
          let restoreRead: (() => void) | undefined;
          bus.subscribe((event) => {
            if (
              event.type === 'info' &&
              event.message === 'Your message stays queued for the next call.'
            ) {
              reply.resolve(plainUserMessage('use the default'));
            }
          });
          const submitter =
            Promise.withResolvers<
              NonNullable<Parameters<typeof TEST_WORKFLOW_SINKS.setQueueHandler>[0]>
            >();
          const message = plainUserMessage('queued test note');
          const running = runWorkflow({
            prepared,
            eventBus: bus,
            signal: controller.signal,
            sinks: {
              ...TEST_WORKFLOW_SINKS,
              setQueueHandler: (handler) => {
                if (handler !== null) submitter.resolve(handler);
              },
            },
            callbacks: {
              onApprovalNeeded: async () => ({ approved: true }),
              onComplete: () => {},
              onPlannerReply: async () => {
                if (foregroundFailure) {
                  const read = confined.confinedReadFileAsync;
                  const pauseRead = vi
                    .spyOn(confined, 'confinedReadFileAsync')
                    .mockImplementation((dir, path) => {
                      if (dir !== projectDir || path !== CATALOG_CACHE_PATH) return read(dir, path);
                      pauseRead.mockRestore();
                      discovery.resolve();
                      return releaseDiscovery.promise.then(() => read(dir, path));
                    });
                  restoreRead = () => pauseRead.mockRestore();
                  return plainUserMessage('use the default');
                }
                const submit = await submitter.promise;
                void Promise.resolve(submit(message, 'planning')).then((result) => {
                  if (result.status === 'accepted') queued.resolve();
                  else queued.reject(new Error(result.message));
                }, queued.reject);
                return reply.promise;
              },
            },
          });
          try {
            const run = prepared.session.ref;
            if (foregroundFailure) {
              expect(await Promise.race([discovery.promise, running])).toBeUndefined();
              expect(await (await submitter.promise)(message, 'planning')).toMatchObject({
                status: 'accepted',
              });
              await settleMidCallDeliveries(run);
              expect(loadState(run)?.pendingRecovery?.message).toBe(failure('queued-edit.txt'));
              releaseDiscovery.resolve();
              queued.resolve();
            }
            await Promise.race([
              queued.promise,
              running.then(() => {
                throw new Error('Run ended before queue submission');
              }),
            ]);
            await running;
            expect(readFileSync(join(projectDir, 'queued-edit.txt'), 'utf8')).toBe(
              'queued turn wrote this',
            );
            expect(loadState(run)?.pendingRecovery).toMatchObject({
              reason: 'planner-call-failed',
              message: failure('queued-edit.txt'),
              availableActions: replacement
                ? ['retry-same-worker', 'switch-seat', 'end-run']
                : ['retry-same-worker', 'end-run'],
            });
            expect(calls()).toHaveLength(foregroundFailure ? 3 : 2);
            expect(calls().at(-1)?.args).toContain('--resume');
            expect(
              existsSync(join(sessionDir(run.projectDir, run.sessionId), PLAN_JSON_FILE)),
            ).toBe(false);
            const { screen } = await openHaltedRun(fixture, {
              heading: failure('queued-edit.txt'),
            });
            try {
              expect(stripAnsiStyles(screen.lastFrame())).toContain('Try again');
            } finally {
              screen.unmount();
              await settleOpenedRuns();
            }
          } finally {
            releaseDiscovery.resolve();
            restoreRead?.();
            controller.abort();
            await running;
          }
        },
      );
    }
  },
);
