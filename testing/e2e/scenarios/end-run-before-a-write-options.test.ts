import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { describe, expect, it } from 'vitest';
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
import { useTrustHome } from '#testing/helpers/trust-home.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { STEERING_WAIT } from '../helpers/steer-e2e-workflow.js';
import { createStopContinueFixture } from '../helpers/stop-continue-fixture.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const COLS = 120;
const ROWS = 40;

interface EndedRunScreen {
  /** The screen with the Session options menu that End run opened. */
  screen: string;
  /** The project files outside `.splitbrief/` that differ from the commit the run started on. */
  changedProjectFiles: string[];
}

/** One run of the CLI: BUILD holds its first brief before any write, and `/end` closes the run. */
async function endRunBeforeAWrite(home: ReturnType<typeof useTrustHome>): Promise<EndedRunScreen> {
  const target = createStopContinueFixture(() => '', { isolation: 'none' });
  const started = join(target.tmpDir, 'build-started');
  let restorePath: (() => void) | undefined;
  let captured: EndedRunScreen | undefined;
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
fs.writeFileSync(${JSON.stringify(started)}, '');
setInterval(() => {}, 1000);
`,
    );
    restorePath = activateSafeCliShimPath(bin);
    const config = loadConfig(target.projectDir).config;
    writeConfig(target.projectDir, {
      ...config,
      implementer: { kind: 'cli', tool: 'codex', model: 'gpt-5-codex', contextLength: 200_000 },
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
          await expect.poll(screen, STEERING_WAIT).toContain('Message BUILD on T001');
          child.write('/end');
          await expect.poll(screen, STEERING_WAIT).toContain('/end');
          child.write('\r');
          await expect.poll(() => loadState(ref)?.closed?.as, STEERING_WAIT).toBe('ended');
          await expect.poll(screen, STEERING_WAIT).toContain('Session options');
          await expect.poll(screen, STEERING_WAIT).toContain('stopped at T001');
          await expect.poll(screen, STEERING_WAIT).toContain('tab close');
          captured = {
            screen: screen(),
            changedProjectFiles: execFileSync(
              'git',
              ['status', '--porcelain', '--untracked-files=all'],
              { cwd: target.projectDir, encoding: 'utf8' },
            )
              .split('\n')
              .filter((line) => line !== '' && !line.slice(3).startsWith('.splitbrief/')),
          };
          child.write('\t');
          await expect.poll(screen, STEERING_WAIT).toContain('/ for a command…');
          child.write('\x11');
          await expect.poll(() => outcome, STEERING_WAIT).toBeDefined();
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
  if (captured === undefined) throw new Error('End run opened no Session options menu');
  return captured;
}

describe('the Session options menu after End run closes a run before its brief wrote a file', () => {
  let run: Promise<EndedRunScreen> | undefined;
  // Both cases read one run of the CLI; the case that runs first starts it.
  const ended = () => (run ??= endRunBeforeAWrite(useTrustHome('end-before-write-home')));
  const menuLine = (screen: string, text: string) =>
    screen.split('\n').find((line) => line.includes(text)) ?? '';

  it('names no changes to keep beside a summary that says nothing built', async () => {
    const { screen, changedProjectFiles } = await ended();

    expect(changedProjectFiles).toEqual([]);
    expect(screen).toContain('stopped at T001 · nothing built');
    expect(menuLine(screen, 'Session options')).not.toContain('Changes stay.');
  });

  it('names no select key while Back to sessions is its one row', async () => {
    const { screen } = await ended();

    expect(screen).toContain('Back to sessions');
    expect(screen).not.toContain('Resume');
    const legend = menuLine(screen, 'tab close');
    expect(legend).toContain('⏎ confirm');
    expect(legend).not.toContain('↑↓');
  });
});
