import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import type { DetectedModel } from '../../core/discovery/detection/model.js';
import { readClaudeCodeModelOptions } from '../../core/providers/claude-code-options.js';
import { cliToolHome } from '../../core/providers/cli-tool-home.js';
import { readHostModelSelection } from './host-model-selection.js';

const ANTIGRAVITY_CATALOG: readonly DetectedModel[] = [
  { id: 'gemini-3.8-flash-high', displayName: 'Gemini 3.8 Flash (High)' },
  { id: 'gemini-3.8-pro', displayName: 'Gemini 3.8 Pro' },
];

describe('cliToolHome', () => {
  const home = '/host-home';
  const configured = '/configured-home';

  it.each([
    ['claude-code', 'unset', {}, join(home, '.claude')],
    ['claude-code', 'empty', { CLAUDE_CONFIG_DIR: '' }, ''],
    ['claude-code', 'configured', { CLAUDE_CONFIG_DIR: configured }, configured],
    ['codex', 'unset', {}, join(home, '.codex')],
    ['codex', 'empty', { CODEX_HOME: '' }, join(home, '.codex')],
    ['codex', 'configured', { CODEX_HOME: configured }, configured],
    ['copilot', 'unset', {}, join(home, '.copilot')],
    ['copilot', 'empty', { COPILOT_HOME: '' }, ''],
    ['copilot', 'configured', { COPILOT_HOME: configured }, configured],
  ] as const)('resolves the %s home when the variable is %s', (tool, _state, env, expected) => {
    expect(cliToolHome(tool, env, home)).toBe(expected);
  });
});

