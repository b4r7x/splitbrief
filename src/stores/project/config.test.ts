import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  chmodSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  realpathSync,
} from 'node:fs';
import { writeConfigYaml as persistConfigYaml } from '#testing/helpers/config-io.js';
import { join } from 'node:path';
import YAML from 'yaml';
import { configStore } from './config.js';
import { feedbackStore } from '../ui/feedback.js';
import { reportConfigSaveFailure } from './save-feedback.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { expectApi, expectCli } from '#testing/helpers/config-narrowing.js';
import { SPLITBRIEF_DIR, CONFIG_FILE } from '../../core/paths.js';
import { loadConfig } from '../../core/config/load/io.js';
import { readConfigDocument } from '../../core/config/load/document.js';
import { resolveImplementerProfiles } from '../../core/config/accessors/implementer-profiles.js';
import { createDefaultConfig } from '../../core/config/load/defaults.js';
import { configError } from '../../core/config/errors.js';
import type { Config } from '../../core/schemas/config.js';
import { editsForSave } from './config-persistence.js';
import { narrowRecord } from '../../utils/type-guards.js';
import { installDiagnosticSink } from '../../lib/warn.js';

// A load that throws an error no document on disk produces, such as one with a nested intro line.
const loadFailure = vi.hoisted(() => ({ error: undefined as unknown }));
vi.mock('../../core/config/load/io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/config/load/io.js')>();
  return {
    ...actual,
    loadConfig: (...args: Parameters<typeof actual.loadConfig>) => {
      if (loadFailure.error !== undefined) throw loadFailure.error;
      return actual.loadConfig(...args);
    },
  };
});

const itUnix = process.platform === 'win32' ? it.skip : it;

let tmpDir: string;

function writeConfigYaml(extras: Record<string, unknown> = {}) {
  const base = {
    planner: { kind: 'cli', tool: 'claude-code' },
    implementer: {
      kind: 'api',
      provider: 'ollama',
      service: 'ollama',
      offering: 'local',
      api_base: 'http://localhost:11434/v1',
      model: 'qwen2.5-coder:7b',
      context_length: 8192,
      temperature: 0.3,
    },
    validation: { end_checks: true, test_command: 'npm test' },
    workflow: {
      max_retries: 3,
    },
    sessions: { scope: 'project' },
    escalation: { enabled: false },
    ...extras,
  };
  persistConfigYaml(tmpDir, base);
}

/** The implementer the base file names, with no context length, as most files have it. */
const UNSIZED_IMPLEMENTER = {
  kind: 'api',
  provider: 'ollama',
  service: 'ollama',
  offering: 'local',
  api_base: 'http://localhost:11434/v1',
  model: 'qwen2.5-coder:7b',
};

function loadedConfig() {
  const config = configStore.get().config;
  if (!config) throw new Error('Expected config to be loaded');
  return config;
}

// The retired escalation block loads as `unknown`; its marker is read through one narrowing.
function escalationEnabled(config: Config): boolean {
  return narrowRecord(config.escalation)?.enabled === true;
}

