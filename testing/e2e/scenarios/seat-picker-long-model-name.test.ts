import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { writeConfig } from '#testing/helpers/config-io.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { withBuiltCliTerminal } from '../helpers/built-cli-terminal.js';

const VIEWPORT = { cols: 105, rows: 40 };
const wait = { timeout: 10_000 };
const MODELS_VERBOSE = join(import.meta.dirname, '../../fixtures/kilo/models-verbose.txt');

/** The Nemotron Content Safety row of the Models column: its name and the chevron after it. */
const CONTENT_SAFETY_ROW = /│ [ ▌] (Nemotron 3\.5 Content Safety.*?) +▾ +│/u;

/** The whole name, or its leading words and an ellipsis. */
const WHOLE_OR_CUT_AT_A_WORD =
  /^(?:Nemotron 3\.5 Content Safety \(free\)|Nemotron(?: 3\.5(?: Content(?: Safety)?)?)?…)$/u;

it('draws a long model name beside its chevron whole or cut at a word, at 105 columns', async () => {
  await withTempDir('seat-picker-long-model-name', async (dir) => {
    const home = join(dir, 'home');
    const projectDir = join(dir, 'project');
    const binDir = join(dir, 'bin');
    const kiloData = join(home, '.local', 'share', 'kilo');
    mkdirSync(kiloData, { recursive: true });
    writeFileSync(join(kiloData, 'auth.json'), '{"github-copilot":{"type":"oauth"}}\n');
    mkdirSync(binDir);
    mkdirSync(join(projectDir, '.git', 'objects'), { recursive: true });
    mkdirSync(join(projectDir, '.git', 'refs', 'heads'), { recursive: true });
    writeFileSync(join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeConfig(
      projectDir,
      makeConfig({
        planner: { kind: 'cli', tool: 'kilo-code', model: 'github-copilot/gpt-5.5' },
        implementer: { kind: 'shell', command: '/usr/bin/true', model: 'fixture' },
        workflow: { isolation: 'none' },
      }),
    );
    writeFakeNodeCli(
      binDir,
      'kilo',
      `const args = process.argv.slice(2).join(' ');
if (args === '--version') console.log('7.0.49');
else if (args.startsWith('models --verbose')) process.stdout.write(require('node:fs').readFileSync(${JSON.stringify(MODELS_VERBOSE)}, 'utf8'));
else process.exit(1);`,
    );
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
        // Every tool is checked, Kilo is ready and its listing is drawn.
        const row = await until(() => {
          const shown = screen();
          expect(shown).toMatch(/Kilo Code CLI +7\.0\.49/u);
          expect(shown).not.toMatch(/Checking…|Unchecked/u);
          const found = CONTENT_SAFETY_ROW.exec(shown);
          expect(found).not.toBeNull();
          return found?.[1];
        }, wait);

        // Two panes: the Models column is narrower than the name and its chevron.
        expect(screen()).toMatch(/│ Tools +│ +│ Models +│/u);
        expect(row).toMatch(WHOLE_OR_CUT_AT_A_WORD);
      },
    );
  });
});
