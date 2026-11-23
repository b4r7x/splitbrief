import { expect, it } from 'vitest';
import { writeConfig } from '#testing/helpers/config-io.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { clearReviewerSeat } from '../../core/config/accessors/active-runner.js';
import { loadConfig } from '../../core/config/load/io.js';
import { configStore } from './config.js';

it('review F2: a picked REVIEW CLI tool saves while a reviewer model flag gives REVIEW its own runner', async () => {
  await withTempDir('reviewer-pick-other-cli', async (projectDir) => {
    writeConfig(
      projectDir,
      clearReviewerSeat(makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } })),
    );
    try {
      configStore.load(projectDir, { reviewer: { model: 'm' } });
      const { config } = configStore.get();
      if (!config) throw new Error('Expected the project config');
      expect(config.reviewer).toEqual({ kind: 'cli', tool: 'claude-code', model: 'm' });
      const result = await configStore.save({
        ...config,
        reviewer: { kind: 'cli', tool: 'codex' },
      });
      expect(result, result.kind === 'failure' ? result.error.message : undefined).toMatchObject({
        kind: 'saved',
      });
      expect(loadConfig(projectDir).config.reviewer).toEqual({ kind: 'cli', tool: 'codex' });
    } finally {
      configStore.__testReset();
    }
  });
});
