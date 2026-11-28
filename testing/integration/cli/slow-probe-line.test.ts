import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { hermeticPath } from '#testing/helpers/compatible-cli-shim.js';
import { writeConfigYaml } from '#testing/helpers/config-io.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { writeTimersAtMarkerPreload } from '#testing/helpers/timers-at-marker.js';
import { SLOW_PROBE_AFTER_MS } from '../../../src/core/discovery/probe-activity.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

describe('the slow tool check line', () => {
  it('doctor --json writes the line on stderr and keeps one JSON object on stdout', async () => {
    await withTempDir('slow-probe-line', async (dir) => {
      const projectDir = join(dir, 'project');
      const home = join(dir, 'home');
      const bin = join(dir, 'bin');
      const started = join(dir, 'version-started');
      const release = join(dir, 'release-version');
      for (const path of [projectDir, home, bin]) mkdirSync(path);
      writeConfigYaml(projectDir, {
        planner: { kind: 'cli', tool: 'claude-code' },
        implementer: { kind: 'shell', command: 'unused-implementer', model: 'fixture' },
      });
      writeFakeNodeCli(
        bin,
        'claude',
        [
          "const { existsSync, writeFileSync } = require('node:fs');",
          "const args = process.argv.slice(2).join(' ');",
          "if (args === 'auth status') { process.stdout.write('Logged in\\n'); process.exit(0); }",
          "if (args !== '--version') process.exit(1);",
          `writeFileSync(${JSON.stringify(started)}, '');`,
          'const poll = setInterval(() => {',
          `  if (!existsSync(${JSON.stringify(release)})) return;`,
          '  clearInterval(poll);',
          `  process.stdout.write(${JSON.stringify(`Claude Code ${CLI_TOOL_CATALOG['claude-code'].compatibility.testedVersion}\n`)});`,
          '}, 10);',
        ].join('\n'),
      );
      // The CLI's slow-check delay ends once the version check runs.
      const clock = writeTimersAtMarkerPreload(dir, {
        delayMs: SLOW_PROBE_AFTER_MS,
        marker: started,
      });

      const child = spawn(
        process.execPath,
        [
          '--import',
          'tsx',
          '--import',
          clock,
          'src/cli.ts',
          'doctor',
          '--json',
          '--project',
          projectDir,
        ],
        {
          cwd: repoRoot,
          env: {
            PATH: hermeticPath([bin]),
            HOME: home,
            XDG_CONFIG_HOME: join(home, 'config'),
            XDG_CACHE_HOME: join(home, 'cache'),
            XDG_DATA_HOME: join(home, 'data'),
            NODE_NO_WARNINGS: '1',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk);
      });
      const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
      const line = 'Checking tools · Claude Code CLI version 10s\n';
      const lineWritten = new Promise<void>((resolve) => {
        child.stderr.on('data', () => {
          if (stderr.includes(line)) resolve();
        });
      });
      await Promise.race([lineWritten, exited]);
      // The version check answers after its slow line, or after a CLI that stopped without it.
      writeFileSync(release, 'release');
      await exited;

      expect(stderr).toContain(line);
      expect(stdout).not.toContain('Checking tools');
      const report: unknown = JSON.parse(stdout);
      expect(typeof report).toBe('object');
    });
  });
});
