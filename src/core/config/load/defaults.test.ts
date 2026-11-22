import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { initConfig, loadConfig, writeConfig } from './io.js';
import { createDefaultConfig, mergeWithDefaults } from './defaults.js';
import { resolveImplementerProfiles } from '../accessors/implementer-profiles.js';
import { SPLITBRIEF_DIR } from '../../paths.js';
import { DEFAULT_IMPLEMENTER_TEMPERATURE } from '../../schemas/runner/fields.js';
import { expectApi } from '#testing/helpers/config-narrowing.js';
import { writeConfigYaml, writeConfigYamlText } from '#testing/helpers/config-io.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';

vi.mock('../../../lib/git/files.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/git/files.js')>()),
  checkIgnoredPaths: async () => [],
}));

let TMP: string;

const CLI_REMEDY = 'For CLI, set kind: cli and tool: <id>.';
const API_REMEDY =
  'For API, follow the minimal custom endpoint example under kind: api in docs/CONFIGURATION.md. Put its fields under implementer.';
const DEFAULT_REMEDY = 'Remove the implementer block to use the default.';

beforeAll(() => {
  TMP = createTempDir('config-defaults');
});

afterAll(() => {
  cleanupTempDir(TMP);
});

describe('config defaults', () => {
  describe('createDefaultConfig', () => {
    it('does not default the retired maxRetries', () => {
      expect(createDefaultConfig().workflow.maxRetries).toBeUndefined();
    });

    it('turns the End-of-run checks on and sets no retired validation key', () => {
      expect(createDefaultConfig().validation).toEqual({ endChecks: true });
    });

    it('gives Claude Code CLI to the BUILD seat and keeps the Claude Code planner', () => {
      const config = createDefaultConfig();
      expect(config.implementer).toEqual({ kind: 'cli', tool: 'claude-code' });
      expect(config.planner).toEqual({ kind: 'cli', tool: 'claude-code' });
      expect(config).not.toHaveProperty('implementerProfiles');
    });
  });

  describe('mergeWithDefaults', () => {
    it('carries a __proto__ key through as data instead of re-pointing the merged object', () => {
      const merged = mergeWithDefaults({ ['__proto__']: { polluted: true } });

      expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
      expect(Object.hasOwn(merged, '__proto__')).toBe(true);
    });
  });

  describe('loadConfig', () => {
    it('returns defaults when no config file exists', () => {
      const dir = join(TMP, 'no-config');
      mkdirSync(dir, { recursive: true });

      const { config } = loadConfig(dir);
      expect(config).toEqual(createDefaultConfig());
      expect(config.implementer).toEqual({ kind: 'cli', tool: 'claude-code' });
      expect(config.workflow).not.toHaveProperty('taskReview');
    });

    it('gives the Claude Code CLI default to a config with no implementer block', () => {
      const dir = join(TMP, 'no-implementer-block');
      writeConfigYaml(dir, { planner: { kind: 'cli', tool: 'codex' } });

      const { config } = loadConfig(dir);
      expect(config.implementer).toEqual({ kind: 'cli', tool: 'claude-code' });
      expect(config.planner).toEqual({ kind: 'cli', tool: 'codex' });
    });

    it('gives the Claude Code CLI default to an implementer key with no value', () => {
      const dir = join(TMP, 'null-implementer');
      writeConfigYamlText(dir, 'version: 3\nimplementer:\n');

      expect(loadConfig(dir).config.implementer).toEqual({ kind: 'cli', tool: 'claude-code' });
    });

    it('rejects a model-only implementer and preserves the config file', () => {
      const dir = join(TMP, 'model-only-implementer');
      const yaml = 'version: 3\nimplementer:\n  model: codellama:13b # keep this model\n';
      writeConfigYamlText(dir, yaml);

      expect(() => loadConfig(dir)).toThrow(
        expect.objectContaining({
          kind: 'config-validation-failed',
          message: expect.stringContaining(
            `implementer.kind: ${CLI_REMEDY} ${API_REMEDY} ${DEFAULT_REMEDY}`,
          ),
        }),
      );
      expect(readFileSync(join(dir, SPLITBRIEF_DIR, 'config.yaml'), 'utf8')).toBe(yaml);
    });

    it('rejects an empty implementer mapping and gives the default remedy', () => {
      const dir = join(TMP, 'empty-implementer');
      writeConfigYaml(dir, { implementer: {} });

      expect(() => loadConfig(dir)).toThrow(
        `implementer.kind: ${CLI_REMEDY} ${API_REMEDY} ${DEFAULT_REMEDY}`,
      );
    });

    it('rejects an API implementer with no provider', () => {
      const dir = join(TMP, 'providerless-implementer');
      writeConfigYaml(dir, { implementer: { kind: 'api' } });

      expect(() => loadConfig(dir)).toThrow(
        `implementer.provider: ${CLI_REMEDY} ${API_REMEDY} ${DEFAULT_REMEDY}`,
      );
    });

    it.each([
      {
        remedy: 'CLI seat',
        invalid: { model: 'sonnet' },
        guidance: CLI_REMEDY,
        repair: { implementer: { kind: 'cli', tool: 'claude-code', model: 'sonnet' } },
        expected: { kind: 'cli', tool: 'claude-code', model: 'sonnet' },
      },
      {
        remedy: 'custom API endpoint',
        invalid: { kind: 'api' },
        guidance: API_REMEDY,
        repair: {
          implementer: {
            kind: 'api',
            provider: 'custom-endpoint',
            service: 'custom-endpoint',
            offering: 'payg',
            apiBase: 'https://api.example.test/v1',
            apiKey: 'fixture-key',
            model: 'vendor/exact-model',
          },
        },
        expected: {
          kind: 'api',
          provider: 'custom-endpoint',
          service: 'custom-endpoint',
          offering: 'payg',
          apiBase: 'https://api.example.test/v1',
          apiKey: 'fixture-key',
          model: 'vendor/exact-model',
        },
      },
      {
        remedy: 'default seat',
        invalid: {},
        guidance: DEFAULT_REMEDY,
        repair: {},
        expected: { kind: 'cli', tool: 'claude-code' },
      },
    ])(
      'loads the $remedy after following the recovery instructions',
      ({ remedy, invalid, guidance, repair, expected }) => {
        const dir = join(TMP, `recover-${remedy}`);
        writeConfigYaml(dir, { implementer: invalid });

        expect(() => loadConfig(dir)).toThrow(guidance);

        writeConfigYaml(dir, repair);
        expect(loadConfig(dir).config.implementer).toMatchObject(expected);
      },
    );

    it('gives implementer recovery instructions without naming local providers', () => {
      const dir = join(TMP, 'implementer-recovery-provider-names');
      writeConfigYaml(dir, { implementer: { kind: 'api' } });

      expect(() => loadConfig(dir)).toThrow(
        /^(?![\s\S]*(?:ollama|lm-studio|llama-cpp))[\s\S]*minimal custom endpoint example/u,
      );
    });

    it('loads the defaults for an explicitly named Ollama implementer', () => {
      const dir = join(TMP, 'explicit-ollama-implementer');
      writeConfigYaml(dir, { implementer: { provider: 'ollama' } });

      expect(loadConfig(dir).config.implementer).toEqual({
        kind: 'api',
        provider: 'ollama',
        service: 'ollama',
        offering: 'local',
        model: 'qwen3-coder:30b',
        apiBase: 'http://localhost:11434/v1',
        temperature: DEFAULT_IMPLEMENTER_TEMPERATURE,
      });
    });

    it('keeps the requested CLI tool and model', () => {
      const dir = join(TMP, 'explicit-cli-implementer');
      const implementer = { kind: 'cli', tool: 'codex', model: 'gpt-5.4-mini' };
      writeConfigYaml(dir, { implementer });

      expect(loadConfig(dir).config.implementer).toEqual(implementer);
    });

    it('routes to the named implementer profile', () => {
      const dir = join(TMP, 'named-implementer');
      const implementer = { kind: 'cli', tool: 'codex', model: 'gpt-5.4-mini' };
      writeConfigYaml(dir, {
        implementerProfiles: { default: 'codex-mini', profiles: { 'codex-mini': implementer } },
      });

      const { config } = loadConfig(dir);
      expect(resolveImplementerProfiles(config).defaultProfile).toMatchObject({
        name: 'codex-mini',
        config: implementer,
      });
    });

    it('leaves the reviewer seat unset when the config has no reviewer block', () => {
      const dir = join(TMP, 'no-reviewer');
      writeConfigYaml(dir, { planner: { kind: 'cli', tool: 'claude-code' } });

      const { config, warnings } = loadConfig(dir);
      expect(config.reviewer).toBeUndefined();
      expect(warnings).toEqual([]);
    });

    it('keeps a configured reviewer block unchanged through the merge', () => {
      const dir = join(TMP, 'with-reviewer');
      writeConfigYaml(dir, {
        reviewer: { kind: 'cli', tool: 'codex', model: 'gpt-5-mini' },
      });

      const { config } = loadConfig(dir);
      expect(config.reviewer).toEqual({ kind: 'cli', tool: 'codex', model: 'gpt-5-mini' });
    });

    it('leaves validation.testCommand undefined when the user did not set it', () => {
      const dir = join(TMP, 'no-test-command');
      writeConfigYaml(dir, {
        validation: { end_checks: true },
      });

      const { config } = loadConfig(dir);
      expect(config.validation.testCommand).toBeUndefined();
    });

    it('keeps a user-set validation.testCommand of "npm test"', () => {
      const dir = join(TMP, 'explicit-npm-test');
      writeConfigYaml(dir, {
        validation: { test_command: 'npm test' },
      });

      const { config } = loadConfig(dir);
      expect(config.validation.testCommand).toBe('npm test');
    });

    it('accepts and ignores a stale shikiTheme field from an old config', () => {
      const dir = join(TMP, 'stale-shiki-theme');
      writeConfigYaml(dir, {
        shiki_theme: 'github-light',
        workflow: { approve: 'none' },
      });

      const { config } = loadConfig(dir);
      expect(config.workflow.approve).toBe('none');
      expect(config).not.toHaveProperty('shikiTheme');
    });

    it('emits no retired keys, but does emit approve, in a fresh default config', () => {
      const config = createDefaultConfig();
      expect(config).not.toHaveProperty('shikiTheme');
      expect(config).not.toHaveProperty('sessions');
      expect(config).not.toHaveProperty('hooks');
      expect(config.workflow).not.toHaveProperty('autoApproveSpec');
      expect(config.workflow).not.toHaveProperty('autoApprovePlan');
      expect(config.workflow).not.toHaveProperty('commitStrategy');
      expect(config.workflow).not.toHaveProperty('git');
      expect(config.workflow).not.toHaveProperty('mode');
      expect(config.workflow.approve).toBe('plan');
    });

    it('does not serialize removed workflow fields when writing a new config', async () => {
      const dir = join(TMP, 'default-no-removed-workflow-fields');
      mkdirSync(dir, { recursive: true });
      await initConfig(dir, createDefaultConfig());

      const written = YAML.parse(
        readFileSync(join(dir, SPLITBRIEF_DIR, 'config.yaml'), 'utf-8'),
      ) as Record<string, unknown>;
      const workflow = written.workflow as Record<string, unknown>;
      expect(workflow.auto_approve_spec).toBeUndefined();
      expect(workflow.auto_approve_plan).toBeUndefined();
      expect(workflow.commit_strategy).toBeUndefined();
      expect(workflow.git).toBeUndefined();
      expect(workflow.mode).toBeUndefined();
      expect(workflow.max_retries).toBeUndefined();
      expect(workflow.approve).toBe('plan');
    });

    it.each(['checkpoint', 'per-task'])(
      'rejects workflow.git.commit_strategy %s at load, naming the key to delete',
      (strategy) => {
        const dir = join(TMP, `retired-commit-strategy-${strategy}`);
        writeConfigYaml(dir, { workflow: { git: { commit_strategy: strategy } } });

        expect(() => loadConfig(dir)).toThrow(
          `workflow.git.commitStrategy: commitStrategy "${strategy}" was removed`,
        );
      },
    );

    it('loads commit_strategy none as inert and omits it on rewrite', () => {
      const dir = join(TMP, 'legacy-commit-strategy-none');
      writeConfigYaml(dir, { workflow: { git: { commit_strategy: 'none' } } });

      const { config } = loadConfig(dir);
      expect(config.workflow.git).toEqual({});

      const rewritten = YAML.parse(writeConfig(dir, config)) as Record<string, unknown>;
      expect((rewritten.workflow as Record<string, unknown>).git).toEqual({});
      expect(loadConfig(dir).config).toEqual(config);
    });

    it('rejects workflow.git.create_branch true at load, saying SPLITBRIEF no longer creates a branch', () => {
      const dir = join(TMP, 'retired-create-branch-true');
      writeConfigYaml(dir, { workflow: { git: { create_branch: true } } });

      expect(() => loadConfig(dir)).toThrow(
        /workflow\.git\.createBranch: .*no longer creates a branch/,
      );
    });

    it('loads workflow.git.create_branch false as inert and omits it on rewrite', () => {
      const dir = join(TMP, 'retired-create-branch-false');
      writeConfigYaml(dir, { workflow: { git: { create_branch: false } } });

      const { config } = loadConfig(dir);
      expect(config.workflow.git ?? {}).not.toHaveProperty('createBranch');

      expect(writeConfig(dir, config)).not.toContain('create_branch');
    });

    it.each(['pre_commit', 'post_commit'])(
      'rejects a populated hooks.%s list at load, naming the key to delete',
      (event) => {
        const dir = join(TMP, `retired-hook-${event}`);
        writeConfigYaml(dir, { hooks: { [event]: [{ command: './scripts/commit.sh' }] } });

        expect(() => loadConfig(dir)).toThrow(`hooks.${event}: ${event} hooks were removed`);
      },
    );

    it('drops empty legacy commit hook lists on load and rewrite, keeping other hooks', () => {
      const dir = join(TMP, 'legacy-empty-commit-hooks');
      writeConfigYaml(dir, {
        hooks: {
          pre_task: [{ command: './scripts/pre-task.sh' }],
          pre_commit: [],
          post_commit: [],
        },
      });

      const { config } = loadConfig(dir);
      expect(Object.keys(config.hooks ?? {})).toEqual(['pre_task']);
      expect(config.hooks?.pre_task?.[0]?.command).toBe('./scripts/pre-task.sh');

      const rewritten = YAML.parse(writeConfig(dir, config)) as Record<string, unknown>;
      expect(Object.keys(rewritten.hooks as Record<string, unknown>)).toEqual(['pre_task']);
      expect(loadConfig(dir).config).toEqual(config);
    });

    it('serializes the default CLI implementer and loads it unchanged', async () => {
      const dir = join(TMP, 'default-cli-implementer');
      mkdirSync(dir, { recursive: true });
      await initConfig(dir, createDefaultConfig());

      const written = YAML.parse(
        readFileSync(join(dir, SPLITBRIEF_DIR, 'config.yaml'), 'utf-8'),
      ) as Record<string, unknown>;
      expect(written.implementer).toEqual({ kind: 'cli', tool: 'claude-code' });
      expect(loadConfig(dir).config).toEqual(createDefaultConfig());
    });

    it('writes the Claude Code planner of a new default config with kind and tool only', async () => {
      const dir = join(TMP, 'default-claude-planner');
      mkdirSync(dir, { recursive: true });
      await initConfig(dir, createDefaultConfig());
      // A CLI runner block has no auth key: the tool runs with the sign-in that it already has.

      const written = YAML.parse(
        readFileSync(join(dir, SPLITBRIEF_DIR, 'config.yaml'), 'utf-8'),
      ) as Record<string, unknown>;
      expect(written.planner).toEqual({ kind: 'cli', tool: 'claude-code' });
      expect(loadConfig(dir).config.planner).toEqual({ kind: 'cli', tool: 'claude-code' });
    });

    it('writes the supplied config, preserves an existing config, and force-replaces it', async () => {
      const dir = join(TMP, 'init-first-save-and-force');
      const file = join(dir, SPLITBRIEF_DIR, 'config.yaml');
      const config = createDefaultConfig();
      config.workflow.approve = 'none';
      mkdirSync(dir, { recursive: true });

      expect(existsSync(file)).toBe(false);
      const result = await initConfig(dir, config);
      expect(loadConfig(dir).config).toEqual(config);
      expect(result.kind).toBe('saved');

      const existing = 'version: 3\nworkflow:\n  mode: quick\n';
      writeFileSync(file, existing);
      await initConfig(dir, config);
      expect(readFileSync(file, 'utf-8')).toBe(existing);

      expect((await initConfig(dir, config, { force: true })).kind).toBe('saved');
      expect(loadConfig(dir).config).toEqual(config);
    });

    it('loads a user-supplied project scope without a sessions block', () => {
      const dir = join(TMP, 'sessions-scope-project');
      writeConfigYaml(dir, {
        sessions: { scope: 'project' },
      });

      const { config } = loadConfig(dir);
      expect(config).not.toHaveProperty('sessions');
    });

    it('rejects the removed sessions.scope global value', () => {
      const dir = join(TMP, 'sessions-scope-global');
      writeConfigYaml(dir, {
        sessions: { scope: 'global' },
      });

      expect(() => loadConfig(dir)).toThrow(/sessions\.scope/);
    });

    it('does not synthesize a sessions block when the user omits one', () => {
      const dir = join(TMP, 'sessions-scope-omitted');
      writeConfigYaml(dir, {});

      const { config } = loadConfig(dir);
      expect(config).not.toHaveProperty('sessions');
    });

    it('preserves defaults for unspecified fields', () => {
      const dir = join(TMP, 'partial');
      writeConfigYaml(dir, {
        implementer: { provider: 'ollama', model: 'deepseek-coder:6.7b' },
      });

      const { config } = loadConfig(dir);
      const defaults = createDefaultConfig();
      expect(config.planner).toEqual(defaults.planner);
      expect(config.validation).toEqual(defaults.validation);
      expect(config.workflow).toEqual(defaults.workflow);
      const configImpl = expectApi(config.implementer);
      expect(configImpl.provider).toBe('ollama');
      expect(configImpl.contextLength).toBeUndefined();
    });

    it('keeps a supplied model when the API implementer names Ollama', () => {
      const dir = join(TMP, 'kind-match');
      writeConfigYaml(dir, {
        implementer: { kind: 'api', provider: 'ollama', model: 'llama3' },
      });

      const { config } = loadConfig(dir);
      expect(config.implementer.kind).toBe('api');
      const implementer = expectApi(config.implementer);
      expect(implementer.model).toBe('llama3');
      expect(implementer.contextLength).toBeUndefined();
      expect(implementer.temperature).toBe(DEFAULT_IMPLEMENTER_TEMPERATURE);
    });
  });
});
