import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { seedSignInFile } from '#testing/helpers/sign-in-home.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { TUI_SHOTS_PNG } from '#testing/helpers/tui-shots-renders.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import {
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  PLAN_ANSWER,
} from '../helpers/stop-continue-fixture.js';

it('removes the Command Code review screenshot copy after a force-quit and a later clean exit', async () => {
  const renderCheck = { id: 'T001-R1', kind: 'render', value: 'greet-card' };
  const plan = {
    result: {
      ...PLAN_ANSWER.result,
      criteria: PLAN_ANSWER.result.criteria.map((c) => ({
        ...c,
        checkIds: [...c.checkIds, renderCheck.id],
      })),
      tasks: PLAN_ANSWER.result.tasks.map((task) => ({
        ...task,
        checks: [...task.checks, renderCheck],
      })),
    },
  };
  const fixture = createStopContinueFixture(
    () => `import { mkdirSync, writeFileSync } from 'node:fs';
      for await (const chunk of process.stdin) void chunk;
      mkdirSync('src', { recursive: true });
      writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
      writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});`,
    { isolation: 'worktree', consult: () => `() => ${JSON.stringify(JSON.stringify(plan))}` },
  );
  const home = useTrustHome('interrupted-review-render');
  const bin = join(fixture.tmpDir, 'bin');
  mkdirSync(bin);
  const restorePath = activateSafeCliShimPath(bin);
  try {
    const opened = join(fixture.tmpDir, 'opened');
    const original = join(fixture.tmpDir, 'original');
    const render = join(fixture.tmpDir, 'render.mjs');
    writeFileSync(join(fixture.projectDir, '.git', 'info', 'exclude'), '.test-artifacts/\n');
    writeFileSync(
      render,
      `import { mkdirSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const out = process.argv[3];
      mkdirSync(out, { recursive: true });
      const path = join(out, 'frame.png');
      writeFileSync(path, Buffer.from('${TUI_SHOTS_PNG.toString('base64')}', 'base64'));
      writeFileSync(${JSON.stringify(original)}, path);`,
    );
    seedSignInFile(home.home, 'command-code');
    writeFakeNodeCli(
      bin,
      'cmd',
      `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('${CLI_TOOL_CATALOG['command-code'].compatibility.testedVersion}'); process.exit(0); }
      if (args.includes('status')) { console.log('{"authenticated":true,"user":"fixture"}'); process.exit(0); }
      if (args.includes('--list-models')) { console.log('auto - Auto'); process.exit(0); }
      const [path] = JSON.parse(fs.readFileSync(0, 'utf8').split('\\nAttached image paths\\n')[1]);
      if (fs.readFileSync(path).toString('base64') !== '${TUI_SHOTS_PNG.toString('base64')}') throw Error('Invalid render');
      fs.writeFileSync(${JSON.stringify(opened + '.tmp')}, path);
      fs.renameSync(${JSON.stringify(opened + '.tmp')}, ${JSON.stringify(opened)});
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);`,
    );
    const config = loadConfig(fixture.projectDir).config;
    writeConfig(fixture.projectDir, {
      ...config,
      reviewer: { kind: 'cli', tool: 'command-code' },
      validation: { ...config.validation, render: `node ${render} {id} {out}` },
    });
    await trustDeclaredRunners({
      projectDir: fixture.projectDir,
      config: loadConfig(fixture.projectDir).config,
      pathEnv: process.env.PATH ?? '',
    });
    const options = {
      stateHome: fixture.stateHome,
      reapProjectDir: fixture.projectDir,
      timeoutMs: 60_000,
    };
    const controller = new AbortController();
    const run = spawnCli({
      ...options,
      args: [
        'dist/cli.js',
        'start',
        'smoke',
        '--plain',
        '--allow-repo-runners',
        '--project',
        fixture.projectDir,
      ],
      signal: controller.signal,
    });
    try {
      await Promise.race([
        expect.poll(() => existsSync(opened), { timeout: 55_000 }).toBe(true),
        run.then((result) => {
          throw Error(result.stderr + result.stdout);
        }),
      ]);
    } finally {
      controller.abort();
      await run;
    }
    const next = await spawnCli({
      ...options,
      args: [
        'dist/cli.js',
        'spec',
        'next plan',
        '--allow-repo-runners',
        '--project',
        fixture.projectDir,
      ],
    });
    expect(next.exitCode, next.stderr + next.stdout).toBe(0);
    expect(next.stdout).toContain('Planning complete.');
    const renderPath = readFileSync(original, 'utf8');
    expect(readFileSync(renderPath)).toEqual(TUI_SHOTS_PNG);
    const delivered = readFileSync(opened, 'utf8');
    if (delivered !== renderPath) expect(existsSync(delivered), delivered).toBe(false);
  } finally {
    restorePath();
    home.restore();
    cleanupTempDir(fixture.tmpDir);
  }
});