describe('configStore.load', () => {
  beforeEach(() => {
    tmpDir = createTempDir('config-store-test');
    configStore.reset();
    feedbackStore.reset();
  });

  afterEach(() => {
    cleanupTempDir(tmpDir);
    configStore.reset();
    feedbackStore.reset();
    vi.unstubAllEnvs();
  });

  it('starts empty', () => {
    expect(configStore.get().config).toBeNull();
    expect(configStore.get().projectDir).toBe('');
  });

  it('loads config from disk', () => {
    writeConfigYaml();
    configStore.load(tmpDir);
    expect(configStore.get().projectDir).toBe(tmpDir);
    const config = loadedConfig();
    expect(expectCli(config.planner).tool).toBe('claude-code');
    expect(config.implementer.model).toBe('qwen2.5-coder:7b');
  });

  it('falls back to defaults when no config file exists', () => {
    configStore.load(tmpDir);
    const config = loadedConfig();
    expect(expectCli(config.planner).tool).toBe('claude-code');
    expect(config.implementer).toEqual({ kind: 'cli', tool: 'claude-code' });
  });

  it('seeds and saves explicit seats when no config file exists', async () => {
    configStore.load(tmpDir, {
      planner: { command: process.execPath },
      implementer: { command: process.execPath, model: 'fixture' },
    });
    const config = loadedConfig();
    expect(configStore.get().diskConfig).toEqual(config);
    expect(configStore.get().revision).toBeNull();
    expect(existsSync(join(tmpDir, SPLITBRIEF_DIR, CONFIG_FILE))).toBe(false);

    const result = await configStore.save(config);

    expect(result.kind).toBe('saved');
    const saved = loadConfig(tmpDir).config;
    expect(saved).toEqual(config);
    expect(configStore.get().diskConfig).toEqual(saved);
    expect(configStore.get().revision).toEqual(readConfigDocument(tmpDir).revision);
    configStore.load(tmpDir);
    expect(loadedConfig()).toEqual(saved);
  });

  it('refreshes persisted metadata while keeping the prepared config and runtime provenance', () => {
    writeConfigYaml({ implementer: UNSIZED_IMPLEMENTER });
    configStore.load(tmpDir, { implementer: { model: 'override-model' } });
    configStore.setDetectedContextLength(131072);
    const prepared = {
      ...loadedConfig(),
      planner: { kind: 'cli' as const, tool: 'claude-code' as const, model: 'prepared-model' },
    };
    writeConfigYaml({
      implementer: {
        kind: 'cli',
        tool: 'opencode',
        model: 'opencode-go/deepseek-v4.1-flash',
        variant: 'high',
      },
    });
    const save = vi.spyOn(configStore, 'save');

    configStore.refreshFromExecution(tmpDir, prepared);

    expect(loadedConfig()).toEqual(prepared);
    expect(configStore.get().diskConfig?.implementer).toMatchObject({ variant: 'high' });
    expect(configStore.get().rawYaml).toContain('variant: high');
    expect(configStore.get().revision?.rawSha256).toBe(
      readConfigDocument(tmpDir).revision?.rawSha256,
    );
    expect(configStore.get().overrides).toEqual({ implementer: { model: 'override-model' } });
    expect(configStore.getDetectedContextLength()).toBe(131072);
    expect(save).not.toHaveBeenCalled();
    save.mockRestore();
  });

  it('refreshes a memory-only execution without replacing it with disk defaults', () => {
    configStore.load(tmpDir);
    const config = {
      ...loadedConfig(),
      implementer: {
        kind: 'cli' as const,
        tool: 'opencode' as const,
        model: 'opencode-go/deepseek-v4.1-flash',
        variant: 'high',
      },
    };
    configStore.refreshFromExecution(tmpDir, config);
    expect(loadedConfig()).toEqual(config);
    expect(configStore.get().revision).toBeNull();
    expect(configStore.get().rawYaml).toBe('');
    expect(existsSync(join(tmpDir, SPLITBRIEF_DIR, CONFIG_FILE))).toBe(false);
  });

  it('applies implementer override to provider and model', () => {
    writeConfigYaml();
    configStore.load(tmpDir, { implementer: { tool: 'lm-studio', model: 'qwen3-coder-30b' } });
    const config = loadedConfig();
    expect(expectApi(config.implementer).provider).toBe('lm-studio');
    expect(config.implementer.model).toBe('qwen3-coder-30b');
  });

  it('keeps every retired-value notice once in its state, the retired approve level included, and prints none', () => {
    writeConfigYaml({
      workflow: { max_retries: 3, approve: 'all', mode: 'standard', task_review: 'none' },
    });
    chmodSync(join(tmpDir, SPLITBRIEF_DIR, CONFIG_FILE), 0o600);
    const stderrChunks: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });

    configStore.load(tmpDir);

    expect(configStore.get().configWarnings).toEqual([
      { kind: 'retired-value', notice: expect.stringContaining('workflow.mode was retired') },
      {
        kind: 'retired-value',
        notice: expect.stringContaining('workflow.approve "all" was retired'),
      },
      {
        kind: 'retired-value',
        notice: expect.stringContaining('workflow.task_review was retired'),
      },
      {
        kind: 'retired-value',
        notice: expect.stringContaining('workflow.max_retries was retired'),
      },
      { kind: 'retired-value', notice: expect.stringContaining('escalation was retired') },
    ]);
    expect(stderrChunks).toEqual([]);
    vi.restoreAllMocks();
  });

  itUnix('keeps the warnings of the load in its state and prints nothing', () => {
    persistConfigYaml(tmpDir, {
      planner: { kind: 'cli', tool: 'claude-code' },
      implementer: UNSIZED_IMPLEMENTER,
    });
    chmodSync(join(tmpDir, SPLITBRIEF_DIR, CONFIG_FILE), 0o666);
    const stderrChunks: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });

    configStore.load(tmpDir);

    expect(configStore.get().configWarnings).toEqual([{ kind: 'config-file-permissions' }]);
    expect(stderrChunks).toEqual([]);
    vi.restoreAllMocks();
  });

  it.each([
    {
      flags: { implementer: { apiBase: 'http://127.0.0.1:9/v1', model: 'm' } },
      line: "--implementer-api-base is ignored: the implementer 'cli' runner does not use it.",
    },
    {
      flags: { planner: { apiBase: 'http://127.0.0.1:9/v1' } },
      line: "--planner-api-base is ignored: the planner 'cli' runner does not use it.",
    },
  ])(
    'keeps an ignored flag of an interactive first run in its state and prints nothing: $line',
    ({ flags, line }) => {
      const stderrChunks: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        stderrChunks.push(String(chunk));
        return true;
      });
      const shown: string[] = [];

      configStore.load(tmpDir, flags);
      const { configWarnings } = configStore.get();
      const release = installDiagnosticSink((message) => shown.push(message));
      configStore.setInitialCrew(createDefaultConfig());
      release();

      expect(configWarnings).toEqual([
        { kind: 'ignored-flag', notice: line, fix: 'Remove the flag from the command.' },
      ]);
      expect(shown).toEqual([]);
      expect(stderrChunks).toEqual([]);
      vi.restoreAllMocks();
    },
  );
});

