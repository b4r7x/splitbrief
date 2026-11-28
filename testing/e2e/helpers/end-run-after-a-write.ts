import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { expect } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { sessionsRoot } from '../../../src/core/paths.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { detectAvailableCliTools } from '../../../src/engine/detection/detect.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import {
  detectionPresentation,
  rememberDetectedTools,
} from '#testing/helpers/factories/detection.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import type { useTrustHome } from '#testing/helpers/trust-home.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { STEERING_WAIT } from './steer-e2e-workflow.js';
import { createStopContinueFixture, MARKER_FILE, MARKER_SOURCE } from './stop-continue-fixture.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const COLS = 120;
const ROWS = 40;

export interface EndRunTerminal {
  write: (data: string) => void;
  screen: () => string;
  projectDir: string;
}

export interface EndedRunAfterAWrite {
  /** The screen with the Session options menu that End run opened. */
  sessionOptions: string;
  /** Each file of the case, and whether it is still in the project once the CLI has quit. */
  inProject: Readonly<Record<string, boolean>>;
}

/** What BUILD and the brief's check do before the run ends. */
export interface EndRunCase {
  /**
   * The fake Codex after it read its prompt, with `fs` and `call`, its 1-based call count. It
   * writes `started` when the run may end, unless the check, the consult or the hook does.
   */
  readonly implementer: (started: string) => string;
  /** The brief's check, a script that `node` runs. */
  readonly check?: ((started: string) => string) | undefined;
  /** The planner's consult, the source of a function from the prompt to the reply. */
  readonly consult?: ((started: string) => string) | undefined;
  /** The run's `pre_escalation` hook, a script that `node` runs. */
  readonly escalationHook?: ((started: string) => string) | undefined;
  /** The brief the run ends on; T001 when absent. */
  readonly taskId?: string | undefined;
  /** The files the result reports. */
  readonly files: readonly string[];
}

/** BUILD writes one file of its first brief and holds. */
const WRITE_AND_HOLD: EndRunCase = {
  implementer: (started) => `fs.mkdirSync('src', { recursive: true });
fs.writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
fs.writeFileSync(${JSON.stringify(started)}, '');
setInterval(() => {}, 1000);`,
  files: [MARKER_FILE],
};

/** The lines a fake Codex prints for a call that finished. */
export const CODEX_DONE = `console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Done' } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }));`;

/**
 * One run of the CLI in the project folder: BUILD runs the case, `endRun` closes the run, and the
 * CLI quits from the Session options that End run opens.
 */
