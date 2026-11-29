import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { configPath } from '../../../src/core/config/load/document.js';
import { cli, createStopContinueFixture } from '../helpers/stop-continue-fixture.js';

it('first start accepts a format on the reviewer with a prompt budget', async () => {
  const target = createStopContinueFixture(() => '', { builtCli: true });
  const restorePath = activateSafeCliShimPath(target.tmpDir);
  try {
    unlinkSync(configPath(target.projectDir));
    const offline = join(target.tmpDir, 'offline.mjs');
    writeFileSync(offline, "globalThis.fetch = async () => { throw new Error('offline'); };\n");
    vi.stubEnv('NODE_OPTIONS', `--import=${offline}`);
    const planner = join(target.tmpDir, 'planner.mjs');
    writeFileSync(
      planner,
      'for await (const chunk of process.stdin) void chunk;\nconsole.log(process.version);\n',
    );
    const run = await cli(
      target,
      [
        'start',
        'Example',
        '--planner-command',
        process.execPath,
        '--planner-args',
        planner,
        '--implementer-command',
        process.execPath,
        '--implementer-model',
        'fixture',
        '--reviewer-context-length',
        '65536',
        '--reviewer-output-format',
        'text',
      ],
      { json: true, timeoutMs: 60_000 },
    );
    expect(run.stdout, run.stderr).toContain('runners.reviewer.configured');
    expect(loadConfig(target.projectDir).config.reviewer).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    restorePath();
    cleanupTempDir(target.tmpDir);
  }
});
