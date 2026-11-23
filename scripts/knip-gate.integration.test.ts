import { copyFileSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { runInvariantGates } from './check-invariants.js';
import { getInvariantGates } from './invariants/gates.js';

describe('Knip invariant', () => {
  const workerDir = 'src/engine/providers/models-dev';
  const knipBin = 'node_modules/.bin/knip';
  let root: string;

  function write(path: string, content: string): void {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }

  function runGate(): { failures: number; output: string } {
    const [gate] = getInvariantGates('18');
    if (gate === undefined) throw new Error('gate 18 is not registered');
    const cwd = `'${root.replaceAll("'", "'\\''")}'`;
    const lines: string[] = [];
    const failures = runInvariantGates(
      [
        {
          ...gate,
          command: `cd -- ${cwd} && export PATH="$PWD/node_modules/.bin:$PATH" && { ${gate.command}; }`,
        },
      ],
      undefined,
      (line = '') => lines.push(line),
    );
    return { failures, output: lines.join('\n') };
  }

  beforeEach(() => {
    root = createTempDir('splitbrief-knip-gate');
    mkdirSync(join(root, dirname(knipBin)), { recursive: true });
    symlinkSync(resolve(knipBin), join(root, knipBin));
    copyFileSync('knip.json', join(root, 'knip.json'));
    write(
      'package.json',
      '{"type":"module","scripts":{"dev":"tsx src/cli.ts"},"devDependencies":{"vitest":"*"}}\n',
    );
    write('src/cli.ts', "import { runtimeUsed } from './values.js'; console.log(runtimeUsed);\n");
    write('src/values.ts', 'export const runtimeUsed = 1; export const testOnlyExport = 2;\n');
    write(
      'src/values.test.ts',
      "import { testOnlyExport } from './values.js'; void testOnlyExport;\n",
    );
    write(
      'scripts/cli-conformance.ts',
      "import { devUsed } from './dev-values.js'; void devUsed;\n",
    );
    write('scripts/dev-values.ts', 'export const devUsed = 3;\n');
    return () => cleanupTempDir(root);
  });

  function useBothExportsFromCli(): void {
    write(
      'src/cli.ts',
      "import { runtimeUsed, testOnlyExport } from './values.js'; console.log(runtimeUsed, testOnlyExport);\n",
    );
  }

  it('gate 18 detects an export consumed only by a test', () => {
    write('src/test-support.ts', 'export const testSupport = 4;\n');
    write(
      'src/values.test.ts',
      "import { testOnlyExport } from './values.js'; import { testSupport } from './test-support.js'; void [testOnlyExport, testSupport];\n",
    );

    const result = runGate();

    expect(result.output).toContain('src/values.ts: testOnlyExport');
    expect(result.output).toContain('src/test-support.ts');
    expect(result.output).not.toContain('runtimeUsed');
    expect(result.failures).toBe(1);
  });

  it('production use clears the finding', () => {
    useBothExportsFromCli();

    const result = runGate();

    expect(result.output).toContain('0 (expected 0) PASS');
    expect(result.failures).toBe(0);
  });

  it('the dynamically loaded worker remains reachable', () => {
    write(
      'src/cli.ts',
      "import { runtimeUsed, testOnlyExport } from './values.js'; import { startWorker } from './engine/providers/models-dev/parse.js'; console.log(runtimeUsed, testOnlyExport, startWorker());\n",
    );
    write(
      `${workerDir}/parse.ts`,
      `import { Worker } from 'node:worker_threads';
export function startWorker() {
  const source = import.meta.url.endsWith('.ts');
  const workerUrl = source
    ? new URL('./parse-worker.ts', import.meta.url)
    : new URL('./parse-worker.js', import.meta.url);
  return new Worker(source ? \`import(\${JSON.stringify(workerUrl.href)})\` : workerUrl, { eval: source });
}
`,
    );
    write(
      `${workerDir}/parse-worker.ts`,
      "import { parentPort } from 'node:worker_threads'; parentPort?.postMessage(1);\n",
    );

    const result = runGate();

    expect(result.output).toContain('0 (expected 0) PASS');
    expect(result.failures).toBe(0);
  });

  it('development tooling still has its own graph', () => {
    useBothExportsFromCli();
    write('scripts/dev-values.ts', 'export const devUsed = 3; export const unusedDevExport = 4;\n');

    const result = runGate();

    expect(result.output).toContain('scripts/dev-values.ts: unusedDevExport');
    expect(result.output).not.toContain('scripts/dev-values.ts: devUsed');
    expect(result.failures).toBe(1);
  });

  it('configuration or executable failure fails the gate', () => {
    useBothExportsFromCli();
    write('knip.json', '{');

    const malformed = runGate();

    expect(malformed.output).toMatch(/command failed:.+knip\.json/i);
    expect(malformed.failures).toBe(1);

    copyFileSync('knip.json', join(root, 'knip.json'));
    unlinkSync(join(root, knipBin));
    writeFileSync(join(root, knipBin), '#!/bin/sh\nexit 2\n', { mode: 0o755 });

    const crashed = runGate();

    expect(crashed.output).toContain('command failed: command exited with 2');
    expect(crashed.failures).toBe(1);
  });
});
