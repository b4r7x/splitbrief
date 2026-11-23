import { expect, it } from 'vitest';
import { writeConfig } from '#testing/helpers/config-io.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { clearReviewerSeat } from '../../core/config/accessors/active-runner.js';
import { loadConfig } from '../../core/config/load/io.js';
import { configStore } from './config.js';

it('review F1: = PLAN saves while the invocation supplies its own reviewer command and format', async () => {
  await withTempDir('picker-reviewer-invocation', async (projectDir) => {
    writeConfig(projectDir, makeConfig({ reviewer: { kind: 'shell', command: './review.sh' } }));
    try {
      configStore.load(projectDir, { reviewer: { command: 'node', outputFormat: 'text' } });
      const { config } = configStore.get();
      if (!config) throw new Error('Expected the project config');
      const result = await configStore.save(clearReviewerSeat(config));
      expect(result, result.kind === 'failure' ? result.error.message : undefined).toMatchObject({
        kind: 'saved',
      });
      expect(loadConfig(projectDir).config.reviewer).toBeUndefined();
    } finally {
      configStore.__testReset();
    }
  });
});

it('review F1: the reviewer tool and model flags still apply when the edited config reloads', async () => {
  await withTempDir('picker-reviewer-reload', async (projectDir) => {
    writeConfig(projectDir, makeConfig({ reviewer: { kind: 'cli', tool: 'claude-code' } }));
    const reviewer = { tool: 'codex', model: 'gpt-5-codex' };
    try {
      configStore.load(projectDir, { reviewer });
      const { config } = configStore.get();
      if (!config) throw new Error('Expected the project config');
      expect(await configStore.save(clearReviewerSeat(config))).toMatchObject({ kind: 'saved' });
      const saved = loadConfig(projectDir).config;
      expect(saved.reviewer).toBeUndefined();
      writeConfig(projectDir, {
        ...saved,
        validation: { ...saved.validation, endChecks: !saved.validation.endChecks },
      });
      configStore.reloadIfChanged();
      expect(configStore.get().config?.reviewer).toMatchObject(reviewer);
    } finally {
      configStore.__testReset();
    }
  });
});