describe('configStore.save', () => {
  beforeEach(() => {
    tmpDir = createTempDir('config-store-test');
    configStore.reset();
    feedbackStore.reset();
  });

  afterEach(() => {
    cleanupTempDir(tmpDir);
    configStore.reset();
    feedbackStore.reset();
  });

  it('throws when save is called before load', () => {
    expect(() => configStore.save(createDefaultConfig())).toThrow(
      'configStore.load must be called before save',
    );
  });

  it('writes config to disk and updates store', async () => {
    writeConfigYaml();
    configStore.load(tmpDir);
    const updated = { ...loadedConfig(), escalation: { enabled: true } };
    const result = await configStore.save(updated);

    expect(result.ok).toBe(true);
    expect(result.kind).toBe('saved');
    expect(escalationEnabled(loadedConfig())).toBe(true);
    const written = YAML.parse(readFileSync(join(tmpDir, SPLITBRIEF_DIR, 'config.yaml'), 'utf-8'));
    expect(written.escalation.enabled).toBe(true);
  });

  it('writes plan over a retired approve level the file still holds', async () => {
    writeConfigYaml({ workflow: { max_retries: 3, approve: 'all' } });
    configStore.load(tmpDir);
    expect(loadedConfig().workflow.approve).toBe('plan');

    const result = await configStore.save({
      ...loadedConfig(),
      workflow: { ...loadedConfig().workflow, approve: 'plan' },
    });

    expect(result.ok).toBe(true);
    const written = YAML.parse(readFileSync(join(tmpDir, SPLITBRIEF_DIR, 'config.yaml'), 'utf-8'));
    expect(written.workflow.approve).toBe('plan');
  });

  it('does not persist an implementer model override when saving an unrelated setting', async () => {
    writeConfigYaml();
    configStore.load(tmpDir, { implementer: { model: 'cli-override' } });
    expect(loadedConfig().implementer.model).toBe('cli-override');

    const result = await configStore.save(
      structuredClone({ ...loadedConfig(), escalation: { enabled: true } }),
    );

    expect(result.ok).toBe(true);
    expect(loadedConfig().implementer.model).toBe('cli-override');
    const { config: diskConfig } = loadConfig(tmpDir);
    expect(escalationEnabled(diskConfig)).toBe(true);
    expect(diskConfig.implementer.model).toBe('qwen2.5-coder:7b');
  });

  it('does not persist an implementer model override when saving a sibling implementer setting', async () => {
    writeConfigYaml();
    configStore.load(tmpDir, { implementer: { model: 'cli-override' } });
    expect(loadedConfig().implementer.model).toBe('cli-override');

    const result = await configStore.save({
      ...loadedConfig(),
      implementer: {
        ...loadedConfig().implementer,
        temperature: 0.7,
      },
    });

    expect(result.ok).toBe(true);
    expect(loadedConfig().implementer.model).toBe('cli-override');
    expect(loadedConfig().implementer.temperature).toBe(0.7);
    const { config: diskConfig } = loadConfig(tmpDir);
    expect(diskConfig.implementer.model).toBe('qwen2.5-coder:7b');
    expect(diskConfig.implementer.temperature).toBe(0.7);
  });

  it('does not persist an unchanged implementer model override', async () => {
    writeConfigYaml();
    configStore.load(tmpDir, { implementer: { model: 'cli-override' } });
    expect(loadedConfig().implementer.model).toBe('cli-override');

    const result = await configStore.save({
      ...loadedConfig(),
      implementer: {
        ...loadedConfig().implementer,
        model: 'cli-override',
      },
    });

    expect(result.ok).toBe(true);
    const { config: diskConfig } = loadConfig(tmpDir);
    expect(diskConfig.implementer.model).toBe('qwen2.5-coder:7b');
  });

  it('does not persist a Prompt budget override when saving an unrelated setting', async () => {
    writeConfigYaml();
    configStore.load(tmpDir, { implementer: { contextLength: 16384 } });
    expect(loadedConfig().implementer.contextLength).toBe(16384);

    const result = await configStore.save({ ...loadedConfig(), escalation: { enabled: true } });

    expect(result.ok).toBe(true);
    expect(loadedConfig().implementer.contextLength).toBe(16384);
    const { config: diskConfig } = loadConfig(tmpDir);
    expect(escalationEnabled(diskConfig)).toBe(true);
    expect(diskConfig.implementer.contextLength).toBe(8192);
  });

  it('keeps a detected window out of the Prompt budget', () => {
    writeConfigYaml({ implementer: UNSIZED_IMPLEMENTER });
    configStore.load(tmpDir);
    expect(configStore.getDetectedContextLength()).toBeUndefined();

    configStore.setDetectedContextLength(131072);
    expect(loadedConfig().implementer.contextLength).toBeUndefined();
    expect(configStore.getDetectedContextLength()).toBe(131072);
  });

  it('returns error result when write fails', async () => {
    writeConfigYaml();
    configStore.load(tmpDir);
    // Replace projectDir with a path containing a null byte to force mkdirSync to throw
    const loaded = configStore.get();
    configStore.__testReset({
      config: loaded.config,
      projectDir: '/tmp/\0invalid',
      overrides: loaded.overrides,
    });
    const result = await configStore.save({ ...loadedConfig(), escalation: { enabled: true } });
    expect(result.ok).toBe(false);
    expect(result.kind).toBe('failure');
    if (result.kind === 'failure') expect(result.error).toBeInstanceOf(Error);
  });

  itUnix(
    'names config.yaml, not its lock, when the .splitbrief folder takes no new file',
    async () => {
      writeConfigYaml();
      configStore.load(tmpDir);
      const folder = join(tmpDir, SPLITBRIEF_DIR);
      chmodSync(folder, 0o555);
      try {
        reportConfigSaveFailure(
          await configStore.save({ ...loadedConfig(), escalation: { enabled: true } }),
        );
      } finally {
        chmodSync(folder, 0o755);
      }

      expect(feedbackStore.get().message).toBe(
        `Failed to save config: permission denied · ${join(realpathSync(tmpDir), SPLITBRIEF_DIR, CONFIG_FILE)}`,
      );
    },
  );

  it('save does not re-apply CLI overrides', async () => {
    writeConfigYaml();
    configStore.load(tmpDir, { implementer: { model: 'cli-override' } });
    expect(loadedConfig().implementer.model).toBe('cli-override');
    const before = loadedConfig();
    const updated = { ...before, implementer: { ...before.implementer, model: 'picker-choice' } };
    await configStore.save(updated);
    expect(loadedConfig().implementer.model).toBe('picker-choice');
  });

  it('writes a complete versioned config when saving with no existing file', async () => {
    configStore.load(tmpDir);
    const updated = { ...loadedConfig(), escalation: { enabled: true } };

    const result = await configStore.save(updated);

    expect(result.ok).toBe(true);
    const written = YAML.parse(readFileSync(join(tmpDir, SPLITBRIEF_DIR, 'config.yaml'), 'utf-8'));
    expect(written.escalation.enabled).toBe(true);
    expect(written.version).toBe(3);
    const { config: diskConfig, warnings } = loadConfig(tmpDir);
    expect(escalationEnabled(diskConfig)).toBe(true);
    expect(diskConfig.version).toBe(3);
    expect(warnings.some((w) => w.includes('config.version is missing'))).toBe(false);
  });

  it('reports the ignore rule only on the save that creates the config', async () => {
    configStore.load(tmpDir);

    await expect(
      configStore.save({ ...loadedConfig(), escalation: { enabled: true } }),
    ).resolves.toMatchObject({ kind: 'saved', ignoreRuleAdded: true });
    expect(readFileSync(join(tmpDir, '.gitignore'), 'utf8')).toBe(`${SPLITBRIEF_DIR}/\n`);
    await expect(
      configStore.save({ ...loadedConfig(), escalation: { enabled: false } }),
    ).resolves.toMatchObject({ kind: 'saved', ignoreRuleAdded: false });
  });

  it('does not publish config state while the atomic save is pending', async () => {
    writeConfigYaml();
    configStore.load(tmpDir);
    const beforeRaw = readFileSync(join(tmpDir, SPLITBRIEF_DIR, CONFIG_FILE), 'utf8');
    const save = configStore.save({ ...loadedConfig(), escalation: { enabled: true } });

    expect(escalationEnabled(loadedConfig())).toBe(false);
    expect(readFileSync(join(tmpDir, SPLITBRIEF_DIR, CONFIG_FILE), 'utf8')).toBe(beforeRaw);

    await expect(save).resolves.toMatchObject({ kind: 'saved', ok: true });
    expect(escalationEnabled(loadedConfig())).toBe(true);
  });

  it('returns conflict without publishing stale attempted config or replacing external bytes', async () => {
    writeConfigYaml();
    configStore.load(tmpDir);
    const path = join(tmpDir, SPLITBRIEF_DIR, CONFIG_FILE);
    const external = readFileSync(path, 'utf8').replace('max_retries: 3', 'max_retries: 7');
    writeFileSync(path, external);

    const result = await configStore.save({ ...loadedConfig(), escalation: { enabled: true } });

    expect(result).toMatchObject({ kind: 'conflict', ok: false });
    expect(escalationEnabled(loadedConfig())).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe(external);
  });

  it('loads the hand edit a refused save met, so the next save lands on it', async () => {
    writeConfigYaml({ implementer: { kind: 'cli', tool: 'opencode' } });
    configStore.load(tmpDir);
    configStore.setDetectedContextLength(131072);
    const path = join(tmpDir, SPLITBRIEF_DIR, CONFIG_FILE);
    writeFileSync(path, readFileSync(path, 'utf8').replace('max_retries: 3', 'review: task'));

    const refused = await configStore.save({ ...loadedConfig(), escalation: { enabled: true } });

    expect(refused.kind).toBe('conflict');
    expect(loadedConfig().workflow.review).toBe('task');
    expect(loadedConfig().implementer.contextLength).toBeUndefined();
    expect(configStore.getDetectedContextLength()).toBe(131072);
    const retried = await configStore.save({ ...loadedConfig(), escalation: { enabled: true } });
    expect(retried.kind).toBe('saved');
    const disk = loadConfig(tmpDir).config;
    expect(disk.workflow.review).toBe('task');
    expect(escalationEnabled(disk)).toBe(true);
  });

  it('reloads the config only when the file on disk changed', () => {
    writeConfigYaml();
    configStore.load(tmpDir, { implementer: { contextLength: 16384 } });
    configStore.reloadIfChanged();
    expect(loadedConfig().implementer.contextLength).toBe(16384);

    writeConfigYaml({ workflow: { review: 'task' } });
    configStore.reloadIfChanged();
    expect(loadedConfig().workflow.review).toBe('task');
    expect(loadedConfig().implementer.contextLength).toBe(16384);
  });

  it('drops a measured context length when a hand edit changes the implementer', () => {
    writeConfigYaml({ implementer: UNSIZED_IMPLEMENTER });
    configStore.load(tmpDir);
    configStore.setDetectedContextLength(131072);

    writeConfigYaml({ implementer: { kind: 'cli', tool: 'codex', model: 'gpt-5.5' } });
    configStore.reloadIfChanged();

    expect(loadedConfig().implementer.contextLength).toBeUndefined();
    expect(configStore.getDetectedContextLength()).toBeUndefined();
  });

  it('keeps a Prompt budget override when a hand edit changes the implementer, as a restart does', () => {
    writeConfigYaml({ implementer: UNSIZED_IMPLEMENTER });
    configStore.load(tmpDir, { implementer: { contextLength: 50000 } });

    writeConfigYaml({ implementer: { kind: 'cli', tool: 'codex', model: 'gpt-5.5' } });
    configStore.reloadIfChanged();

    expect(loadedConfig().implementer.contextLength).toBe(50000);
    expect(configStore.getDetectedContextLength()).toBeUndefined();
  });

  it('keeps a measured context length over a save of the same implementer and drops it for another model', async () => {
    writeConfigYaml({ implementer: UNSIZED_IMPLEMENTER });
    configStore.load(tmpDir);
    configStore.setDetectedContextLength(131072);

    await configStore.save({ ...loadedConfig(), escalation: { enabled: true } });
    expect(configStore.getDetectedContextLength()).toBe(131072);

    const moved = await configStore.save({
      ...loadedConfig(),
      implementer: { ...loadedConfig().implementer, model: 'llama3.1:8b' },
    });

    expect(moved.kind).toBe('saved');
    expect(loadedConfig().implementer.contextLength).toBeUndefined();
    expect(configStore.getDetectedContextLength()).toBeUndefined();
    expect(loadConfig(tmpDir).config.implementer.contextLength).toBeUndefined();
  });

  it('serializes same-process saves so a stale queued request cannot overwrite the winner', async () => {
    writeConfigYaml();
    configStore.load(tmpDir);
    const initial = loadedConfig();

    const first = configStore.save({ ...initial, escalation: { enabled: true } });
    const second = configStore.save({
      ...initial,
      workflow: { ...initial.workflow, compactionFormat: 'structured' },
    });
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult.kind).toBe('saved');
    expect(secondResult.kind).toBe('conflict');
    const disk = loadConfig(tmpDir).config;
    expect(escalationEnabled(disk)).toBe(true);
    expect(disk.workflow.compactionFormat).toBe('auto');
  });
});

