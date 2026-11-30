import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { seedSignInFile } from '#testing/helpers/sign-in-home.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { forwardTerminalReplies } from '../helpers/terminal-replies.js';
import { ptyScreen } from '../helpers/pty-screen.js';

const CLAUDE_SEAT = { kind: 'cli', tool: 'claude-code', model: 'sonnet' } as const;

interface Screen {
  readonly until: ReturnType<typeof ptyScreen>['until'];
  readonly text: () => string;
  readonly write: (keys: string) => void;
  readonly shows: (expected: string | RegExp) => Promise<void>;
}

/** Opens the PLAN seat picker through `/crew` at one terminal size and hands the screen over. */
async function inPlanPicker(
  viewport: Readonly<{ cols: number; rows: number }>,
  check: (screen: Screen) => Promise<void>,
): Promise<string | undefined> {
  return withTempDir('seat-picker-keys-and-names', async (dir) => {
    const home = join(dir, 'home');
    const projectDir = join(dir, 'project');
    const binDir = join(dir, 'bin');
    mkdirSync(home);
    seedSignInFile(home, 'claude-code');
    mkdirSync(binDir);
    mkdirSync(join(projectDir, '.git', 'objects'), { recursive: true });
    mkdirSync(join(projectDir, '.git', 'refs', 'heads'), { recursive: true });
    writeFileSync(join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeConfig(
      projectDir,
      makeConfig({
        planner: CLAUDE_SEAT,
        implementer: CLAUDE_SEAT,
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
          ...viewport,
          cwd: resolve(import.meta.dirname, '../../..'),
          env: { ...safeChildEnvironment(home, [binDir]), XDG_STATE_HOME: join(dir, 'state') },
        },
      },
      async (child) => {
        const display = ptyScreen(child, viewport);
        const { screen: text } = display;
        const write = (keys: string) => child.write(keys);
        const shows = (expected: string | RegExp, timeout = 10_000) =>
          display.until(
            () =>
              typeof expected === 'string'
                ? expect(text()).toContain(expected)
                : expect(text()).toMatch(expected),
            { timeout },
          );
        const exited = Promise.withResolvers<PtyExitEvent>();
        const replies = forwardTerminalReplies(display.terminal, child);
        const exit = child.onExit((event) => {
          exited.resolve(event);
        });
        try {
          await shows('Describe your feature', 30_000);
          write('/crew');
          await shows('▌ /crew  Who fills each seat');
          write('\r');
          await shows(/▌ PLAN\b/);
          write('\r');
          await shows('PLAN · tool, model, effort');
          await check({ text, until: display.until, write, shows });
        } finally {
          try {
            await terminatePtyProcessGroup(child, exited.promise);
          } finally {
            exit.dispose();
            replies.dispose();
            display.dispose();
          }
        }
      },
    );
    return result?.reason;
  });
}

/** The key legend under the picker: the row that names the select keys. */
const legend = (text: string) => text.split('\n').find((line) => line.includes('↑↓ select')) ?? '';

describe('e2e: the seat picker names only the keys that act and cuts model names between words', () => {
  it('names the arrow that moves the focus from the column it is in, in two panes', async (context) => {
    const skipped = await inPlanPicker({ cols: 140, rows: 45 }, async (screen) => {
      // The picker opens on the seat's own model, in the Models column.
      await screen.shows('esc collapse');
      expect(legend(screen.text())).toContain('← tools');
      expect(legend(screen.text())).not.toContain('→');

      screen.write('\x1b[D');
      await screen.until(() => expect(legend(screen.text())).toContain('→ models'), {
        timeout: 1_000,
      });
      expect(legend(screen.text())).not.toContain('←');

      screen.write('\x1b[C');
      await screen.until(() => expect(legend(screen.text())).toContain('← tools'), {
        timeout: 1_000,
      });
    });
    if (skipped) context.skip(skipped);
  });

  it('names ⏎ models in the tool column of two panes, where Enter moves the focus to the models', async (context) => {
    const skipped = await inPlanPicker({ cols: 140, rows: 45 }, async (screen) => {
      await screen.shows('esc collapse');
      screen.write('\x1b[D');
      await screen.until(() => expect(legend(screen.text())).toContain('→ models'), {
        timeout: 1_000,
      });
      expect(legend(screen.text())).toContain('⏎ models');
      expect(legend(screen.text())).not.toContain('⏎ confirm');

      screen.write('\r');
      await screen.until(() => expect(legend(screen.text())).toContain('← tools'), {
        timeout: 1_000,
      });
      expect(screen.text()).toContain('PLAN · tool, model, effort');
    });
    if (skipped) context.skip(skipped);
  });

  it('cuts a model name only between words, at 60 columns', async (context) => {
    const skipped = await inPlanPicker({ cols: 60, rows: 18 }, async (screen) => {
      await screen.shows('Opus plans, Sonnet builds');
      const row =
        screen
          .text()
          .split('\n')
          .find((line) => line.includes('Opus plans, Sonnet builds')) ?? '';
      expect(row).toMatch(/Opus 5\.5 (?:Plan Mode|Plan…) +Opus plans, Sonnet builds/);
    });
    if (skipped) context.skip(skipped);
  });
});
