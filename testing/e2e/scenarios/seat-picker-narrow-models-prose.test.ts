import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { writeConfig } from '#testing/helpers/config-io.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { seedSignInFile } from '#testing/helpers/sign-in-home.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { withBuiltCliTerminal } from '../helpers/built-cli-terminal.js';

/** At 75 columns, with every tool ready, the picker draws two panes and a 28-cell Models row. */
const VIEWPORT = { cols: 75, rows: 40 };
const wait = { timeout: 10_000 };
const FIXTURES = join(import.meta.dirname, '../../fixtures');

/**
 * Each listed tool, signed in: its version, its sign-in status answer and its model listing.
 * OpenCode and Kilo read their sign-in files, and `agy models` answers only when signed in.
 */
const TOOLS: readonly {
  command: string;
  version: string;
  status?: readonly [args: string, stdout: string];
  listing?: readonly [args: string, path: string];
}[] = [
  {
    command: 'claude',
    version: `${CLI_TOOL_CATALOG['claude-code'].compatibility.testedVersion} (Claude Code)`,
    status: ['auth status', '{"loggedIn":true}'],
  },
  {
    command: 'codex',
    version: `codex-cli ${CLI_TOOL_CATALOG.codex.compatibility.testedVersion}`,
    status: ['login status', 'Logged in using ChatGPT'],
  },
  {
    command: 'opencode',
    version: CLI_TOOL_CATALOG.opencode.compatibility.testedVersion,
  },
  {
    command: 'kilo',
    version: '7.0.49',
  },
  {
    command: 'cursor-agent',
    version: CLI_TOOL_CATALOG.cursor.compatibility.testedVersion,
    status: ['status', 'Logged in as fixture@example.com'],
    listing: ['--list-models', join(FIXTURES, 'cursor/list-models-2026.09.18.txt')],
  },
  {
    command: 'cmd',
    version: CLI_TOOL_CATALOG['command-code'].compatibility.testedVersion,
    status: ['status --json --no-auto-update', '{"authenticated":true,"user":"fixture"}'],
    listing: [
      '--list-models --no-auto-update',
      join(FIXTURES, 'command-code/list-models-1.62.1.txt'),
    ],
  },
  {
    command: 'agy',
    version: CLI_TOOL_CATALOG.antigravity.compatibility.testedVersion,
    listing: ['models', join(FIXTURES, 'antigravity/models.txt')],
  },
];

/** The automatic row of the Models column, with its prose. */
const AUTO_ROW_WITH_PROSE = /│ [ ▌] auto +tool decides +/u;

// Antigravity signs in only on macOS. Elsewhere its row carries a status word, and the picker
// keeps one pane at this width.
it.runIf(process.platform === 'darwin')(
  'keeps the prose of the automatic model row in a 28-cell Models column of two panes',
  async () => {
    await withTempDir('seat-picker-narrow-models-prose', async (dir) => {
      const home = join(dir, 'home');
      const projectDir = join(dir, 'project');
      const binDir = join(dir, 'bin');
      mkdirSync(binDir, { recursive: true });
      for (const tool of ['codex', 'opencode', 'kilo-code', 'command-code'] as const) {
        seedSignInFile(home, tool);
      }
      mkdirSync(join(projectDir, '.git', 'objects'), { recursive: true });
      mkdirSync(join(projectDir, '.git', 'refs', 'heads'), { recursive: true });
      writeFileSync(join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      writeConfig(
        projectDir,
        makeConfig({
          planner: { kind: 'cli', tool: 'cursor', model: 'gpt-5.3-codex' },
          implementer: { kind: 'shell', command: '/usr/bin/true', model: 'fixture' },
          workflow: { isolation: 'none' },
        }),
      );
      for (const { command, version, status, listing } of TOOLS) {
        writeFakeNodeCli(
          binDir,
          command,
          `const { readFileSync } = require('node:fs');
const args = process.argv.slice(2).join(' ');
const status = ${JSON.stringify(status ?? null)};
const listing = ${JSON.stringify(listing ?? null)};
if (args.startsWith('--version')) console.log(${JSON.stringify(version)});
else if (status !== null && args === status[0]) console.log(status[1]);
else if (listing !== null && args === listing[0]) {
  // The capture's first two lines are the command it ran and its version.
  process.stdout.write(readFileSync(listing[1], 'utf8').split('\\n').slice(2).join('\\n'));
} else process.exit(1);`,
        );
      }
      const offline = join(dir, 'offline.mjs');
      writeFileSync(offline, 'globalThis.fetch = async () => { throw new Error("Offline"); };\n');

      await withBuiltCliTerminal(
        {
          viewport: VIEWPORT,
          requirement: 'required',
          argv: ['--import', offline, 'dist/cli.js', '--project', projectDir],
          env: { ...safeChildEnvironment(home, [binDir]), XDG_STATE_HOME: join(dir, 'state') },
        },
        async (child, screen, _buffer, until) => {
          const shows = (expected: string | RegExp, timeout = wait.timeout) =>
            until(() => expect(screen()).toMatch(expected), { timeout });
          await shows('Describe your feature', 30_000);
          child.write('/crew');
          await shows('▌ /crew  Who fills each seat');
          child.write('\r');
          await shows(/▌ PLAN\b/u);
          child.write('\r');
          await shows('PLAN · tool, model, effort');
          // Every tool is checked and ready, and the Cursor listing is drawn in the Models column.
          await until(() => {
            const shown = screen();
            expect(shown).not.toMatch(/Checking…|Unchecked|Unavailable|Needs sign-in|Unverified/u);
            expect(shown).toMatch(/│ Tools +│ +│ Models +│/u);
            expect(shown).toMatch(/…Fable 5\.1 +no ZDR/u);
          }, wait);

          // Two panes of 34 cells: the Models row is 28 cells wide.
          expect(screen()).toMatch(/╭─{32}╮ +╭─{32}╮/u);
          expect(screen()).toMatch(AUTO_ROW_WITH_PROSE);
        },
      );
    });
  },
);