export async function endRunAfterAWrite(
  home: ReturnType<typeof useTrustHome>,
  endRun: (terminal: EndRunTerminal) => Promise<void>,
  run: EndRunCase = WRITE_AND_HOLD,
): Promise<EndedRunAfterAWrite> {
  const { consult, taskId = 'T001' } = run;
  const startedIn = (tmpDir: string) => join(tmpDir, 'build-started');
  const target = createStopContinueFixture(() => '', {
    isolation: 'none',
    ...(consult !== undefined && { consult: (tmpDir) => consult(startedIn(tmpDir)) }),
  });
  const started = startedIn(target.tmpDir);
  const calls = join(target.tmpDir, 'codex-calls');
  let restorePath: (() => void) | undefined;
  let captured: string | undefined;
  let inProject: Record<string, boolean> | undefined;
  try {
    mkdirSync(join(home.home, '.codex'), { recursive: true });
    writeFileSync(join(home.home, '.codex', 'auth.json'), '{"fixture":true}\n');
    const bin = join(target.tmpDir, 'bin');
    mkdirSync(bin);
    writeFakeNodeCli(
      bin,
      'codex',
      `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('codex ${CLI_TOOL_CATALOG.codex.compatibility.testedVersion}'); process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  console.log('Logged in using ChatGPT'); process.exit(0);
}
if (!args.includes('exec')) throw new Error('Unexpected Codex invocation: ' + args.join(' '));
fs.readFileSync(0, 'utf8');
const calls = ${JSON.stringify(calls)};
const call = fs.existsSync(calls) ? Number(fs.readFileSync(calls, 'utf8')) + 1 : 1;
fs.writeFileSync(calls, String(call));
${run.implementer(started)}
`,
    );
    restorePath = activateSafeCliShimPath(bin);
    const config = loadConfig(target.projectDir).config;
    const check = join(target.tmpDir, 'check.mjs');
    if (run.check !== undefined) writeFileSync(check, run.check(started));
    const hook = join(target.tmpDir, 'escalation-hook.mjs');
    if (run.escalationHook !== undefined) writeFileSync(hook, run.escalationHook(started));
    writeConfig(target.projectDir, {
      ...config,
      implementer: { kind: 'cli', tool: 'codex', model: 'gpt-5-codex', contextLength: 200_000 },
      ...(run.check !== undefined && {
        validation: { ...config.validation, testCommand: `node ${check}` },
      }),
      ...(run.escalationHook !== undefined && {
        hooks: {
          pre_escalation: [
            { command: 'node', args: [hook], timeout_ms: 120_000, on_failure: 'warn' },
          ],
        },
      }),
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
      tools: ['codex'],
    });
    expect(detectionPresentation(tools[0])?.diagnostic.state).toBe('ready');
    await rememberDetectedTools(target.projectDir, tools);
    const offline = join(target.tmpDir, 'offline.mjs');
    writeFileSync(
      offline,
      "globalThis.fetch = async () => { throw new Error('Network disabled in End run E2E'); };\n",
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
          ...(run.escalationHook === undefined ? [] : ['--allow-hooks']),
          '--project',
          target.projectDir,
        ],
        spawnOptions: { name: 'xterm-256color', cols: COLS, rows: ROWS, cwd: REPO_ROOT, env },
      },
      async (child) => {
        const exit = Promise.withResolvers<PtyExitEvent>();
        let outcome: PtyExitEvent | undefined;
        const terminal = new XtermHeadless.Terminal({
          cols: COLS,
          rows: ROWS,
          allowProposedApi: true,
          convertEol: true,
          scrollback: 0,
          logLevel: 'off',
        });
        const screen = () =>
          Array.from(
            { length: ROWS },
            (_, row) => terminal.buffer.active.getLine(row)?.translateToString(true) ?? '',
          ).join('\n');
        const exitListener = child.onExit((event) => {
          outcome = event;
          exit.resolve(event);
        });
        const dataListener = child.onData((data) => {
          terminal.write(data);
        });
        try {
          await expect.poll(() => existsSync(started), STEERING_WAIT).toBe(true);
          const sessionId = readdirSync(sessionsRoot(target.projectDir))[0];
          if (sessionId === undefined) throw new Error('BUILD started without a run session');
          const ref = { projectDir: target.projectDir, sessionId };
          await expect.poll(screen, STEERING_WAIT).toContain(`Message BUILD on ${taskId}`);
          await endRun({
            write: (data) => child.write(data),
            screen,
            projectDir: target.projectDir,
          });
          await expect.poll(() => loadState(ref)?.closed?.as, STEERING_WAIT).toBe('ended');
          await expect.poll(screen, STEERING_WAIT).toContain('Session options');
          await expect.poll(screen, STEERING_WAIT).toContain(`stopped at ${taskId}`);
          await expect.poll(screen, STEERING_WAIT).toContain('tab close');
          captured = screen();
          child.write('\t');
          await expect.poll(screen, STEERING_WAIT).toContain('/ for a command…');
          child.write('\x11');
          await expect.poll(() => outcome, STEERING_WAIT).toBeDefined();
          inProject = Object.fromEntries(
            run.files.map((file) => [file, existsSync(join(target.projectDir, file))]),
          );
        } finally {
          try {
            if (outcome === undefined) await terminatePtyProcessGroup(child, exit.promise);
            await reapOrphanRunners(target.projectDir);
          } finally {
            dataListener.dispose();
            exitListener.dispose();
            terminal.dispose();
          }
        }
      },
    );
  } finally {
    restorePath?.();
    home.restore();
    cleanupTempDir(target.tmpDir);
  }
  if (captured === undefined || inProject === undefined)
    throw new Error('End run opened no Session options menu');
  return { sessionOptions: captured, inProject };
}

/** Ends the run with the `/end` command. */
export async function endWithCommand({ write, screen }: EndRunTerminal): Promise<void> {
  write('/end');
  await expect.poll(screen, STEERING_WAIT).toContain('/end');
  write('\r');
}
