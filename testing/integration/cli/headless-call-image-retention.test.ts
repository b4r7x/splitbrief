import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { expect, it } from 'vitest';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { makeWorkflowState, RUN_CREW } from '#testing/helpers/factories/workflow-state.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { cli, createStopContinueFixture } from '../../e2e/helpers/stop-continue-fixture.js';

it('reclaims a previous owner’s unused call copy after headless End run', async () => {
  const home = useTrustHome('headless-copy-retention');
  const fixture = createStopContinueFixture(() => '');
  const projectDir = realpathSync(fixture.projectDir);
  const sessionId = 'headless-copy-retention';
  try {
    saveState(
      { projectDir, sessionId },
      makeWorkflowState({ ...RUN_CREW, phase: 'implementing', awaitingContinue: true }),
    );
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
        projectDir,
      ],
      { encoding: 'utf8' },
    );
    expect(existsSync(path), path).toBe(true);

    const result = await cli(fixture, ['continue', sessionId, '--action', 'end-run']);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Run ${sessionId} closed.`);
    expect(existsSync(path), path).toBe(false);
  } finally {
    home.restore();
    cleanupTempDir(fixture.tmpDir);
  }
}, 120_000);
