import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { expect, it } from 'vitest';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import {
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
} from '../../e2e/helpers/stop-continue-fixture.js';

it('review F1: the next clean headless run reclaims a previous owner’s unused call copy', async () => {
  const home = useTrustHome('headless-copy-retention');
  const fixture = createStopContinueFixture(
    () => `
    import { mkdirSync, writeFileSync } from 'node:fs';
    for await (const chunk of process.stdin) void chunk;
    mkdirSync('src', { recursive: true });
    writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
    writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
  `,
    { isolation: 'none' },
  );
  try {
    const path = execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
      import { registerClipboardProject } from './src/core/attachments/clipboard-retention.ts';
      import { storeCallImage } from './src/core/attachments/clipboard-image.ts';
      await registerClipboardProject(process.argv[1]);
      const image = { id: 'layout', kind: 'image', path: 'layout.png', mimeType: 'image/png', sizeBytes: 5 };
      process.stdout.write(await storeCallImage(image, Buffer.from('image')));
    `,
        realpathSync(fixture.projectDir),
      ],
      { encoding: 'utf8' },
    );
    const result = await cli(fixture, ['start', 'smoke']);
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    expect(existsSync(path), path).toBe(false);
  } finally {
    home.restore();
    cleanupTempDir(fixture.tmpDir);
  }
}, 120_000);