describe('config persistence semantic diff', () => {
  it('derives simultaneous top-level and nested profile edits without unchanged values', () => {
    const before: Config = {
      ...createDefaultConfig(),
      implementerProfiles: {
        default: 'fast',
        profiles: {
          fast: {
            kind: 'cli',
            tool: 'codex',
            model: 'gpt-5.4-mini',
            label: 'Fast',
          },
        },
      },
    };
    const after: Config = {
      ...before,
      escalation: { enabled: true },
      implementerProfiles: {
        default: 'fast',
        profiles: {
          fast: {
            kind: 'cli',
            tool: 'codex',
            model: 'gpt-5.4-mini',
            label: 'Fast profile',
          },
        },
      },
    };

    const rawYaml = `implementer_profiles:
  default: fast
  profiles:
    fast:
      kind: cli
      tool: codex
      model: gpt-5.4-mini
      label: Fast
`;
    const edits = editsForSave(before, after, rawYaml);

    expect(edits).toHaveLength(2);
    expect(edits).toEqual(
      expect.arrayContaining([
        { path: ['escalation'], value: { enabled: true } },
        {
          path: ['implementer_profiles', 'profiles', 'fast', 'label'],
          value: 'Fast profile',
        },
      ]),
    );
    expect(edits).not.toContainEqual({
      path: ['implementer_profiles', 'profiles', 'fast', 'model'],
      value: 'gpt-5.4-mini',
    });
    expect(editsForSave(before, after, '')).toEqual(edits);
  });
});