describe('readHostModelSelection', () => {
  let home: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    home = createTempDir('host-model');
    env = { HOME: home };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    cleanupTempDir(home);
  });

  function write(relative: string, contents: string): string {
    const path = join(home, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents, 'utf8');
    return path;
  }

  it('prefers the opencode config file over the state file', async () => {
    const path = write('.config/opencode/opencode.json', '{"model":"anthropic/claude-opus-5"}');
    const recent = { recent: [{ providerID: 'opencode-go', modelID: 'deepseek-v4.1-flash' }] };
    write('.local/state/opencode/model.json', JSON.stringify(recent));

    const selection = await readHostModelSelection('opencode', env);

    expect(selection).toEqual({ model: 'anthropic/claude-opus-5', source: path });
  });

  it('reads the last opencode selection from the state file', async () => {
    const state = {
      recent: [
        { providerID: 'opencode-go', modelID: 'deepseek-v4.1-flash' },
        { providerID: 'anthropic', modelID: 'claude-opus-5' },
      ],
      variant: {},
    };
    const path = write('.local/state/opencode/model.json', JSON.stringify(state));

    const selection = await readHostModelSelection('opencode', env);

    expect(selection).toEqual({ model: 'opencode-go/deepseek-v4.1-flash', source: path });
  });

  it('reads a jsonc config without mistaking a schema URL for a comment', async () => {
    const jsonc = [
      '{',
      '  // written by the tool itself',
      '  "$schema": "https://opencode.ai/config.json",',
      '  /* the picker keeps this in sync */',
      '  "model": "opencode-go/deepseek-v4.1-flash"',
      '}',
    ].join('\n');
    const path = write('.config/opencode/opencode.jsonc', jsonc);

    const selection = await readHostModelSelection('opencode', env);

    expect(selection).toEqual({ model: 'opencode-go/deepseek-v4.1-flash', source: path });
  });

  it('reads kilo-code from its own state directory', async () => {
    const state = { recent: [{ providerID: 'kilo', modelID: 'kilo-fast' }] };
    const path = write('.local/state/kilo/model.json', JSON.stringify(state));

    const selection = await readHostModelSelection('kilo-code', env);

    expect(selection).toEqual({ model: 'kilo/kilo-fast', source: path });
  });

  it('honours XDG_CONFIG_HOME over the default config directory', async () => {
    const xdg = join(home, 'xdg-config');
    const path = join(xdg, 'opencode', 'opencode.json');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{"model":"opencode-go/deepseek-v4.1-flash"}', 'utf8');

    const xdgEnv = { HOME: home, XDG_CONFIG_HOME: xdg };
    const selection = await readHostModelSelection('opencode', xdgEnv);

    expect(selection).toEqual({ model: 'opencode-go/deepseek-v4.1-flash', source: path });
  });

  it('reads the default config directory when XDG_CONFIG_HOME is empty', async () => {
    const path = write('.config/opencode/opencode.json', '{"model":"anthropic/claude-opus-5"}');

    const selection = await readHostModelSelection('opencode', { HOME: home, XDG_CONFIG_HOME: '' });

    expect(selection).toEqual({ model: 'anthropic/claude-opus-5', source: path });
  });

  it('reads the default state directory when XDG_STATE_HOME is empty', async () => {
    const state = { recent: [{ providerID: 'kilo', modelID: 'kilo-fast' }] };
    const path = write('.local/state/kilo/model.json', JSON.stringify(state));

    const selection = await readHostModelSelection('kilo-code', { HOME: home, XDG_STATE_HOME: '' });

    expect(selection).toEqual({ model: 'kilo/kilo-fast', source: path });
  });

  it('reads the top-level codex model', async () => {
    const toml = ['# the tool writes this', 'model = "gpt-6-astra"', '', '[profiles.review]'];
    const path = write('.codex/config.toml', toml.join('\n'));

    const selection = await readHostModelSelection('codex', env);

    expect(selection).toEqual({ model: 'gpt-6-astra', source: path });
  });

  it('ignores a codex model that belongs to a section', async () => {
    write('.codex/config.toml', ['[profiles.review]', 'model = "gpt-6-astra"'].join('\n'));

    await expect(readHostModelSelection('codex', env)).resolves.toBeNull();
  });

  it('reads the claude-code settings model', async () => {
    const path = write('.claude/settings.json', '{"model":"claude-fable-5-1[1m]"}');

    const selection = await readHostModelSelection('claude-code', env);

    expect(selection).toEqual({ model: 'claude-fable-5-1[1m]', source: path });
  });

  it('reads the claude-code settings model under a set CLAUDE_CONFIG_DIR', async () => {
    write('.claude/settings.json', '{"model":"claude-stale"}');
    const path = write('second-account/settings.json', '{"model":"claude-fable-5-1"}');

    const selection = await readHostModelSelection('claude-code', {
      HOME: home,
      CLAUDE_CONFIG_DIR: join(home, 'second-account'),
    });

    expect(selection).toEqual({ model: 'claude-fable-5-1', source: path });
  });

  it('Claude settings and account options use the same override and their respective default locations', async () => {
    const defaultSettings = write('.claude/settings.json', '{"model":"default-settings-model"}');
    write('settings.json', '{"model":"wrong-settings-model"}');
    write('.claude.json', '{"additionalModelOptionsCache":[{"value":"default-account-model"}]}');
    const overrideSettings = write('other/settings.json', '{"model":"override-settings-model"}');
    write(
      'other/.claude.json',
      '{"additionalModelOptionsCache":[{"value":"override-account-model"}]}',
    );
    vi.stubEnv('HOME', home);
    vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);

    const defaultSelection = await readHostModelSelection('claude-code', env);
    const defaultOptions = readClaudeCodeModelOptions();
    env.CLAUDE_CONFIG_DIR = join(home, 'other');
    vi.stubEnv('CLAUDE_CONFIG_DIR', env.CLAUDE_CONFIG_DIR);
    const overrideSelection = await readHostModelSelection('claude-code', env);
    const overrideOptions = readClaudeCodeModelOptions();

    expect(defaultSelection).toEqual({ model: 'default-settings-model', source: defaultSettings });
    expect(defaultOptions).toEqual([{ id: 'default-account-model' }]);
    expect(overrideSelection).toEqual({
      model: 'override-settings-model',
      source: overrideSettings,
    });
    expect(overrideOptions).toEqual([{ id: 'override-account-model' }]);
  });

  it('reads the codex model under a set CODEX_HOME', async () => {
    write('.codex/config.toml', 'model = "gpt-stale"');
    const path = write('codex-home/config.toml', 'model = "gpt-6-astra"');

    const selection = await readHostModelSelection('codex', {
      HOME: home,
      CODEX_HOME: join(home, 'codex-home'),
    });

    expect(selection).toEqual({ model: 'gpt-6-astra', source: path });
  });

  it('resolves the antigravity display name through the detected catalog', async () => {
    const settings = '{"model":"Gemini 3.8 Flash (High)"}';
    const path = write('.gemini/antigravity-cli/settings.json', settings);

    const selection = await readHostModelSelection('antigravity', env, ANTIGRAVITY_CATALOG);

    expect(selection).toEqual({ model: 'gemini-3.8-flash-high', source: path });
  });

  it('returns null when the antigravity display name matches no catalog row', async () => {
    write('.gemini/antigravity-cli/settings.json', '{"model":"Gemini 4 Ultra"}');

    const selection = await readHostModelSelection('antigravity', env, ANTIGRAVITY_CATALOG);

    expect(selection).toBeNull();
  });

  it.each(['cursor', 'copilot', 'command-code'] as const)(
    'reads no selection for %s',
    async (tool) => {
      await expect(readHostModelSelection(tool, env)).resolves.toBeNull();
    },
  );

  it('returns null for a malformed selection file', async () => {
    write('.claude/settings.json', '{not json');

    await expect(readHostModelSelection('claude-code', env)).resolves.toBeNull();
  });

  it('returns null when nothing on the host names a model', async () => {
    await expect(readHostModelSelection('opencode', env)).resolves.toBeNull();
  });
});
