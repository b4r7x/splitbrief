import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { configPath } from '../../core/config/load/document.js';
import { loadConfig } from '../../core/config/load/io.js';
import { configStore } from './config.js';

afterEach(() => configStore.__testReset());

it('refuses an invalid reviewer format before the first Settings save is possible', async () => {
  await withTempDir('first-save-reviewer-format', async (projectDir) => {
    const ignore = join(projectDir, '.gitignore');
    writeFileSync(ignore, 'generated/\n');
    expect(() => configStore.load(projectDir, { reviewer: { outputFormat: 'jsonl' } })).toThrow(
      /--reviewer-output-format.+REVIEW has no shell or agent runner of its own/,
    );
    expect(existsSync(configPath(projectDir))).toBe(false);
    expect(readFileSync(ignore, 'utf8')).toBe('generated/\n');
  });
});

it('saves the first picker choice and reapplies the valid invocation after a hand edit', async () => {
  await withTempDir('first-save-reviewer-ignore', async (projectDir) => {
    const ignore = join(projectDir, '.gitignore');
    writeFileSync(ignore, 'generated/\n');
    configStore.load(projectDir, { reviewer: { command: 'node', outputFormat: 'jsonl' } });
    const { config } = configStore.get();
    if (config === null) throw new Error('Expected the initial config');
    const reviewer = { kind: 'cli', tool: 'codex' } as const;
    expect(await configStore.save({ ...config, reviewer })).toMatchObject({
      kind: 'saved',
      ignoreRuleAdded: true,
    });
    expect(loadConfig(projectDir).config.reviewer).toEqual(reviewer);
    expect(readFileSync(ignore, 'utf8')).toBe('generated/\n.splitbrief/\n');
    const path = configPath(projectDir);
    writeFileSync(path, `${readFileSync(path, 'utf8')}# hand edit\n`);
    configStore.reloadIfChanged();
    expect(configStore.get().config?.reviewer).toEqual({
      kind: 'shell',
      command: 'node',
      outputFormat: 'jsonl',
    });
  });
});
