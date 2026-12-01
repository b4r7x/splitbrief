import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { cliDetectionState } from '../../../src/core/readiness/cli-remediation.js';
import { detectAvailableCliTools } from '../../../src/engine/detection/detect.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { rememberDetectedTools } from '#testing/helpers/factories/detection.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import type { PtyExitEvent, PtyProcess } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { ptyScreen } from '../helpers/pty-screen.js';
import {
  createStopContinueFixture,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

let fixture: StopContinueFixture;

beforeEach(() => {
  fixture = createStopContinueFixture(undefined, { isolation: 'none' });
});

afterEach(() => {
  cleanupTempDir(fixture.tmpDir);
});

const KEPT = 9;

const block = (name: string) =>
  `${name} line one\n${name} line two\n${name} line three\n${name} line four`;

// The draft in the composer box, its rows joined and its spaces dropped: the box wraps a long
// draft over several rows.
function boxText(screen: string): string {
  const rows = screen.split('\n');
  const top = rows.findIndex((row) => row.includes('›'));
  const text: string[] = [];
  for (const row of rows.slice(top)) {
    if (row.includes('╰')) break;
    text.push(row.slice(row.indexOf('│') + 1, row.lastIndexOf('│')));
  }
  return text.join('').replace('›', '').replace(/\s/g, '');
}

// Home with `left right ` and nine folded pastes after it, the caret back at `left |right `.
async function onHome(
  drive: (
    child: PtyProcess,
    display: ReturnType<typeof ptyScreen>,
    files: { readStarted: string; release: string },
  ) => Promise<void>,
) {
  const home = join(fixture.tmpDir, 'home');
  const bin = join(fixture.tmpDir, 'bin');
  const readStarted = join(fixture.tmpDir, 'clipboard-read-started');
  const release = join(fixture.tmpDir, 'clipboard-release');
  const preload = join(fixture.tmpDir, 'clipboard.mjs');
  mkdirSync(home);
  mkdirSync(bin);
  // The clipboard read of the first paste after the nine kept ones holds until the scenario
  // releases it, so a paste made after it queues behind it. Every read finds text, not an image.
  writeFileSync(
    preload,
    `
import cp from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
globalThis.fetch = async () => { throw new Error('Network disabled in paste E2E'); };
Object.defineProperty(process, 'platform', { value: 'darwin' });
const exec = cp.execFile;
let reads = 0;
cp.execFile = function(file, args, options, callback) {
  if (file !== '/usr/bin/osascript') return exec(file, args, options, callback);
  reads += 1;
  const held = reads === ${KEPT + 1};
  const stdin = new PassThrough();
  stdin.resume();
  stdin.on('finish', () => {
    if (!held) return callback(null, 'no-image', '');
    writeFileSync(${JSON.stringify(readStarted)}, '');
    const timer = setInterval(() => {
      if (!existsSync(${JSON.stringify(release)})) return;
      clearInterval(timer);
      callback(null, 'no-image', '');
    }, 10);
  });
  return { stdin };
};
syncBuiltinESMExports();
`,
  );
  for (const tool of Object.values(CLI_TOOL_CATALOG)) {
    writeFakeNodeCli(bin, tool.command, 'process.exit(1);');
  }
  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(join(home, '.codex', 'auth.json'), '{"fixture":true}\n');
  writeFakeNodeCli(
    bin,
    'codex',
    `
const argv = process.argv.slice(2);
if (argv[0] === '--version') {
  console.log('codex ${CLI_TOOL_CATALOG.codex.compatibility.testedVersion}');
  process.exit(0);
}
if (argv[0] === 'login' && argv[1] === 'status') {
  console.log('Logged in using ChatGPT');
  process.exit(0);
}
process.exit(1);
`,
  );
  const config = loadConfig(fixture.projectDir).config;
  const runner = {
    kind: 'cli',
    tool: 'codex',
    model: 'gpt-5-codex',
    contextLength: 200_000,
  } as const;
  writeConfig(fixture.projectDir, {
    ...config,
    planner: runner,
    implementer: runner,
    reviewer: 'none',
  });
  const environment = safeChildEnvironment(home, [bin]);
  const restorePath = activateSafeCliShimPath(bin);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  try {
    const tools = await detectAvailableCliTools({
      projectDir: fixture.projectDir,
      tools: ['codex'],
    });
    expect(tools.map(cliDetectionState)).toEqual(['ready']);
    await rememberDetectedTools(fixture.projectDir, tools);
  } finally {
    vi.unstubAllEnvs();
    restorePath();
  }

  const viewport = { cols: 120, rows: 30 };
  return runWithPtyChild(
    {
      requirement: process.env.SPLITBRIEF_REQUIRE_PTY === '1' ? 'required' : 'optional',
      argv: ['--import', preload, 'dist/cli.js', '--project', fixture.projectDir],
      spawnOptions: {
        name: 'xterm-256color',
        ...viewport,
        cwd: fileURLToPath(new URL('../../../', import.meta.url)),
        env: { ...environment, XDG_STATE_HOME: fixture.stateHome },
      },
    },
    async (child) => {
      const exited = Promise.withResolvers<PtyExitEvent>();
      const exit = child.onExit((event) => exited.resolve(event));
      const display = ptyScreen(child, viewport);
      const { screen, until } = display;
      try {
        await until(() => expect(screen()).toContain('Describe your feature'), { timeout: 20_000 });
        child.write('left right ');
        await until(() => expect(screen()).toContain('left right'), { timeout: 5_000 });
        for (let index = 1; index <= KEPT; index += 1) {
          child.write(`\x1b[200~${block(`kept ${index}`)}\x1b[201~`);
          await until(() => expect(boxText(screen())).toContain(`[Pasted#${index}+4lines]`), {
            timeout: 5_000,
          });
        }
        // One key steps over each marker, then over `right `.
        child.write('\x1b[D'.repeat(KEPT + 'right '.length));
        await drive(child, display, { readStarted, release });
      } finally {
        await terminatePtyProcessGroup(child, exited.promise);
        exit.dispose();
        display.dispose();
      }
    },
  );
}

it('a second text paste made while the first one waits lands right after it, in front of nine folded pastes', async (context) => {
  const skipped = await onHome(async (child, { screen, until }, { readStarted, release }) => {
    child.write(`\x1b[200~${block('first')}\x1b[201~\x1b[200~${block('second')}\x1b[201~`);
    // A key typed after both pastes shows only once the box has read them, so both wait on
    // the held clipboard read. The key goes in at the caret, behind the place of the pastes.
    child.write('X');
    await until(() => expect(boxText(screen())).toContain('leftXright'), { timeout: 5_000 });
    await vi.waitFor(() => expect(existsSync(readStarted)).toBe(true), { timeout: 5_000 });
    writeFileSync(release, '');
    await until(() => expect(boxText(screen())).toContain('[Pasted#11+4lines]'), {
      timeout: 5_000,
    });

    expect(boxText(screen())).toContain(
      'left[Pasted#1+4lines][Pasted#2+4lines]Xright[Pasted#3+4lines]',
    );
  });
  if (skipped) context.skip(skipped.reason);
});

it('a key typed after four lines pasted in front of nine folded pastes lands right after the paste', async (context) => {
  const skipped = await onHome(async (child, { screen, until }, { readStarted, release }) => {
    child.write(`\x1b[200~${block('first')}\x1b[201~`);
    await vi.waitFor(() => expect(existsSync(readStarted)).toBe(true), { timeout: 5_000 });
    writeFileSync(release, '');
    await until(() => expect(boxText(screen())).toContain('[Pasted#10+4lines]'), {
      timeout: 5_000,
    });
    child.write('X');
    await until(() => expect(boxText(screen())).toContain('X'), { timeout: 5_000 });

    expect(boxText(screen())).toContain('left[Pasted#1+4lines]Xright[Pasted#2+4lines]');
  });
  if (skipped) context.skip(skipped.reason);
});
