import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { getIsolationStrategy } from '../accessors/values.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './io.js';
import { SPLITBRIEF_DIR } from '../../paths.js';
import { expectCli } from '#testing/helpers/config-narrowing.js';
import {
  optionalSectionsYaml,
  writeConfigYaml,
  writeConfigYamlText,
} from '#testing/helpers/config-io.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';

let TMP: string;

beforeAll(() => {
  TMP = createTempDir('config-io-merge');
});

afterAll(() => {
  cleanupTempDir(TMP);
});

describe('config loading', () => {
  describe('loadConfig', () => {
    it('loads YAML config and merges with defaults', () => {
      const dir = join(TMP, 'with-config');
      writeConfigYaml(dir, {
        implementer: { model: 'codellama:13b' },
      });

      const { config } = loadConfig(dir);
      expect(config.implementer.model).toBe('codellama:13b');
      expect(expectCli(config.planner).tool).toBe('claude-code');
    });

    it('loads a pre-S3 workflow block with one notice per retired key', () => {
      const dir = join(TMP, 'pre-s3-workflow');
      writeConfigYamlText(
        dir,
        [
          'version: 3',
          'planner:',
          '  kind: cli',
          '  tool: claude-code',
          '  model: claude-opus-5-5',
          '  effort: medium',
          'reviewer:',
          '  kind: cli',
          '  tool: codex',
          '  model: gpt-6-astra',
          '  effort: medium',
          'implementer:',
          '  kind: cli',
          '  tool: opencode',
          '  model: opencode-go/deepseek-v4.1-flash',
          '  variant: max',
          'validation:',
          '  typecheck: true',
          '  lint: true',
          '  test: true',
          'workflow:',
          '  approve: all',
          '  max_retries: 3',
          '  mode: standard',
          '  task_review: none',
          '',
        ].join('\n'),
      );

      const { config, warnings } = loadConfig(dir);

      expect(config.workflow.approve).toBe('plan');
      expect(warnings.filter((w) => w.includes('was retired'))).toEqual([
        'workflow.mode was retired and is ignored: every run plans in one session. Delete workflow.mode.',
        'workflow.approve "all" was retired; using "plan": the plan waits for your approval before the build. Set approve to plan or none.',
        'workflow.task_review was retired and is ignored: the build no longer stops for your review after each brief. Delete workflow.task_review.',
        'workflow.max_retries was retired and is ignored: the planner decides every retry. Delete workflow.max_retries.',
        ...['typecheck', 'lint', 'test'].map(
          (name) =>
            `validation.${name} was retired and is ignored: the plan names the project gate, and validation.end_checks turns it on or off. Delete validation.${name}.`,
        ),
      ]);
      expect(config.validation.endChecks).toBe(true);
    });

    it('ignores a retired codebase block and reports it once', () => {
      const dir = join(TMP, 'retired-codebase');
      writeConfigYaml(dir, { codebase: { enabled: true, token_budget: 1234 } });

      const { config, warnings } = loadConfig(dir);

      expect(warnings.filter((warning) => warning.includes('codebase'))).toEqual([
        'codebase was retired and is ignored. Delete codebase.',
      ]);
      expect(config).not.toHaveProperty('codebase');
    });

    it('preserves schema-supported optional top-level sections while merging defaults', () => {
      const dir = join(TMP, 'optional-sections');
      writeConfigYaml(dir, {
        implementer: { model: 'codellama:13b' },
        ...optionalSectionsYaml(),
      });

      const { config } = loadConfig(dir);

      expect(config.hooks?.pre_task?.[0]).toMatchObject({ command: './scripts/pre-task.sh' });
      expect(config.palette?.customActions?.[0]).toMatchObject({
        id: 'refresh-docs',
        label: 'Refresh docs',
        command: '/refresh',
      });
      expect(config.approval).toEqual({ feedRejectionsToPlanner: false });
    });

    it('preserves hook event and option keys from YAML', () => {
      const dir = join(TMP, 'hooks-snake-case');
      writeConfigYaml(dir, {
        implementer: { model: 'codellama:13b' },
        hooks: {
          pre_task: [
            {
              command: './scripts/pre-task.sh',
              timeout_ms: 5000,
              on_failure: 'block',
            },
          ],
        },
      });

      const { config } = loadConfig(dir);

      expect(config.hooks?.pre_task?.[0]).toMatchObject({
        command: './scripts/pre-task.sh',
        timeout_ms: 5000,
        on_failure: 'block',
      });
    });

    it('accepts camelCase hook keys from YAML', () => {
      const dir = join(TMP, 'nested-camel-case');
      writeConfigYaml(dir, {
        implementer: { model: 'codellama:13b' },
        hooks: {
          preTask: [
            {
              command: './scripts/pre-task.sh',
              timeoutMs: 5000,
              onFailure: 'block',
            },
          ],
        },
      });

      const { config } = loadConfig(dir);

      expect(config.hooks?.pre_task?.[0]).toMatchObject({
        command: './scripts/pre-task.sh',
        timeout_ms: 5000,
        on_failure: 'block',
      });
    });

    it('rejects a retired git.commitStrategy from YAML at its nested path', () => {
      const dir = join(TMP, 'git-commit-strategy');
      writeConfigYaml(dir, {
        workflow: { max_retries: 3, git: { commit_strategy: 'per-task' } },
      });

      expect(() => loadConfig(dir)).toThrow(
        'workflow.git.commitStrategy: commitStrategy "per-task" was removed',
      );
    });

    it.each([
      { field: 'auto_approve_spec', value: true, path: 'workflow.autoApproveSpec' },
      { field: 'auto_approve_plan', value: true, path: 'workflow.autoApprovePlan' },
      { field: 'commit_strategy', value: 'per-task', path: 'workflow.commitStrategy' },
    ])('rejects the removed workflow.$field field and names $path', ({ field, value, path }) => {
      const dir = join(TMP, `removed-workflow-${field}`);
      writeConfigYaml(dir, { workflow: { max_retries: 3, [field]: value } });

      expect(() => loadConfig(dir)).toThrow(`${path}: Unknown config key`);
    });

    it('rejects the removed workflow.persist_transcript field', () => {
      const dir = join(TMP, 'removed-workflow-persist-transcript');
      writeConfigYaml(dir, { workflow: { max_retries: 3, persist_transcript: false } });

      expect(() => loadConfig(dir)).toThrow('workflow.persistTranscript: Unknown config key');
    });

    it('rejects the removed hooks.builtin block', () => {
      const dir = join(TMP, 'removed-hooks-builtin');
      writeConfigYaml(dir, { hooks: { builtin: { snapshots: false } } });

      expect(() => loadConfig(dir)).toThrow('hooks.builtin: Unknown config key');
    });

    it('rejects the removed pre_compact hook event', () => {
      const dir = join(TMP, 'removed-hook-pre-compact');
      writeConfigYaml(dir, { hooks: { pre_compact: [{ command: './scripts/compact.sh' }] } });

      expect(() => loadConfig(dir)).toThrow('hooks.pre_compact: Unknown config key');
    });

    it.each([
      { spelling: 'allowed_paths', list: [], label: 'empty' },
      { spelling: 'allowed_paths', list: ['package.json'], label: 'populated' },
      { spelling: 'allowedPaths', list: [], label: 'empty' },
      { spelling: 'allowedPaths', list: ['package.json'], label: 'populated' },
    ])(
      'retires $spelling with one notice and no effective allowedPaths ($label list)',
      ({ spelling, list, label }) => {
        const dir = join(TMP, `retired-${spelling}-${label}`);
        writeConfigYaml(dir, { approval: { [spelling]: list, feed_rejections_to_planner: false } });

        const { config, warnings } = loadConfig(dir);

        expect(warnings.filter((warning) => warning.includes('approval.allowed'))).toEqual([
          'approval.allowed_paths was retired and is ignored. Remove approval.allowed_paths or approval.allowedPaths from your config.',
        ]);
        expect(config.approval).toEqual({ feedRejectionsToPlanner: false });
      },
    );

    it('has no allowed paths notice when the key is absent', () => {
      const dir = join(TMP, 'no-allowed-paths');
      writeConfigYaml(dir, { approval: { feed_rejections_to_planner: false } });

      const { config, warnings } = loadConfig(dir);

      expect(warnings.filter((warning) => warning.includes('approval.allowed'))).toEqual([]);
      expect(config.approval).toEqual({ feedRejectionsToPlanner: false });
    });

    it('rejects an unrelated unknown approval key alongside retired allowed paths', () => {
      const dir = join(TMP, 'retired-paths-unknown-key');
      writeConfigYaml(dir, { approval: { allowed_paths: ['package.json'], unknown_key: true } });

      expect(() => loadConfig(dir)).toThrow('approval.unknownKey: Unknown config key');
    });

    it('rejects the removed approval.headless field', () => {
      const dir = join(TMP, 'removed-approval-headless');
      writeConfigYaml(dir, { approval: { headless: true } });

      expect(() => loadConfig(dir)).toThrow('approval.headless: Unknown config key');
    });

    it.each(['ask', 'always'])(
      'loads the retired validation.approve_checks %s with exactly one notice',
      (value) => {
        const dir = join(TMP, `approve-checks-${value}`);
        writeConfigYaml(dir, { validation: { approve_checks: value } });

        const { warnings } = loadConfig(dir);

        expect(warnings.filter((w) => w.includes('was retired'))).toEqual([
          'validation.approve_checks was retired and is ignored: the plan names the project gate, and the plan card shows it. Delete validation.approve_checks.',
        ]);
      },
    );

    it.each([
      ['planner', { planner: { kind: 'shell', command: './plan', args: ['{prompt}'] } }],
      ['reviewer', { reviewer: { kind: 'agent', command: './review', args: ['--task={prompt}'] } }],
      [
        'implementer',
        { implementer: { kind: 'agent', command: './build', args: ['{prompt}'], model: 'm' } },
      ],
      [
        'implementerProfiles.profiles.fast',
        {
          implementer_profiles: {
            default: 'fast',
            profiles: {
              fast: { kind: 'shell', command: './fast', args: ['{prompt}'], model: 'm' },
            },
          },
        },
      ],
      [
        'customCommands.review',
        {
          custom_commands: {
            review: {
              label: 'Review',
              contract: 'output',
              executable: '/usr/bin/review',
              argv: ['--prompt', '{prompt}'],
            },
          },
        },
      ],
    ] as const)('refuses to load a config that puts {prompt} in the %s command', (path, yaml) => {
      const dir = join(TMP, `prompt-placeholder-${path}`);
      writeConfigYaml(dir, yaml);

      expect(() => loadConfig(dir)).toThrow(
        new RegExp(
          `${path.replaceAll('.', '\\.')}\\.(args|argv)\\S*: \\{prompt\\} is not supported; SPLITBRIEF sends the prompt on stdin`,
        ),
      );
    });

    it('rejects the removed sessions.scope global value', () => {
      const dir = join(TMP, 'removed-sessions-scope-global');
      writeConfigYaml(dir, { sessions: { scope: 'global' } });

      expect(() => loadConfig(dir)).toThrow(/sessions\.scope/);
    });

    it.each([
      { slug: 'otel', path: 'otel', yaml: { otel: { enabled: true, service_name: 'sb-test' } } },
      { slug: 'snapshots', path: 'snapshots', yaml: { snapshots: { auto: { pre_task: true } } } },
      { slug: 'trust', path: 'trust', yaml: { trust: { custom_renderers: true } } },
      {
        slug: 'planner-estimate-review',
        path: 'plannerEstimateReview',
        yaml: { planner_estimate_review: true },
      },
      {
        slug: 'auto-split-overflow',
        path: 'autoSplitOverflow',
        yaml: { auto_split_overflow: true },
      },
    ])('rejects the removed top-level $path key on its own', ({ slug, path, yaml }) => {
      const dir = join(TMP, `removed-top-level-${slug}`);
      writeConfigYaml(dir, yaml);

      expect(() => loadConfig(dir)).toThrow(`${path}: Unknown config key`);
    });

    it('names every removed top-level key in one load error', () => {
      const dir = join(TMP, 'removed-top-level-keys');
      writeConfigYaml(dir, {
        otel: { enabled: true, service_name: 'splitbrief-test' },
        snapshots: { auto: { pre_task: true } },
        trust: { custom_renderers: true },
        planner_estimate_review: true,
        auto_split_overflow: true,
      });

      let message = '';
      try {
        loadConfig(dir);
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      const removed = ['otel', 'snapshots', 'trust', 'plannerEstimateReview', 'autoSplitOverflow'];
      for (const key of removed) {
        expect(message).toContain(`${key}: Unknown config key`);
      }
    });

    it('still tolerates a stale top-level key no release ever removed', () => {
      const dir = join(TMP, 'stale-top-level-key');
      writeConfigYaml(dir, { theme: 'terminal' });

      expect(Object.keys(loadConfig(dir).config)).not.toContain('theme');
    });

    it('names the nested path when workflow.git carries an unknown key', () => {
      const dir = join(TMP, 'unknown-workflow-git-key');
      writeConfigYaml(dir, {
        workflow: { git: { commit_strategy: 'none', auto_push: true } },
      });

      expect(() => loadConfig(dir)).toThrow('workflow.git.autoPush: Unknown config key');
    });

    const sessionClaude = { kind: 'cli', tool: 'claude-code', auth_channel: 'session' };
    const unknownKey =
      'Unknown config key — remove it or use the current spelling from docs/CONFIGURATION.md.';
    it.each([
      ['planner', { planner: sessionClaude }, `planner.authChannel: ${unknownKey}`],
      ['reviewer', { reviewer: sessionClaude }, `reviewer.authChannel: ${unknownKey}`],
      ['implementer', { implementer: sessionClaude }, `implementer.authChannel: ${unknownKey}`],
      [
        'implementerProfiles.profiles.fast',
        { implementer_profiles: { default: 'fast', profiles: { fast: sessionClaude } } },
        `implementerProfiles.profiles.fast.authChannel: ${unknownKey}`,
      ],
    ] as const)('refuses to load auth_channel on a CLI runner in %s', (place, yaml, message) => {
      const dir = join(TMP, `removed-auth-channel-${place}`);
      writeConfigYaml(dir, yaml);

      expect(() => loadConfig(dir)).toThrow(message);
    });

    it('accepts every current workflow field', () => {
      const dir = join(TMP, 'workflow-full-surface');
      writeConfigYaml(dir, {
        workflow: {
          approve: 'plan',
          compaction_threshold: 50,
          compaction_format: 'structured',
        },
      });

      expect(loadConfig(dir).config.workflow).toEqual({
        approve: 'plan',
        review: 'end',
        compactionThreshold: 50,
        compactionFormat: 'structured',
      });
    });

    it('deep merges nested objects', () => {
      const dir = join(TMP, 'deep-merge');
      writeConfigYaml(dir, {
        planner: { kind: 'cli', tool: 'codex' },
        implementer: { temperature: 0.7 },
        validation: { testCommand: 'make test' },
        workflow: { approve: 'none' },
      });

      const { config } = loadConfig(dir);
      expect(expectCli(config.planner).tool).toBe('codex');
      expect(config.implementer.temperature).toBe(0.7);
      expect((config.implementer as { provider: string }).provider).toBe('ollama');
      expect(config.validation.testCommand).toBe('make test');
      expect(config.validation.endChecks).toBe(true);
      expect(config.workflow.approve).toBe('none');
      expect(getIsolationStrategy(config)).toBe('worktree');
    });

    it.each([
      ['1', 1],
      ['2', 2],
      ['99', 99],
    ])('rejects config version %s', (_label, version) => {
      const dir = join(TMP, `unsupported-version-${String(version)}`);
      writeConfigYaml(dir, { version, implementer: { model: 'codellama:13b' } });

      expect(() => loadConfig(dir)).toThrow(/Unsupported config version: .*Supported: 3/s);
    });

    it('rejects a config without a version', () => {
      const dir = join(TMP, 'missing-version');
      const splitbriefDir = join(dir, SPLITBRIEF_DIR);
      mkdirSync(splitbriefDir, { recursive: true });
      writeFileSync(join(splitbriefDir, 'config.yaml'), 'implementer:\n  model: llama3\n', 'utf-8');

      expect(() => loadConfig(dir)).toThrow(/Unsupported config version: undefined/);
    });

    it('leaves workflow.isolation unset when the file does not name it, which reads as worktree', () => {
      const dir = join(TMP, 'pre-isolation-config');
      writeConfigYaml(dir, { workflow: { max_retries: 3 } });

      const { config } = loadConfig(dir);
      expect(config.workflow.isolation).toBeUndefined();
      expect(getIsolationStrategy(config)).toBe('worktree');
    });

    it('loads a workflow block without mode with no mode and no notice', () => {
      const dir = join(TMP, 'workflow-without-mode');
      const splitbriefDir = join(dir, SPLITBRIEF_DIR);
      mkdirSync(splitbriefDir, { recursive: true });
      writeFileSync(
        join(splitbriefDir, 'config.yaml'),
        [
          'version: 3',
          'planner:',
          '  kind: cli',
          '  tool: claude-code',
          'implementer:',
          '  kind: api',
          '  provider: ollama',
          '  apiBase: http://localhost:11434/v1',
          '  model: qwen2.5-coder:7b',
          'workflow:',
          '  approve: plan',
        ].join('\n'),
        'utf-8',
      );

      const { config, warnings } = loadConfig(dir);
      expect(config.workflow).not.toHaveProperty('mode');
      expect(warnings.filter((warning) => warning.includes('was retired'))).toEqual([]);
    });
  });
});
