import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';

let readClaudeCodeModelOptions: typeof import('./claude-code-options.js').readClaudeCodeModelOptions;

beforeEach(async () => {
  vi.resetModules();
  ({ readClaudeCodeModelOptions } = await import('./claude-code-options.js'));
});

describe('Claude account cache parsing', () => {
  let home: string;

  function writeCache(contents: string): void {
    writeFileSync(join(home, '.claude.json'), contents);
  }

  beforeEach(() => {
    home = createTempDir('claude-code-options');
    vi.stubEnv('HOME', home);
    vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    cleanupTempDir(home);
  });

  it('reads the account model options Claude Code cached locally', () => {
    writeCache('{"additionalModelOptionsCache":[{"value":"claude-fable-5[1m]","label":"Fable"}]}');

    expect(readClaudeCodeModelOptions()).toEqual([
      { id: 'claude-fable-5[1m]', displayName: 'Fable' },
    ]);
  });

  it('trims the label and description Claude Code stores', () => {
    writeCache(
      '{"additionalModelOptionsCache":[{"value":"claude-fable-5-1[1m]","label":"  Fable  ","description":"  Fable 5.1 · Most capable for your hardest and longest-running tasks  "}]}',
    );

    expect(readClaudeCodeModelOptions()).toEqual([
      {
        id: 'claude-fable-5-1[1m]',
        displayName: 'Fable',
        description: 'Fable 5.1 · Most capable for your hardest and longest-running tasks',
      },
    ]);
  });

  it('leaves the description unset when the entry carries none', () => {
    writeCache(
      '{"additionalModelOptionsCache":[{"value":"claude-x","label":"X","description":"  "}]}',
    );

    expect(readClaudeCodeModelOptions()).toStrictEqual([{ id: 'claude-x', displayName: 'X' }]);
  });

  it('accepts the cache as an object map as well as an array', () => {
    writeCache('{"additionalModelOptionsCache":{"a":{"value":"claude-x","label":"X"}}}');

    expect(readClaudeCodeModelOptions()).toEqual([{ id: 'claude-x', displayName: 'X' }]);
  });

  it('returns no options when ~/.claude.json is missing', () => {
    expect(readClaudeCodeModelOptions()).toEqual([]);
  });

  it('returns no options when ~/.claude.json is corrupt', () => {
    writeCache('not json{');

    expect(readClaudeCodeModelOptions()).toEqual([]);
  });

  it('ignores cache entries that carry no model id', () => {
    writeCache(
      '{"additionalModelOptionsCache":[{"label":"X"},{"value":""},7,null,{"value":"claude-valid"}]}',
    );

    expect(readClaudeCodeModelOptions()).toEqual([{ id: 'claude-valid' }]);
  });

  it('drops a duplicated model id', () => {
    writeCache(
      '{"additionalModelOptionsCache":[{"value":"claude-x","label":"X"},{"value":"claude-x","label":"Later"}]}',
    );

    expect(readClaudeCodeModelOptions()).toEqual([{ id: 'claude-x', displayName: 'X' }]);
  });
});

describe('readClaudeCodeModelOptions', () => {
  let root: string;
  let home: string;
  let config: string;

  function writeAccount(directory: string, id: string): void {
    writeFileSync(
      join(directory, '.claude.json'),
      JSON.stringify({ additionalModelOptionsCache: [{ value: id }] }),
    );
  }

  beforeEach(() => {
    root = createTempDir('claude-account');
    home = join(root, 'home');
    config = join(root, 'config');
    mkdirSync(home);
    mkdirSync(config);
    writeAccount(home, 'home-model');
    vi.stubEnv('HOME', home);
    vi.stubEnv('CLAUDE_CONFIG_DIR', config);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    cleanupTempDir(root);
  });

  it('reads override/.claude.json when HOME has a different account', () => {
    writeAccount(config, 'override-model');

    expect(readClaudeCodeModelOptions()).toEqual([{ id: 'override-model' }]);
  });

  it('switching config directories replaces the account rows in the same process', () => {
    writeAccount(config, 'first-model');
    const first = readClaudeCodeModelOptions();
    const secondConfig = join(root, 'second-config');
    mkdirSync(secondConfig);
    writeAccount(secondConfig, 'second-model');
    vi.stubEnv('CLAUDE_CONFIG_DIR', secondConfig);
    const second = readClaudeCodeModelOptions();

    expect([first, second]).toEqual([[{ id: 'first-model' }], [{ id: 'second-model' }]]);
  });

  it('a replaced or newly created account file becomes visible', () => {
    const missing = readClaudeCodeModelOptions();
    writeAccount(config, 'first-model');
    const created = readClaudeCodeModelOptions();
    writeAccount(root, 'other-model');
    renameSync(join(root, '.claude.json'), join(config, '.claude.json'));
    const replaced = readClaudeCodeModelOptions();

    expect([missing, created, replaced]).toEqual([
      [],
      [{ id: 'first-model' }],
      [{ id: 'other-model' }],
    ]);
  });

  it('unset override uses HOME/.claude.json', () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
    const settingsDir = join(home, '.claude');
    mkdirSync(settingsDir);
    writeAccount(settingsDir, 'settings-dir-model');

    expect(readClaudeCodeModelOptions()).toEqual([{ id: 'home-model' }]);
  });

  it('an explicit empty override follows the shared Claude path rule', () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', '');
    writeAccount(config, 'cwd-model');
    const cwd = process.cwd();
    try {
      process.chdir(config);
      expect(readClaudeCodeModelOptions()).toEqual([{ id: 'cwd-model' }]);
    } finally {
      process.chdir(cwd);
    }
  });

  it.each(['missing', 'malformed', 'unreadable'])(
    '%s override data yields no account rows',
    (state) => {
      const file = join(config, '.claude.json');
      if (state === 'malformed') writeFileSync(file, '{');
      if (state === 'unreadable') mkdirSync(file);

      expect(readClaudeCodeModelOptions()).toEqual([]);
    },
  );
});
