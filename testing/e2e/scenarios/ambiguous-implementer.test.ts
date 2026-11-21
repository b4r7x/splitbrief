import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { writeFakeCli } from '#testing/helpers/command-shim.js';
import { writeConfigYamlText } from '#testing/helpers/config-io.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { configPath } from '../../../src/core/config/load/document.js';
import { safeChildEnvironment } from '../../integration/cli/pty/run.js';

const CLI = resolve(import.meta.dirname, '../../../dist/cli.js');
const CONFIG = 'version: 3\nimplementer:\n  model: saved-model\n';
const MESSAGE =
  'Configuration errors in .splitbrief/config.yaml:\n' +
  '  implementer.kind: For CLI, set kind: cli and tool: <id>. ' +
  'For API, follow the minimal custom endpoint example under kind: api in docs/CONFIGURATION.md. ' +
  'Put its fields under implementer. Remove the implementer block to use the default.';

describe('e2e: ambiguous implementer config', () => {
  it.each(['plain', 'json'])('reports a config error before readiness under --%s', async (mode) => {
    await withTempDir('e2e-ambiguous-implementer', async (projectDir) => {
      writeConfigYamlText(projectDir, CONFIG);
      const bin = join(projectDir, 'bin');
      mkdirSync(bin);
      writeFakeCli(
        bin,
        'git',
        `case "$*" in
  'rev-parse --show-toplevel') pwd -P ;;
  'rev-parse --is-inside-work-tree') printf 'true\\n' ;;
  *) exit 1 ;;
esac`,
      );
      const calls = join(projectDir, 'tool-calls');
      writeFakeCli(bin, 'claude', 'printf "%s\\n" "$*" >> ./tool-calls\nexit 1\n');
      const preload = join(projectDir, 'offline.mjs');
      writeFileSync(
        preload,
        `import { appendFileSync } from 'node:fs';
const fetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.protocol === 'data:') return fetch(input, init);
  appendFileSync(${JSON.stringify(calls)}, url.href + '\\n');
  throw new Error('Network disabled in replay');
};
`,
      );

      const run = await new Promise<{
        exitCode: number | string | null;
        stdout: string;
        stderr: string;
      }>((resolveRun) => {
        execFile(
          process.execPath,
          ['--import', pathToFileURL(preload).href, CLI, 'start', `--${mode}`, 'Add a greeting'],
          { cwd: projectDir, env: safeChildEnvironment(projectDir, [bin]), timeout: 15_000 },
          (error, stdout, stderr) => resolveRun({ exitCode: error?.code ?? null, stdout, stderr }),
        );
      });

      expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(1);
      if (mode === 'plain') {
        expect(stripAnsiStyles(run.stderr)).toContain(`Error: ${MESSAGE}`);
        expect(run.stdout).toBe('');
      } else {
        expect(run.stdout.trim(), run.stderr).toBe(
          JSON.stringify({ type: 'error', message: MESSAGE }),
        );
      }
      expect(existsSync(calls)).toBe(false);
      expect(readFileSync(configPath(projectDir), 'utf8')).toBe(CONFIG);
    });
  });
});
