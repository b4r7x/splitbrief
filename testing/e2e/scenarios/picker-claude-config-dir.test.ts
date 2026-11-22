import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { moveCursorTo } from '../helpers/move-cursor.js';
import { forwardTerminalReplies } from '../helpers/terminal-replies.js';
import { wholeFrames } from '../helpers/whole-frames.js';

const VIEWPORT = { cols: 140, rows: 45 };
const OVERRIDE_MODEL = { value: 'claude-override-canary', label: 'Override Canary' };
const HOME_MODEL = { value: 'claude-home-decoy', label: 'Home Decoy' };
const CLAUDE_SEAT = { kind: 'cli', tool: 'claude-code', model: 'sonnet' } as const;

function writeAccount(directory: string, model: { value: string; label: string }): void {
  writeFileSync(
    join(directory, '.claude.json'),
    JSON.stringify({ additionalModelOptionsCache: [model] }),
  );
}

describe('e2e: Claude account models in Crew', () => {
  it.for([
    { seat: 'PLAN', title: 'PLAN', row: /▌ PLAN\b/ },
    { seat: 'BUILD', title: 'BUILD', row: /▌ BUILD\b/ },
    { seat: 'explicit REVIEW', title: 'REVIEW', row: /▌ REVIEW\b/ },
    { seat: 'fallback', title: 'BUILD fallback', row: /▌ BUILD +Claude Code/ },
    { seat: 'inherited REVIEW', title: 'REVIEW', row: /▌ REVIEW += PLAN/ },
    { seat: 'PLAN without an account file', title: 'PLAN', row: /▌ PLAN\b/ },
  ] as const)(
    'opens the Claude $seat picker with the configured account',
    async (route, context) => {
      await withTempDir('picker-claude-config-dir', async (dir) => {
        const home = join(dir, 'home');
        const claudeConfig = join(dir, 'claude-config');
        const projectDir = join(dir, 'project');
        const binDir = join(dir, 'bin');
        mkdirSync(home);
        mkdirSync(claudeConfig);
        mkdirSync(binDir);
        mkdirSync(join(projectDir, '.git', 'objects'), { recursive: true });
        mkdirSync(join(projectDir, '.git', 'refs', 'heads'), { recursive: true });
        writeFileSync(join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
        writeAccount(home, HOME_MODEL);
        const missingAccount = route.seat === 'PLAN without an account file';
        if (!missingAccount) writeAccount(claudeConfig, OVERRIDE_MODEL);
        writeFileSync(join(claudeConfig, '.credentials.json'), '{"session":"fixture"}\n');
        writeConfig(
          projectDir,
          makeConfig({
            planner: CLAUDE_SEAT,
            implementer:
              route.seat === 'fallback'
                ? { kind: 'cli', tool: 'codex', fallback: { tool: 'claude-code', model: 'sonnet' } }
                : CLAUDE_SEAT,
            ...(route.seat === 'explicit REVIEW' ? { reviewer: CLAUDE_SEAT } : {}),
            workflow: { isolation: 'none' },
          }),
        );
        writeFakeNodeCli(
          binDir,
          'claude',
          `const args = process.argv.slice(2).join(' ');
if (args === '--version') console.log(${JSON.stringify(`claude ${CLI_TOOL_CATALOG['claude-code'].compatibility.testedVersion}`)});
else if (args === 'auth status') console.log('{"loggedIn":true}');
else process.exit(1);`,
        );
        const offline = join(dir, 'offline.mjs');
        writeFileSync(offline, 'globalThis.fetch = async () => { throw new Error("Offline"); };\n');

        const result = await runWithPtyChild(
          {
            requirement: process.env.SPLITBRIEF_REQUIRE_PTY === '1' ? 'required' : 'optional',
            argv: ['--import', offline, 'dist/cli.js', '--project', projectDir],
            spawnOptions: {
              name: 'xterm-256color',
              ...VIEWPORT,
              cwd: resolve(import.meta.dirname, '../../..'),
              env: {
                ...safeChildEnvironment(home, [binDir]),
                CLAUDE_CONFIG_DIR: claudeConfig,
                XDG_STATE_HOME: join(dir, 'state'),
              },
            },
          },
          async (child) => {
            const terminal = new XtermHeadless.Terminal({
              ...VIEWPORT,
              allowProposedApi: true,
              logLevel: 'off',
            });
            const text = () =>
              Array.from(
                { length: VIEWPORT.rows },
                (_, row) =>
                  terminal.buffer.active
                    .getLine(terminal.buffer.active.viewportY + row)
                    ?.translateToString(true) ?? '',
              ).join('\n');
            const write = (keys: string) => child.write(keys);
            const shows = (expected: string | RegExp, timeout = 10_000) =>
              vi.waitFor(
                () =>
                  typeof expected === 'string'
                    ? expect(text()).toContain(expected)
                    : expect(text()).toMatch(expected),
                { timeout },
              );
            const exited = Promise.withResolvers<PtyExitEvent>();
            const frames = wholeFrames((data) => terminal.write(data));
            const replies = forwardTerminalReplies(terminal, child);
            const data = child.onData(frames.feed);
            const exit = child.onExit((event) => {
              frames.flush();
              exited.resolve(event);
            });
            const openPicker = async () => {
              await moveCursorTo(text, write, '\x1b[B', route.row);
              write('\r');
              await shows(`${route.title} · tool, model, effort`);
            };
            try {
              await shows('Describe your feature', 30_000);
              write('/crew');
              await shows('▌ /crew  Who fills each seat');
              write('\r');
              await shows(/▌ PLAN\b/);
              await openPicker();
              if (route.seat === 'inherited REVIEW') {
                await shows(/▌ = PLAN/);
                write('claude');
                await shows(/▌ Claude Code CLI/);
              }
              await shows('│ Models');
              await shows(/Sonnet [\d.]+/);
              const picker = text();
              if (missingAccount) {
                expect(picker).not.toContain(OVERRIDE_MODEL.label);
              } else {
                expect(picker).toContain(OVERRIDE_MODEL.label);
              }
              expect(picker).not.toContain(HOME_MODEL.label);
              if (missingAccount) return;
              if (route.seat === 'inherited REVIEW') {
                expect(loadConfig(projectDir).config.reviewer).toBeUndefined();
                return;
              }

              write('\x1b[C');
              await shows(/│ +│ ▌/);
              write(OVERRIDE_MODEL.label);
              await shows(/▌ Override Canary/);
              write('\r');
              await shows(/▌.*─ effort +auto/);
              write('\r');
              await shows(`Saved ${route.title} ·`);
              await openPicker();
              await shows(/Override Canary[^\n]*✓/);
              const { planner, implementer, reviewer } = loadConfig(projectDir).config;
              const saved =
                route.seat === 'PLAN'
                  ? planner
                  : route.seat === 'BUILD'
                    ? implementer
                    : route.seat === 'fallback'
                      ? implementer.fallback
                      : reviewer;
              expect(saved).toMatchObject({ tool: 'claude-code', model: OVERRIDE_MODEL.value });
            } finally {
              try {
                await terminatePtyProcessGroup(child, exited.promise);
              } finally {
                data.dispose();
                exit.dispose();
                replies.dispose();
                terminal.dispose();
              }
            }
          },
        );
        if (result) context.skip(result.reason);
      });
    },
  );
});
