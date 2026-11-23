import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { configPath } from '../../core/config/load/document.js';
import { configStore } from './config.js';

afterEach(() => configStore.__testReset());

it('refuses an invalid reviewer effort before the first config can be saved', async () => {
  await withTempDir('first-save-effort', async (projectDir) => {
    const ignore = join(projectDir, '.gitignore');
    writeFileSync(ignore, 'build/\n');
    expect(() =>
      configStore.load(projectDir, {
        planner: { command: 'node' },
        reviewer: { contextLength: 65_536, outputFormat: 'text' },
        reviewerEffort: 'auto',
      }),
    ).toThrow(/Invalid --reviewer-effort: auto\. Must be one of:/);
    expect(existsSync(configPath(projectDir))).toBe(false);
    expect(readFileSync(ignore, 'utf8')).toBe('build/\n');
  });
});
