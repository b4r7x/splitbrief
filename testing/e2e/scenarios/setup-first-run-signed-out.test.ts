import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { ptyScreen } from '../helpers/pty-screen.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';

const VIEWPORT = { cols: 60, rows: 18 };
const LIST_ENDS = ['PLAN', 'BUILD', 'REVIEW', 'Continue'];

it('shows the 3 seats and Continue on a first run with a signed-out tool in a 60x18 terminal', async (context) => {
  await withTempDir('setup-first-run-signed-out', async (dir) => {
    const home = join(dir, 'home');
    const projectDir = join(dir, 'project');
    const binDir = join(dir, 'bin');
    mkdirSync(home);
    mkdirSync(binDir);
    mkdirSync(join(projectDir, '.git', 'objects'), { recursive: true });
    mkdirSync(join(projectDir, '.git', 'refs', 'heads'), { recursive: true });
    writeFileSync(join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    // Claude Code is installed and not signed in; no other tool is installed.
    writeFakeNodeCli(
      binDir,
      'claude',
      `const args = process.argv.slice(2);
if (args[0] === '--version') console.log('claude ${CLI_TOOL_CATALOG['claude-code'].compatibility.testedVersion}');
else if (args[0] === 'auth') console.log(JSON.stringify({ loggedIn: false }));
else process.exitCode = 1;`,
    );
    const offlinePath = join(dir, 'offline.mjs');
    writeFileSync(
      offlinePath,
      "globalThis.fetch = async () => { throw new Error('Offline first-run E2E'); };\n",
    );
    const restorePath = activateSafeCliShimPath(binDir);
    let environment: Readonly<Record<string, string>>;
    try {
      environment = safeChildEnvironment(home, [binDir]);
    } finally {
      restorePath();
    }

    const result = await runWithPtyChild(
      {
        requirement: process.env.SPLITBRIEF_REQUIRE_PTY === '1' ? 'required' : 'optional',
        argv: ['--import', offlinePath, 'dist/cli.js', '--project', projectDir],
        spawnOptions: {
          name: 'xterm-256color',
          ...VIEWPORT,
          cwd: fileURLToPath(new URL('../../../', import.meta.url)),
          env: { ...environment, XDG_STATE_HOME: join(dir, 'state') },
        },
      },
      async (child) => {
        const display = ptyScreen(child, VIEWPORT);
        const exited = Promise.withResolvers<PtyExitEvent>();
        let didExit = false;
        const exitListener = child.onExit((event) => {
          didExit = true;
          exited.resolve(event);
        });
        try {
          const rows = await display.until(
            () => {
              const shown = display.screen().split('\n');
              expect(shown.join('\n')).toContain('Sign in to Claude Code CLI');
              expect(
                LIST_ENDS.filter(
                  (word) => !shown.some((row) => new RegExp(`│ +▌? *${word} `, 'u').test(row)),
                ),
              ).toEqual([]);
              return shown;
            },
            { timeout: 60_000 },
          );

          expect(rows.join('\n')).toContain('Set up your crew');
          expect(rows.some((row) => row.includes('↓ more'))).toBe(false);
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
  });
});
