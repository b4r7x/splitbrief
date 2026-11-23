import { expect, it } from 'vitest';
import { writeConfig } from '#testing/helpers/config-io.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { loadConfig } from '../../core/config/load/io.js';
import { configStore } from './config.js';

it('a REVIEW effort change keeps the saved REVIEW tool that a reviewer tool flag replaces in the session', async () => {
  await withTempDir('reviewer-flag-tool-save', async (projectDir) => {
    const codex = { kind: 'cli', tool: 'codex' } as const;
    writeConfig(projectDir, {
      ...makeConfig({ planner: codex, implementer: codex }),
      reviewer: codex,
    });
    try {
      configStore.load(projectDir, { reviewer: { tool: 'claude-code' } });
      const { config } = configStore.get();
      if (!config) throw new Error('Expected the project config');
      expect(config.reviewer).toEqual({ kind: 'cli', tool: 'claude-code' });
      const result = await configStore.save({
        ...config,
        reviewer: { kind: 'cli', tool: 'claude-code', effort: 'high' },
      });
      expect(result).toMatchObject({ kind: 'saved' });
      expect(loadConfig(projectDir).config.reviewer).toStrictEqual({
        kind: 'cli',
        tool: 'codex',
        effort: 'high',
      });
    } finally {
      configStore.__testReset();
    }
  });
});
