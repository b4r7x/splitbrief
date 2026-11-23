import { afterEach, expect, it } from 'vitest';
import { writeConfig } from '#testing/helpers/config-io.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { createDefaultConfig } from '../../core/config/load/defaults.js';
import { loadConfig } from '../../core/config/load/io.js';
import type { Config } from '../../core/schemas/config.js';
import { configStore } from './config.js';

afterEach(() => configStore.__testReset());

const codex = { kind: 'cli', tool: 'codex' } as const;

/** Detection saves REVIEW Codex; the reviewer model flag shows REVIEW Claude Code on first start. */
function reloadEditedReviewer(
  edit: Partial<Extract<Config['reviewer'], { kind: 'cli' }>>,
  expected: Config['reviewer'],
) {
  return withTempDir('first-start-kept-seat-edit', async (dir) => {
    configStore.load(dir, { reviewer: { model: 'm' } });
    configStore.setInitialCrew({ ...createDefaultConfig(), reviewer: codex });
    const initial = configStore.get().config;
    if (!initial) throw new Error('Expected Setup to load the crew');
    expect(initial.reviewer).toEqual({ kind: 'cli', tool: 'claude-code', model: 'm' });
    expect(await configStore.save(initial)).toMatchObject({ kind: 'saved' });

    const saved = loadConfig(dir).config;
    expect(saved.reviewer).toEqual(codex);
    writeConfig(dir, { ...saved, reviewer: { ...codex, ...edit } });
    configStore.reloadIfChanged();
    expect(configStore.get().config?.reviewer).toEqual(expected);
  });
}

it('review F1: a Prompt budget the user writes on the saved REVIEW runner applies on reload', async () => {
  await reloadEditedReviewer(
    { contextLength: 8192 },
    { ...codex, model: 'm', contextLength: 8192 },
  );
});

it('review F1: an effort the user writes on the saved REVIEW runner applies on reload', async () => {
  await reloadEditedReviewer({ effort: 'high' }, { ...codex, model: 'm', effort: 'high' });
});
