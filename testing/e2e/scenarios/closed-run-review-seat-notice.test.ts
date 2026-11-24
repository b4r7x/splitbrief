import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { detectAvailableCliTools } from '../../../src/engine/detection/detect.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import {
  detectionPresentation,
  rememberDetectedTools,
} from '#testing/helpers/factories/detection.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome as createTrustHome } from '#testing/helpers/trust-home.js';
import { passingVerdict } from '#testing/helpers/typed-planner.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { moveCursorTo } from '../helpers/move-cursor.js';
import {
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
} from '../helpers/stop-continue-fixture.js';
import { wholeFrames } from '../helpers/whole-frames.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const COLS = 120;
const ROWS = 40;
const WAIT = { timeout: 45_000, interval: 20 };

const NOTICE = 'REVIEW seat changes at the next review or fix brief';
const LEGEND = 'Seat changes at the next review or fix brief';
const SELECTED_CODEX_VERSION = /▌ OpenAI Codex CLI[^\n]*\d+\.\d+\.\d+/;
const VERDICT = JSON.stringify(
  passingVerdict({ kind: 'final', taskIds: ['T001'], criterionIds: ['C1'] }),
);

const IMPLEMENTER_SCRIPT = `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
`;

/** The REVIEW seat of the run: it holds its passing verdict until `release` exists. */
function shellReviewer(root: string): string {
  return `import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
for await (const chunk of process.stdin) void chunk;
writeFileSync(${JSON.stringify(join(root, 'review-started'))}, '');
while (!existsSync(${JSON.stringify(join(root, 'release'))})) await delay(25);
console.log(${JSON.stringify(VERDICT)});
`;
}

/** A signed-in codex, so the REVIEW picker offers it; it counts its calls. */
function installCodex(binDir: string, root: string): void {
  writeFakeNodeCli(
    binDir,
    'codex',
    `const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('codex ${CLI_TOOL_CATALOG.codex.compatibility.testedVersion}');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  console.log('Logged in using ChatGPT');
  process.exit(0);
}
if (!args.includes('exec')) throw new Error('Unexpected codex invocation: ' + args.join(' '));
readFileSync(0, 'utf8');
const countPath = ${JSON.stringify(join(root, 'codex-calls'))};
writeFileSync(countPath, String((existsSync(countPath) ? Number(readFileSync(countPath, 'utf8')) : 0) + 1));
const emit = (entry) => console.log(JSON.stringify(entry));
emit({ type: 'thread.started', thread_id: 'closed-run-review-seat-notice' });
emit({ type: 'item.completed', item: { type: 'agent_message', text: ${JSON.stringify(VERDICT)} } });
emit({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 40 } });`,
  );
}

type FrameMark = Readonly<{ notice: boolean; legend: boolean; closed: boolean }>;

// The final review passes on the seat it started on, so no review or fix brief follows the save.
it('a run closed by a passing final review shows no REVIEW seat change notice', {
  timeout: 240_000,
}, async () => {
  const target = createStopContinueFixture(() => IMPLEMENTER_SCRIPT, { isolation: 'none' });
  const trustHome = createTrustHome('closed-run-review-seat-notice');
  const root = target.tmpDir;
  const marks: FrameMark[] = [];
  let closedFrame = '';
  let restorePath: (() => void) | undefined;
  try {
    const hostCodex = join(trustHome.home, '.codex');
    mkdirSync(join(hostCodex, 'sessions'), { recursive: true });
    writeFileSync(
      join(hostCodex, 'auth.json'),
      '{"auth_mode":"chatgpt","tokens":{"refresh_token":"fixture"}}\n',
    );
    const binDir = join(root, 'bin');
    mkdirSync(binDir);
    installCodex(binDir, root);
    restorePath = activateSafeCliShimPath(binDir);
    const reviewer = join(root, 'reviewer.mjs');
    writeFileSync(reviewer, shellReviewer(root));
    const config = loadConfig(target.projectDir).config;
    writeConfig(target.projectDir, {
      ...config,
      validation: { ...config.validation, endChecks: false },
      reviewer: {
        kind: 'shell',
        command: process.execPath,
        args: [reviewer],
        outputFormat: 'text',
      },
    });
    const env: Readonly<Record<string, string>> = {
      ...safeChildEnvironment(trustHome.home, [binDir]),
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
    const offline = join(root, 'offline.mjs');
    writeFileSync(offline, "globalThis.fetch = async () => { throw new Error('offline'); };\n");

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
        const write = (keys: string) => child.write(keys);
        const shows = (expected: string | RegExp) =>
          vi.waitFor(
            () =>
              typeof expected === 'string'
                ? expect(screen()).toContain(expected)
                : expect(screen()).toMatch(expected),
            WAIT,
          );
        // Every whole frame after the save, so a notice that the closed screen shows only for its
        // hold is seen.
        let saved = false;
        const frames = wholeFrames((data) =>
          terminal.write(data, () => {
            if (!saved) return;
            const now = screen();
            const mark = {
              notice: now.includes(NOTICE),
              legend: now.includes(LEGEND),
              closed: now.includes('Run closed'),
            };
            marks.push(mark);
            if (mark.closed && (mark.notice || mark.legend) && closedFrame === '') {
              closedFrame = now;
            }
          }),
        );
        const dataListener = child.onData(frames.feed);
        const exitListener = child.onExit((event) => {
          outcome = event;
          exit.resolve(event);
        });
        try {
          await expect.poll(() => existsSync(join(root, 'review-started')), WAIT).toBe(true);
          await shows('reviewing changes');
          write('/crew review');
          await shows('/crew review');
          write('\r');
          await shows('REVIEW · tool, model, effort');
          await moveCursorTo(screen, write, '\x1b[B', /▌ OpenAI Codex CLI/);
          await shows(SELECTED_CODEX_VERSION);
          write('\r');
          await shows(/▌ auto +tool decides/);
          write('\r');
          await shows(NOTICE);
          saved = true;
          writeFileSync(join(root, 'release'), '');

          await shows('Run closed');
          await vi.waitFor(() => expect(screen()).not.toContain(NOTICE), WAIT);
        } finally {
          writeFileSync(join(root, 'release'), '');
          if (outcome === undefined) await terminatePtyProcessGroup(child, exit.promise);
          await reapOrphanRunners(target.projectDir);
          dataListener.dispose();
          exitListener.dispose();
          terminal.dispose();
        }
      },
    );
    expect(existsSync(join(root, 'codex-calls'))).toBe(false);
  } finally {
    restorePath?.();
    trustHome.restore();
    cleanupTempDir(root);
  }
  const closed = marks.filter((mark) => mark.closed);
  expect(closed.length).toBeGreaterThan(0);
  expect(
    closed.filter((mark) => mark.notice || mark.legend),
    closedFrame,
  ).toEqual([]);
});
