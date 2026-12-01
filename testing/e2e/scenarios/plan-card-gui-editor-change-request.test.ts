import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { SPLITBRIEF_DIR } from '../../../src/core/paths.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { shellQuoteArg } from '../../../src/utils/shell-quote.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { ptyScreen } from '../helpers/pty-screen.js';
import {
  createStopContinueFixture,
  endImplementerHold,
  PLAN_ANSWER,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const VIEWPORT = { cols: 120, rows: 40 };
const NOTICE = 'plan.json open in cursor. Close the file to apply changes.';
const APPROVE_ROW = 'Approve plan and start the build';
const REVISED_SUMMARY = 'Add a standalone welcome helper plus the run marker constant beside it.';
const FIRST_PLAN = JSON.stringify(PLAN_ANSWER);
const REVISED_PLAN = JSON.stringify({
  result: { ...PLAN_ANSWER.result, summary: REVISED_SUMMARY },
});
let fixture: StopContinueFixture;
let environment: Readonly<Record<string, string>>;
let offlinePath: string;

beforeEach(async () => {
  // The default implementer holds until teardown releases it, so an approved plan keeps BUILD on screen.
  fixture = createStopContinueFixture(undefined, {
    isolation: 'none',
    // The first planner call plans; the change request plans again with a new summary.
    consult: (tmpDir) => {
      const calls = JSON.stringify(join(tmpDir, 'planner-calls'));
      return `() => {
  const count = fs.existsSync(${calls}) ? Number(fs.readFileSync(${calls}, 'utf8')) : 0;
  fs.writeFileSync(${calls}, String(count + 1));
  return count === 0 ? ${JSON.stringify(FIRST_PLAN)} : ${JSON.stringify(REVISED_PLAN)};
}`;
    },
  });
  const home = join(fixture.tmpDir, 'home');
  const bin = join(fixture.tmpDir, 'bin');
  mkdirSync(home);
  mkdirSync(bin);
  for (const tool of Object.values(CLI_TOOL_CATALOG)) {
    writeFakeNodeCli(bin, tool.command, 'process.exit(1);');
  }
  environment = safeChildEnvironment(home, [bin]);
  const initial = loadConfig(fixture.projectDir).config;
  const config = {
    ...initial,
    planner: { ...initial.planner, command: process.execPath },
    implementer: { ...initial.implementer, command: process.execPath },
    workflow: { ...initial.workflow, approve: 'plan' as const },
  };
  writeConfig(fixture.projectDir, config);
  await trustDeclaredRunners({
    projectDir: fixture.projectDir,
    config,
    pathEnv: environment.PATH ?? '',
    stateDir: join(home, SPLITBRIEF_DIR, 'trust'),
  });
  offlinePath = join(fixture.tmpDir, 'offline.mjs');
  writeFileSync(
    offlinePath,
    "globalThis.fetch = async () => { throw new Error('Network disabled in plan card E2E'); };\n",
  );
});

afterEach(async () => {
  await endImplementerHold(fixture);
  cleanupTempDir(fixture.tmpDir);
});

it.for([
  {
    label: 'a change request',
    draft: 'Call it a welcome helper',
    settled: (frame: string) => {
      expect(frame).toContain(REVISED_SUMMARY);
      expect(frame).toContain(APPROVE_ROW);
    },
  },
  {
    label: 'an approval',
    draft: 'approve',
    settled: (frame: string) => {
      expect(frame).not.toContain(APPROVE_ROW);
      expect(frame).toContain('Implementing');
    },
  },
])(
  'takes the close-the-file notice away when $label settles the plan card while the graphical editor stays open',
  async ({ draft, settled }, context) => {
    const guiBin = join(fixture.tmpDir, 'gui-bin');
    const startedPath = join(fixture.tmpDir, 'gui-editor-started');
    const exitedPath = join(fixture.tmpDir, 'gui-editor-exited');
    const releasePath = join(fixture.tmpDir, 'gui-editor-release');
    mkdirSync(guiBin);
    const cursor = writeFakeNodeCli(
      guiBin,
      'cursor',
      `const fs = require('node:fs');
process.on('exit', () => fs.writeFileSync(${JSON.stringify(exitedPath)}, ''));
fs.writeFileSync(${JSON.stringify(startedPath)}, '');
const timer = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(releasePath)})) {
    clearInterval(timer);
    process.exit(0);
  }
}, 20);
setTimeout(() => process.exit(4), 120000).unref();`,
    );
    environment = { ...environment, VISUAL: `${shellQuoteArg(cursor)} --wait` };

    const result = await runWithPtyChild(
      {
        requirement: process.env.SPLITBRIEF_REQUIRE_PTY === '1' ? 'required' : 'optional',
        argv: [
          '--import',
          'tsx',
          '--import',
          offlinePath,
          'src/cli.ts',
          'start',
          'smoke',
          '--allow-repo-runners',
          '--project',
          fixture.projectDir,
        ],
        spawnOptions: {
          name: 'xterm-256color',
          ...VIEWPORT,
          cwd: REPO_ROOT,
          env: { ...environment, XDG_STATE_HOME: fixture.stateHome },
        },
      },
      async (child) => {
        const display = ptyScreen(child, VIEWPORT);
        const { screen, until } = display;
        const exited = Promise.withResolvers<PtyExitEvent>();
        let didExit = false;
        const exitListener = child.onExit((event) => {
          didExit = true;
          exited.resolve(event);
        });
        try {
          await until(() => expect(screen()).toContain(APPROVE_ROW), { timeout: 30_000 });
          child.write('e');
          await until(() => expect(screen()).toContain('› e'), { timeout: 1_000 });
          child.write(PTY_SUBMIT_INPUT);
          await until(() => expect(screen()).toContain('"summary"'), { timeout: 10_000 });

          child.write('\x0f');
          await vi.waitFor(() => expect(existsSync(startedPath), screen()).toBe(true), {
            timeout: 10_000,
          });
          await until(
            () => {
              expect(screen()).toContain(NOTICE);
              expect(screen()).toContain(APPROVE_ROW);
            },
            { timeout: 1_000 },
          );

          child.write(draft);
          await until(() => expect(screen()).toContain(`› ${draft}`), { timeout: 1_000 });
          child.write(PTY_SUBMIT_INPUT);
          await until(() => settled(screen()), { timeout: 30_000 });

          expect(existsSync(exitedPath)).toBe(false);
          expect(screen()).not.toContain(NOTICE);
          writeFileSync(releasePath, 'close');
        } finally {
          try {
            if (!didExit) await terminatePtyProcessGroup(child, exited.promise);
          } finally {
            exitListener.dispose();
            display.dispose();
          }
        }
      },
    );
    if (result) context.skip(result.reason);
  },
);
