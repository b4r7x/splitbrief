import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { isQueuedMessagePendingFirstDelivery } from '../../../src/core/queue/state.js';
import { sessionsRoot } from '../../../src/core/paths.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { detectAvailableCliTools } from '../../../src/engine/detection/detect.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import {
  detectionPresentation,
  rememberDetectedTools,
} from '#testing/helpers/factories/detection.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import {
  claudePlannerSteerPaths,
  installClaudePlannerSteerShim,
  readClaudePlannerSteers,
} from '../helpers/claude-planner-steer-shim.js';
import { readSteeringLog, STEERING_WAIT } from '../helpers/steer-e2e-workflow.js';
import {
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  PLAN_ANSWER,
} from '../helpers/stop-continue-fixture.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

it('delivers PLAN and REVIEW messages to the running Claude calls before their verdicts finish', async () => {
  const target = createStopContinueFixture(
    () => `
import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
`,
    { isolation: 'none' },
  );
  const home = useTrustHome('claude-planner-steer-home');
  let restorePath: (() => void) | undefined;
  try {
    mkdirSync(join(home.home, '.claude'), { recursive: true });
    writeFileSync(join(home.home, '.claude', '.credentials.json'), '{"fixture":true}\n');
    const bin = join(target.tmpDir, 'bin');
    mkdirSync(bin);
    installClaudePlannerSteerShim(target.tmpDir, bin);
    restorePath = activateSafeCliShimPath(bin);
    const config = loadConfig(target.projectDir).config;
    const claude = { kind: 'cli', tool: 'claude-code', model: 'sonnet' } as const;
    writeConfig(target.projectDir, {
      ...config,
      planner: claude,
      reviewer: claude,
    });
    const env: Readonly<Record<string, string>> = {
      ...safeChildEnvironment(home.home, [bin]),
      XDG_STATE_HOME: target.stateHome,
    };
    await trustDeclaredRunners({
      projectDir: target.projectDir,
      config: loadConfig(target.projectDir).config,
      pathEnv: env.PATH ?? '',
    });
    const tools = await detectAvailableCliTools({
      projectDir: target.projectDir,
      tools: ['claude-code'],
    });
    expect(
      detectionPresentation(tools[0])?.diagnostic.state,
      JSON.stringify(detectionPresentation(tools[0])?.diagnostic),
    ).toBe('ready');
    await rememberDetectedTools(target.projectDir, tools);
    const offline = join(target.tmpDir, 'offline.mjs');
    writeFileSync(
      offline,
      "globalThis.fetch = async () => { throw new Error('Network disabled in Claude planner E2E'); };\n",
    );
    await runWithPtyChild(
      {
        requirement: 'required',
        argv: [
          '--import',
          offline,
          'dist/cli.js',
          'start',
          'smoke',
          '--allow-repo-runners',
          '--project',
          target.projectDir,
        ],
        spawnOptions: {
          name: 'xterm-256color',
          cols: 100,
          rows: 30,
          cwd: REPO_ROOT,
          env,
        },
      },
      async (child) => {
        const exit = Promise.withResolvers<PtyExitEvent>();
        let outcome: PtyExitEvent | undefined;
        let terminal = '';
        const exitListener = child.onExit((event) => {
          outcome = event;
          exit.resolve(event);
        });
        const dataListener = child.onData((data) => {
          terminal += data;
        });
        try {
          await expect
            .poll(
              () => existsSync(claudePlannerSteerPaths(target.tmpDir, 'plan').started),
              STEERING_WAIT,
            )
            .toBe(true);
          const sessionId = readdirSync(sessionsRoot(target.projectDir))[0];
          if (sessionId === undefined) throw new Error('PLAN started without a run session');
          for (const seat of ['plan', 'review'] as const) {
            const paths = claudePlannerSteerPaths(target.tmpDir, seat);
            const message = `MID_CALL_CLAUDE_${seat.toUpperCase()}`;
            await expect.poll(() => existsSync(paths.started), STEERING_WAIT).toBe(true);
            await expect
              .poll(() => terminal, STEERING_WAIT)
              .toContain(`Message ${seat.toUpperCase()}`);
            await expect
              .poll(
                () =>
                  readSteeringLog(target.projectDir, sessionId).some(
                    (entry) =>
                      entry.kind === 'event' &&
                      entry.type === 'steerable_call' &&
                      entry.data.seat === seat,
                  ),
                STEERING_WAIT,
              )
              .toBe(true);
            child.write(message);
            await expect.poll(() => terminal, STEERING_WAIT).toContain(message);
            child.write('\r');
            await expect
              .poll(
                () =>
                  readClaudePlannerSteers(target.tmpDir).filter(
                    (entry) => entry.kind === 'steer' && entry.seat === seat,
                  ),
                STEERING_WAIT,
              )
              .toHaveLength(1);
            const captures = readClaudePlannerSteers(target.tmpDir);
            const call = captures.find((entry) => entry.kind === 'call' && entry.seat === seat);
            expect(
              captures.find((entry) => entry.kind === 'steer' && entry.seat === seat),
            ).toMatchObject({
              text: expect.stringContaining(message),
              pid: call?.pid,
              beforeFinish: true,
            });
            expect(call?.args).toEqual(
              expect.arrayContaining([
                '--input-format',
                'stream-json',
                '--replay-user-messages',
                '--json-schema',
              ]),
            );
            expect(call?.args).not.toContain('--resume');
            expect(existsSync(paths.finished)).toBe(false);
            await expect
              .poll(
                () =>
                  readSteeringLog(target.projectDir, sessionId).some(
                    (entry) =>
                      entry.kind === 'event' &&
                      entry.type === 'queue_drained' &&
                      entry.data.seat === seat &&
                      entry.data.via === 'mid-call',
                  ),
                STEERING_WAIT,
              )
              .toBe(true);
            const state = loadState({ projectDir: target.projectDir, sessionId });
            expect(state?.messageQueue.filter(isQueuedMessagePendingFirstDelivery)).toHaveLength(0);
            const queuedId = state?.messageQueue.find((entry) => entry.text === message)?.id;
            expect(queuedId).toBeDefined();
            const log = readSteeringLog(target.projectDir, sessionId);
            const queuedIndex = log.findIndex(
              (entry) =>
                entry.kind === 'event' &&
                entry.type === 'message_queued' &&
                entry.data.id === queuedId,
            );
            const drainedIndex = log.findIndex(
              (entry) =>
                entry.kind === 'event' &&
                entry.type === 'queue_drained' &&
                entry.data.seat === seat,
            );
            expect(log[queuedIndex]).toMatchObject({
              data: { id: queuedId, seat, steerable: true },
            });
            expect(drainedIndex).toBeGreaterThan(queuedIndex);
            expect(log[drainedIndex]).toMatchObject({
              data: { ids: [queuedId], count: 1, seat, via: 'mid-call' },
            });
            expect(existsSync(paths.finished)).toBe(false);
            writeFileSync(paths.release, '');
          }
          await expect
            .poll(
              () =>
                readSteeringLog(target.projectDir, sessionId).some(
                  (entry) => entry.kind === 'event' && entry.type === 'workflow_complete',
                ),
              STEERING_WAIT,
            )
            .toBe(true);
          const state = loadState({ projectDir: target.projectDir, sessionId });
          expect(state).toMatchObject({
            phase: 'complete',
            reviewStatus: 'passed',
            tasks: [{ id: 'T001', status: 'done' }],
          });
          expect(state?.messageQueue.filter(isQueuedMessagePendingFirstDelivery)).toHaveLength(0);
          expect(
            readClaudePlannerSteers(target.tmpDir).filter((entry) => entry.kind === 'steer'),
          ).toHaveLength(2);
          expect(readdirSync(sessionsRoot(target.projectDir))).toEqual([sessionId]);
          child.write('\x11');
          await expect.poll(() => outcome, STEERING_WAIT).toBeDefined();
          expect(outcome?.exitCode, terminal).toBe(0);
        } catch (cause) {
          throw new Error(
            `Claude planner E2E failed; exit: ${outcome?.exitCode}\n${terminal.slice(-6000)}`,
            { cause },
          );
        } finally {
          for (const seat of ['plan', 'review'] as const)
            writeFileSync(claudePlannerSteerPaths(target.tmpDir, seat).release, '');
          try {
            if (outcome === undefined) await terminatePtyProcessGroup(child, exit.promise);
            await reapOrphanRunners(target.projectDir);
          } finally {
            dataListener.dispose();
            exitListener.dispose();
          }
        }
      },
    );
  } finally {
    restorePath?.();
    home.restore();
    cleanupTempDir(target.tmpDir);
  }
});