describe('configStore.save preserves the raw config document', () => {
  beforeEach(() => {
    tmpDir = createTempDir('config-store-test');
    configStore.reset();
    feedbackStore.reset();
  });

  afterEach(() => {
    cleanupTempDir(tmpDir);
    configStore.reset();
    feedbackStore.reset();
  });

  function writeRawConfig(yaml: string) {
    mkdirSync(join(tmpDir, SPLITBRIEF_DIR), { recursive: true });
    writeFileSync(join(tmpDir, SPLITBRIEF_DIR, 'config.yaml'), yaml, 'utf-8');
  }

  function readRawConfig(): string {
    return readFileSync(join(tmpDir, SPLITBRIEF_DIR, 'config.yaml'), 'utf-8');
  }

  const HAND_EDITED = `# splitbrief config — hand edited, keep me
version: 3
implementer:
  provider: ollama
  model: qwen2.5-coder:7b # my favourite model
  context_length: 8192
escalation:
  enabled: false
my_custom_key: keep-this-too
`;

  it.each([
    { block: 'omitted', yaml: 'version: 3\n' },
    { block: 'null', yaml: 'version: 3\nimplementer:\n' },
  ])('saves a different BUILD kind over a $block block', async ({ yaml }) => {
    writeRawConfig(yaml);
    configStore.load(tmpDir);

    const implementer = { kind: 'shell', command: 'node', model: 'build-model' } as const;
    expect(await configStore.save({ ...loadedConfig(), implementer })).toMatchObject({
      kind: 'saved',
    });

    expect(YAML.parse(readRawConfig())).toHaveProperty('implementer', implementer);
    expect(loadConfig(tmpDir).config.implementer).toEqual(implementer);
  });

  it('creates a config with the selected BUILD seat on the first save', async () => {
    configStore.load(tmpDir);
    const implementer = { kind: 'cli', tool: 'claude-code', model: 'sonnet' } as const;

    expect(await configStore.save({ ...loadedConfig(), implementer })).toMatchObject({
      kind: 'saved',
    });

    expect(loadConfig(tmpDir).config.implementer).toEqual(implementer);
  });

  it('changes an explicit CLI seat model and preserves its comment', async () => {
    const yaml =
      'version: 3\nimplementer:\n  kind: cli\n  tool: claude-code\n  model: opus # keep\n';
    writeRawConfig(yaml);
    configStore.load(tmpDir);

    const implementer = { kind: 'cli', tool: 'claude-code', model: 'sonnet' } as const;
    expect(await configStore.save({ ...loadedConfig(), implementer })).toMatchObject({
      kind: 'saved',
    });

    expect(readRawConfig()).toBe(yaml.replace('opus', 'sonnet'));
    expect(loadConfig(tmpDir).config.implementer).toEqual(implementer);
  });

  it('changes the model of an explicit Ollama seat and preserves the shorthand', async () => {
    const yaml = 'version: 3\nimplementer:\n  provider: ollama\n';
    writeRawConfig(yaml);
    configStore.load(tmpDir);

    const implementer = { ...expectApi(loadedConfig().implementer), model: 'qwen2.5-coder:7b' };
    expect(await configStore.save({ ...loadedConfig(), implementer })).toMatchObject({
      kind: 'saved',
    });

    expect(readRawConfig()).toBe(`${yaml}  model: qwen2.5-coder:7b\n`);
    expect(loadConfig(tmpDir).config.implementer).toEqual(implementer);
  });

  it('reopens the selected named BUILD profile after a save', async () => {
    const fast = { kind: 'cli', tool: 'claude-code', model: 'haiku', label: 'Fast' } as const;
    const thorough = { kind: 'cli', tool: 'codex', model: 'gpt-5.4-mini' } as const;
    persistConfigYaml(tmpDir, {
      implementer_profiles: { default: 'fast', profiles: { fast, thorough } },
    });
    configStore.load(tmpDir);
    const config = loadedConfig();
    const implementerProfiles = config.implementerProfiles;
    if (!implementerProfiles) throw new Error('Expected the profiles to load');

    expect(
      await configStore.save({
        ...config,
        implementerProfiles: { ...implementerProfiles, default: 'thorough' },
      }),
    ).toMatchObject({ kind: 'saved' });

    const reloaded = loadConfig(tmpDir).config;
    expect(resolveImplementerProfiles(reloaded).defaultProfile).toMatchObject({
      name: 'thorough',
      config: thorough,
    });
    expect(reloaded.implementerProfiles?.profiles.fast).toEqual(fast);
  });

  it.each([
    { block: 'omitted', yaml: 'version: 3\n' },
    { block: 'null', yaml: 'version: 3\nimplementer:\n' },
  ])('preserves a $block BUILD block when saving another setting', async ({ yaml }) => {
    writeRawConfig(yaml);
    configStore.load(tmpDir);

    const config = loadedConfig();
    expect(
      await configStore.save({ ...config, workflow: { ...config.workflow, approve: 'none' } }),
    ).toMatchObject({ kind: 'saved' });

    expect(readRawConfig()).toBe(`${yaml}workflow:\n  approve: none\n`);
    expect(loadConfig(tmpDir).config.implementer).toEqual(config.implementer);
  });

  it('semantic diff persists simultaneous top-level and named-profile changes only', async () => {
    const beforeRaw = `# preserve this header exactly
version: 3
implementer_profiles:
  default: fast
  profiles:
    fast:
      kind: cli
      tool: codex
      model: "gpt-5.4-mini" # keep quoting and comment
      label: 'Fast profile'
escalation:
  enabled: false
my_custom_key: "keep: this # exactly"
`;
    writeRawConfig(beforeRaw);
    configStore.load(tmpDir);

    const before = loadedConfig();
    const fastProfile = before.implementerProfiles?.profiles.fast;
    if (!fastProfile) throw new Error('Expected the fast implementer profile');
    const updated: Config = {
      ...before,
      escalation: { enabled: true },
      implementerProfiles: {
        default: 'fast',
        profiles: {
          fast: { ...fastProfile, label: 'Fast' },
        },
      },
    };

    expect((await configStore.save(updated)).ok).toBe(true);

    const afterRaw = readRawConfig();
    expect(
      afterRaw
        .replace("label: 'Fast'", "label: 'Fast profile'")
        .replace('enabled: true', 'enabled: false'),
    ).toBe(beforeRaw);
    const reloaded = loadConfig(tmpDir).config;
    expect(escalationEnabled(reloaded)).toBe(true);
    expect(reloaded.implementerProfiles?.profiles.fast?.label).toBe('Fast');
    expect(reloaded.implementerProfiles?.profiles.fast?.model).toBe('gpt-5.4-mini');
  });

  it('preserves hand-edited document without initializing gitignore', async () => {
    expect(existsSync(join(tmpDir, '.gitignore'))).toBe(false);
    writeRawConfig(HAND_EDITED);
    configStore.load(tmpDir);

    const updated = { ...loadedConfig(), escalation: { enabled: true } };
    const result = await configStore.save(updated);

    expect(result.ok).toBe(true);
    const raw = readRawConfig();
    expect(raw).toContain('# splitbrief config — hand edited, keep me');
    expect(raw).toContain('# my favourite model');
    expect(raw).toContain('my_custom_key: keep-this-too');
    expect(raw).toMatch(/enabled: true/);
    expect(existsSync(join(tmpDir, '.gitignore'))).toBe(false);
  });

  it('preserves comments, key order, and unknown keys when saving one setting', async () => {
    writeRawConfig(HAND_EDITED);
    configStore.load(tmpDir);

    const updated = { ...loadedConfig(), escalation: { enabled: true } };
    const result = await configStore.save(updated);

    expect(result.ok).toBe(true);
    const raw = readRawConfig();
    expect(raw).toContain('# splitbrief config — hand edited, keep me');
    expect(raw).toContain('# my favourite model');
    expect(raw).toContain('my_custom_key: keep-this-too');
    expect(raw).toMatch(/enabled: true/);
    expect(raw.indexOf('implementer:')).toBeLessThan(raw.indexOf('escalation:'));
  });

  it('does not bake default-merged values into the file on save', async () => {
    writeRawConfig(HAND_EDITED);
    configStore.load(tmpDir);

    await configStore.save({ ...loadedConfig(), escalation: { enabled: true } });

    const raw = readRawConfig();
    expect(raw).not.toContain('planner:');
    expect(raw).not.toContain('validation:');
    expect(raw).not.toContain('workflow:');
    expect(raw).not.toContain('max_retries');
    const parsed = YAML.parse(raw) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(
      ['escalation', 'implementer', 'my_custom_key', 'version'].sort(),
    );
  });

  it('writes the changed value with snake_case keys via the document path', async () => {
    writeRawConfig(HAND_EDITED);
    configStore.load(tmpDir);

    const before = loadedConfig();
    const updated = {
      ...before,
      workflow: { ...before.workflow, compactionFormat: 'structured' as const },
    };
    await configStore.save(updated);

    const parsed = YAML.parse(readRawConfig()) as Record<string, unknown>;
    expect((parsed.workflow as Record<string, unknown>).compaction_format).toBe('structured');
    const { config: reloaded } = loadConfig(tmpDir);
    expect(reloaded.workflow.compactionFormat).toBe('structured');
    expect(reloaded.implementer.model).toBe('qwen2.5-coder:7b');
  });

  it('removes keys that no longer apply after a runner kind change', async () => {
    writeRawConfig(`version: 3
implementer:
  kind: api
  provider: ollama
  api_base: http://localhost:11434/v1
  model: qwen2.5-coder:7b
`);
    configStore.load(tmpDir);

    const before = loadedConfig();
    const updated = {
      ...before,
      implementer: { kind: 'cli' as const, tool: 'codex' as const, model: 'gpt-5.4-mini' },
    };
    await configStore.save(updated);

    const implementer = (YAML.parse(readRawConfig()) as Record<string, unknown>)
      .implementer as Record<string, unknown>;
    expect(implementer.kind).toBe('cli');
    expect(implementer.tool).toBe('codex');
    expect(implementer.provider).toBeUndefined();
    expect(implementer.api_base).toBeUndefined();
  });
});

