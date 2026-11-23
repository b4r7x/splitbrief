import { readFileSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { writeConfig } from '#testing/helpers/config-io.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { configPath } from '../../core/config/load/document.js';
import { loadConfig } from '../../core/config/load/io.js';
import { seatSaveLine } from '../../features/runners/picker/seat-identity.js';
import { configStore } from './config.js';

afterEach(() => configStore.__testReset());

const codex = { kind: 'cli', tool: 'codex' } as const;
const claude = { kind: 'cli', tool: 'claude-code' } as const;

it('review F1: confirming the Auto row that a reviewer tool flag shows keeps REVIEW None in the file', async () => {
  await withTempDir('review-none-flag-confirm', async (dir) => {
    writeConfig(dir, { ...makeConfig({ planner: codex, implementer: codex }), reviewer: 'none' });
    const before = readFileSync(configPath(dir), 'utf8');
    configStore.load(dir, { reviewer: { tool: 'claude-code' } });
    const session = configStore.get().config;
    if (!session) throw new Error('Expected the project config');
    expect(session.reviewer).toEqual(claude);
    // The REVIEW picker opens on the Auto row of the flag's tool; Enter writes the row's model.
    await configStore.save({ ...session, reviewer: { ...claude, model: 'auto' } });
    expect(loadConfig(dir).config.reviewer).toBe('none');
    expect(readFileSync(configPath(dir), 'utf8')).toBe(before);
  });
});

it('review F2: a REVIEW fallback saved again after the None refusal is not named as a command-line tool', async () => {
  await withTempDir('review-none-flag-confirm', async (dir) => {
    writeConfig(dir, { ...makeConfig({ planner: codex, implementer: codex }), reviewer: 'none' });
    configStore.load(dir, { reviewer: { tool: 'claude-code' } });
    const session = configStore.get().config;
    if (!session) throw new Error('Expected the project config');
    const picked = { ...session, reviewer: { ...claude, fallback: codex } };
    expect((await configStore.save(picked)).kind).toBe('failure');
    // The user presses Enter again on the same fallback row.
    const retry = await configStore.save(picked);
    if (retry.kind !== 'saved') throw new Error(`Expected a saved result, got ${retry.kind}`);
    const line = seatSaveLine({
      roleLabel: 'REVIEW',
      role: 'reviewer',
      slot: 'fallback',
      profile: undefined,
      session: picked,
      saved: retry,
    });
    expect(line).not.toContain('keeps OpenAI Codex CLI from the command line');
  });
});