it.each([
  {
    scenario: 'a message sent during a non-steerable Claude PLAN call waits and reaches PLAN once',
    steer: false,
  },
  {
    scenario: '/steer interrupts a waiting PLAN call before the native turn finishes',
    steer: true,
  },
])('$scenario', async ({ steer }) => {
  const target = createStopContinueFixture(() => '', { isolation: 'none' });
  const home = useTrustHome('claude-plan-queue-home');
  const calls = join(target.tmpDir, 'claude-planner-calls.jsonl');
  const started = join(target.tmpDir, 'plan-started');
  const release = join(target.tmpDir, 'plan-release');
  const repairReady = join(target.tmpDir, 'plan-repair-ready');
  const nativeStarted = join(target.tmpDir, 'plan-native-started');
  const repairWaiting = join(target.tmpDir, 'plan-repair-waiting');
  const attachmentPath = join(realpathSync(target.tmpDir), 'plan-note.md');
  const attachment = 'Keep the greeting free of side effects.';
  const message = 'QUEUED_PLAN_CORRECTION';
  const correction = 'STEER_WHILE_WAITING_FOR_PLAN';
  const nativeId = 'non-steerable-plan-session';
  let restorePath: (() => void) | undefined;
  try {
    writeFileSync(attachmentPath, attachment);
    mkdirSync(join(home.home, '.claude'), { recursive: true });
    writeFileSync(join(home.home, '.claude', '.credentials.json'), '{"fixture":true}\n');
    const bin = join(target.tmpDir, 'bin');
    mkdirSync(bin);
    writeFakeNodeCli(
      bin,
      'claude',
      `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('claude 2.1.295'); process.exit(0); }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
const text = fs.readFileSync(0, 'utf8');
if (!args.includes('--json-schema') && !args.includes('--resume')) {
  console.log(JSON.stringify({ type: 'result', result: 'ready' }));
  process.exit(0);
}
const log = ${JSON.stringify(calls)};
const first = !fs.existsSync(log);
const native = args.includes('--resume') && !args.includes('--json-schema');
const session_id = ${JSON.stringify(nativeId)};
const emit = frame => console.log(JSON.stringify({ ...frame, session_id }));
fs.appendFileSync(log, JSON.stringify({ kind: 'call', seat: 'plan', pid: process.pid, args, text }) + '\\n');
emit({ type: 'system', subtype: 'init' });
const plan = ${JSON.stringify(PLAN_ANSWER)};
if (first && ${steer}) plan.result.criteria[0].checkIds = ['missing-check'];
const finish = () => emit({ type: 'result', result: 'done', structured_output: plan });
if (native || (first && !${steer})) {
  fs.writeFileSync(native ? ${JSON.stringify(nativeStarted)} : ${JSON.stringify(started)}, '');
  const timer = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(release)})) return;
    clearInterval(timer);
    finish();
  }, 10);
} else {
  finish();
}
`,
    );
    restorePath = activateSafeCliShimPath(bin);
    const config = loadConfig(target.projectDir).config;
    writeConfig(target.projectDir, {
      ...config,
      planner: { kind: 'cli', tool: 'claude-code', model: 'sonnet' },
      workflow: { ...config.workflow, approve: 'plan' },
    });
    const env: Readonly<Record<string, string>> = {
      ...safeChildEnvironment(home.home, [bin]),
      XDG_STATE_HOME: target.stateHome,
    };
    await trustDeclaredRunners({
      projectDir: target.projectDir,
      config: loadConfig(target.projectDir).config,
      pathEnv: env.PATH ?? '',
    });
    const tools = await detectAvailableCliTools({
      projectDir: target.projectDir,
      tools: ['claude-code'],
    });
    expect(
      detectionPresentation(tools[0])?.diagnostic.state,
      JSON.stringify(detectionPresentation(tools[0])?.diagnostic),
    ).toBe('ready');
    await rememberDetectedTools(target.projectDir, tools);
    const offline = join(target.tmpDir, 'offline.mjs');
    const interlock = join(target.tmpDir, 'pause-plan-repair.mjs');
    const plannerUrl = pathToFileURL(
      join(REPO_ROOT, 'dist/engine/planners/claude-code/planner.js'),
    ).href;
    const interlockUrl = pathToFileURL(interlock).href;
    if (steer) {
      // Hold the repair before admission so the composer can queue a native turn between calls.
      writeFileSync(
        interlock,
        `
import { existsSync, writeFileSync } from 'node:fs';
import { createClaudeCodePlanner as createPlanner } from ${JSON.stringify(plannerUrl)};
export function createClaudeCodePlanner(options) {
  const planner = createPlanner(options);
  let turns = 0;
  return {
    ...planner,
    typedCall(context) {
      const binding = planner.typedCall(context);
      return {
        ...binding,
        async invoke(request) {
          if (context.seat !== 'planner' || ++turns !== 2) return binding.invoke(request);
          writeFileSync(${JSON.stringify(repairReady)}, '');
          await new Promise((resolve) => {
            const timer = setInterval(() => {
              if (!existsSync(${JSON.stringify(nativeStarted)})) return;
              clearInterval(timer);
              resolve();
            }, 10);
          });
          const waiting = binding.invoke(request);
          writeFileSync(${JSON.stringify(repairWaiting)}, '');
          return waiting;
        },
      };
    },
  };
}
`,
      );
    }
    writeFileSync(
      offline,
      `import { registerHooks } from 'node:module';
globalThis.fetch = async () => { throw new Error('Network disabled in Claude planner E2E'); };
${
  steer
    ? `registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (resolved.url !== ${JSON.stringify(plannerUrl)} || context.parentURL === ${JSON.stringify(interlockUrl)}) {
      return resolved;
    }
    return { ...resolved, url: ${JSON.stringify(interlockUrl)} };
  },
});`
    : ''
}`,
    );

    await runWithPtyChild(
      {
        requirement: 'required',
        argv: [
          '--import',
          offline,
          'dist/cli.js',
          'start',
          'smoke',
          '--allow-repo-runners',
          '--project',
          target.projectDir,
        ],
        spawnOptions: { name: 'xterm-256color', cols: 100, rows: 30, cwd: REPO_ROOT, env },
      },
      async (child) => {
        const exit = Promise.withResolvers<PtyExitEvent>();
        let outcome: PtyExitEvent | undefined;
        let terminal = '';
        const exitListener = child.onExit((event) => {
          outcome = event;
          exit.resolve(event);
        });
        const dataListener = child.onData((data) => {
          terminal += data;
        });
        try {
          await expect
            .poll(() => existsSync(steer ? repairReady : started), STEERING_WAIT)
            .toBe(true);
          const [sessionId] = readdirSync(sessionsRoot(target.projectDir));
          if (sessionId === undefined) throw new Error('PLAN started without a run session');
          const ref = { projectDir: target.projectDir, sessionId };
          const events = () => readSteeringLog(ref.projectDir, ref.sessionId);
          await expect
            .poll(
              () =>
                events().some(
                  (entry) =>
                    entry.kind === 'event' &&
                    entry.type === 'runner_call_session_id' &&
                    entry.data.nativeSessionId === nativeId,
                ),
              STEERING_WAIT,
            )
            .toBe(true);
          await expect.poll(() => terminal, STEERING_WAIT).toContain('Message PLAN');

          if (steer) {
            child.write(message);
            await expect.poll(() => terminal, STEERING_WAIT).toContain(message);
            child.write('\r');
            await expect.poll(() => existsSync(repairWaiting), STEERING_WAIT).toBe(true);
            expect(readClaudePlannerSteers(target.tmpDir)).toHaveLength(2);

            const command = `/steer ${correction}`;
            child.write(command);
            await expect.poll(() => terminal, STEERING_WAIT).toContain(command);
            child.write('\r');
            await expect
              .poll(
                () =>
                  events().filter(
                    (entry) =>
                      entry.kind === 'event' &&
                      entry.type === 'turn_interrupted' &&
                      entry.data.source === 'user',
                  ),
                { ...STEERING_WAIT, timeout: 5_000 },
              )
              .toHaveLength(1);
            expect(readClaudePlannerSteers(target.tmpDir)).toHaveLength(2);

            writeFileSync(release, '');
            await expect
              .poll(
                () =>
                  events().some(
                    (entry) => entry.kind === 'event' && entry.type === 'plan_card_opened',
                  ),
                STEERING_WAIT,
              )
              .toBe(true);
            const captures = readClaudePlannerSteers(target.tmpDir);
            expect(captures).toHaveLength(3);
            expect(captures[1]?.text).toBe(message);
            expect(captures[2]?.args).toEqual(
              expect.arrayContaining(['--resume', nativeId, '--json-schema']),
            );
            expect(captures[2]?.text?.split(correction)).toHaveLength(2);
            return;
          }

          child.write(`${message} @${attachmentPath}`);
          await expect.poll(() => terminal, STEERING_WAIT).toContain(message);
          child.write('\r');
          await expect.poll(() => terminal, STEERING_WAIT).toContain('1 queued for PLAN');
          const queued = loadState(ref)?.messageQueue[0];
          expect(queued).toMatchObject({
            text: expect.stringContaining(attachment),
            attachedInputs: [{ kind: 'text', path: attachmentPath }],
          });
          expect(queued?.text).toContain(message);
          expect(queued && isQueuedMessagePendingFirstDelivery(queued)).toBe(true);
          expect(readClaudePlannerSteers(target.tmpDir)).toHaveLength(1);

          writeFileSync(release, '');
          await expect
            .poll(
              () =>
                events().some(
                  (entry) => entry.kind === 'event' && entry.type === 'plan_card_opened',
                ),
              STEERING_WAIT,
            )
            .toBe(true);
          const captures = readClaudePlannerSteers(target.tmpDir);
          expect(captures).toHaveLength(2);
          expect(captures[0]?.text).not.toContain(message);
          expect(captures[0]?.args).not.toContain('--input-format');
          expect(captures[1]?.args).toEqual(
            expect.arrayContaining(['--resume', nativeId, '--json-schema']),
          );
          expect(captures[1]?.text?.split(message)).toHaveLength(2);
          expect(captures[1]?.text?.split(attachment)).toHaveLength(2);
          expect(captures[1]?.text).toContain(attachmentPath);
          expect(
            events().filter(
              (entry) => entry.kind === 'event' && entry.type === 'message_injected_native',
            ),
          ).toEqual([]);
          expect(
            events().filter((entry) => entry.kind === 'event' && entry.type === 'queue_drained'),
          ).toEqual([
            expect.objectContaining({
              data: expect.objectContaining({ seat: 'plan', ids: [queued?.id] }),
            }),
          ]);
          expect(loadState(ref)?.messageQueue.filter(isQueuedMessagePendingFirstDelivery)).toEqual(
            [],
          );
        } catch (cause) {
          throw new Error(
            `Claude queue E2E failed; exit: ${outcome?.exitCode}\n${terminal.slice(-6000)}`,
            { cause },
          );
        } finally {
          writeFileSync(release, '');
          try {
            if (outcome === undefined) await terminatePtyProcessGroup(child, exit.promise);
            await reapOrphanRunners(target.projectDir);
          } finally {
            dataListener.dispose();
            exitListener.dispose();
          }
        }
      },
    );
  } finally {
    restorePath?.();
    home.restore();
    cleanupTempDir(target.tmpDir);
  }
});