describe('configStore.reloadShownConfig', () => {
  const KEEPS = 'SPLITBRIEF keeps the config it loaded before · ';

  beforeEach(() => {
    tmpDir = createTempDir('config-reload-test');
    configStore.reset();
    feedbackStore.reset();
    writeConfigYaml();
    configStore.load(tmpDir);
  });

  afterEach(() => {
    loadFailure.error = undefined;
    cleanupTempDir(tmpDir);
    configStore.reset();
    feedbackStore.reset();
  });

  function reloadAfterEdit(failure?: unknown): string | null {
    writeConfigYaml({ sessions: { scope: 'global' } });
    loadFailure.error = failure;
    configStore.reloadShownConfig();
    return feedbackStore.get().message;
  }

  it('names the file and each field of a hand edit that does not load', () => {
    writeConfigYaml({ workflow: { bogus: 1 } });
    configStore.reloadShownConfig();
    expect(feedbackStore.get().message).toBe(
      `${KEEPS}Configuration errors in .splitbrief/config.yaml: workflow.bogus: Unknown config key — remove it or use the current spelling from docs/CONFIGURATION.md.`,
    );
  });

  it('keeps a one-line error whole', () => {
    writeConfigYaml({ version: 2 });
    configStore.reloadShownConfig();
    expect(feedbackStore.get().message).toBe(
      `${KEEPS}Unsupported config version: 2. Supported: 3. Run \`splitbrief init --reconfigure\` to write a current config.`,
    );
  });

  it('drops a later line that only introduces more lines, as the save line does', () => {
    expect(
      reloadAfterEdit(
        configError.validationFailed(join(tmpDir, SPLITBRIEF_DIR, CONFIG_FILE), [
          'Configuration errors in .splitbrief/config.yaml:',
          '  planner: No runner kind matches; each kind needs:',
          '  planner.tool: Required',
          '  planner.command: Required',
        ]),
      ),
    ).toBe(
      `${KEEPS}Configuration errors in .splitbrief/config.yaml: planner.tool: Required; planner.command: Required`,
    );
  });

  it('keeps the loaded config and reports a non-Error failure on one line', () => {
    const before = loadedConfig();
    expect(reloadAfterEdit('disk gone\n  twice')).toBe(`${KEEPS}disk gone; twice`);
    expect(loadedConfig()).toStrictEqual(before);
  });
});
