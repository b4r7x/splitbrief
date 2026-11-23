import { afterEach, expect, it } from 'vitest';
import { writeConfig } from '#testing/helpers/config-io.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { createDefaultConfig } from '../../core/config/load/defaults.js';
import { loadConfig } from '../../core/config/load/io.js';
import { configStore } from './config.js';

afterEach(() => configStore.__testReset());

it('review F1: a hand edit to the BUILD budget survives invocation args', async () => {
  await withTempDir('first-start-reload-budget', async (dir) => {
    configStore.load(dir, { implementer: { args: ['--verbose'] } });
    configStore.setInitialCrew(createDefaultConfig());
    const initial = configStore.get().config;
    if (!initial) throw new Error('Expected Setup to load the crew');
    expect(await configStore.save(initial)).toMatchObject({ kind: 'saved' });

    const saved = loadConfig(dir).config;
    writeConfig(dir, {
      ...saved,
      implementer: { ...saved.implementer, contextLength: 8192 },
    });
    configStore.reloadIfChanged();
    expect(configStore.get().config?.implementer).toMatchObject({
      tool: 'claude-code',
      args: ['--verbose'],
      contextLength: 8192,
    });
  });
});
