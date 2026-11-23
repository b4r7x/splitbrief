import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { writeConfig } from '#testing/helpers/config-io.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { clearReviewerSeat } from '../../core/config/accessors/active-runner.js';
import { configPath } from '../../core/config/load/document.js';
import { configStore } from './config.js';

it('review F2: refusing reviewer inheritance preserves the saved reviewer', async () => {
  await withTempDir('saved-reviewer-format', async (projectDir) => {
    const before = writeConfig(
      projectDir,
      makeConfig({
        planner: { kind: 'shell', command: 'node' },
        reviewer: { kind: 'shell', command: './review.sh' },
      }),
    );
    try {
      configStore.load(projectDir, { reviewer: { outputFormat: 'text' } });
      const { config } = configStore.get();
      if (!config) throw new Error('Expected a saved crew');
      expect(await configStore.save(clearReviewerSeat(config))).toMatchObject({ kind: 'failure' });
      expect(readFileSync(configPath(projectDir), 'utf8')).toBe(before);
    } finally {
      configStore.__testReset();
    }
  });
});
