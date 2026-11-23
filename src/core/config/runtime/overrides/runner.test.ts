import { describe, it, expect, vi, afterEach } from 'vitest';
import { applyCLIOverrides } from './apply.js';
import { buildRunnerConfig } from '../build-runner.js';
import { applyRunnerOverrides, existingToOpts } from './runner.js';
import type { Config } from '../../../schemas/config.js';
import type { PlannerConfig } from '../../../schemas/runner/planner.js';
import type { ImplementerConfig } from '../../../schemas/runner/implementer.js';
import { resolveImplementerProfiles } from '../../accessors/implementer-profiles.js';
import { makeConfig } from '#testing/helpers/factories/config.js';

const baseConfig: Config = makeConfig({ workflow: { approve: 'plan' } });

describe('split seat tool flags', () => {
  it.each(['planner', 'implementer', 'reviewer'] as const)(
    'diagnoses claud-code on the %s flag and suggests claude-code',
    (role) => {
      expect(() => applyCLIOverrides(baseConfig, { [role]: { tool: 'claud-code' } })).toThrow(
        "unknown tool 'claud-code' — did you mean claude-code?",
      );
    },
  );

  it('reports a distant tool name without inventing a suggestion', () => {
    expect(() => applyCLIOverrides(baseConfig, { planner: { tool: 'utterly-unrelated' } })).toThrow(
      /^unknown tool 'utterly-unrelated'$/,
    );
  });

  it('does not suggest an unlisted CLI tool', () => {
    expect(() => applyCLIOverrides(baseConfig, { planner: { tool: 'copilt' } })).toThrow(
      /^unknown tool 'copilt'$/,
    );
  });

  it('uses an explicitly supplied custom API base, even for a name near a CLI ID', () => {
    const apiBase = 'https://custom.example.test/v1';
    expect(
      applyCLIOverrides(baseConfig, {
        planner: { tool: 'claud-code', apiBase, model: 'fixture-model' },
      }).config.planner,
    ).toMatchObject({ kind: 'api', provider: 'claud-code', apiBase });
  });
});

const format = { outputFormat: 'jsonl' } as const;

it.each([
  { seat: 'planner', kind: 'cli', runner: { kind: 'cli', tool: 'opencode' } },
  { seat: 'implementer', kind: 'cli', runner: { kind: 'cli', tool: 'opencode' } },
  { seat: 'reviewer', kind: 'cli', runner: { kind: 'cli', tool: 'opencode' } },
  { seat: 'planner', kind: 'shell', runner: { kind: 'shell', command: 'node' } },
  { seat: 'implementer', kind: 'agent', runner: { kind: 'agent', command: 'node', model: 'test' } },
  { seat: 'reviewer', kind: 'shell', runner: { kind: 'shell', command: 'node' } },
] as const)('routes $seat-output-format by effective runner kind ($kind)', ({ seat, runner }) => {
  const apply = () => applyCLIOverrides(makeConfig({ [seat]: runner }), { [seat]: format });
  if (runner.kind === 'cli') {
    expect(apply).toThrow(new RegExp(`--${seat}-output-format.+Remove`, 'i'));
  } else {
    expect(apply().config[seat]).toMatchObject(format);
  }
});

it('routes implementer-output-format by effective runner kind (API)', () => {
  expect(() => applyCLIOverrides(baseConfig, { implementer: format })).toThrow(
    /--implementer-output-format.+Remove/i,
  );
});

it('routes reviewer-output-format by effective runner kind (inherited REVIEW)', () => {
  const config = makeConfig({ planner: { kind: 'cli', tool: 'opencode' } });
  expect(() => applyCLIOverrides(config, { reviewer: format })).toThrow(
    /--reviewer-output-format.+Remove/i,
  );
});

it('routes implementer-output-format by effective runner kind (changed runner)', () => {
  const config = makeConfig({
    implementer: { kind: 'agent', command: 'node', model: 'test', outputFormat: 'text' },
  });
  const selected = { tool: 'opencode' };
  expect(() => applyCLIOverrides(config, { implementer: { ...selected, ...format } })).toThrow(
    /--implementer-output-format.+Remove/i,
  );
  expect(applyCLIOverrides(config, { implementer: selected }).config.implementer).toEqual(
    expect.objectContaining({ kind: 'cli', tool: 'opencode' }),
  );
  expect(
    applyCLIOverrides(config, { implementer: selected }).config.implementer,
  ).not.toHaveProperty('outputFormat');
});

const commonGeneration = {
  customModels: ['model-primary', 'model-fallback'],
  contextLength: 131_072,
  timeout: 240_000,
  effort: 'high' as const,
};

const plannerCapabilities = {
  supportsSessionResume: false,
  supportsEffort: false,
  supportsImages: false,
  supportsSelfSummarisation: true,
};

const watchdogs = { idleWarnMs: 90_000, idleKillMs: 600_000 };

const sameTargetCases: readonly (
  | { role: 'planner'; existing: PlannerConfig }
  | { role: 'implementer'; existing: ImplementerConfig }
)[] = [
  {
    role: 'planner',
    existing: {
      kind: 'cli',
      tool: 'claude-code',
      model: 'claude-opus-4-6',
      args: ['--permission-mode', 'plan'],
      ...watchdogs,
      ...commonGeneration,
    },
  },
  {
    role: 'planner',
    existing: {
      kind: 'api',
      provider: 'custom-endpoint',
      service: 'custom-endpoint',
      offering: 'payg',
      apiBase: 'https://api.example.test/v1',
      apiKey: 'test-key',
      model: 'anthropic/claude-opus-4.6',
      ...commonGeneration,
    },
  },
  {
    role: 'planner',
    existing: {
      kind: 'shell',
      command: 'planner-shell',
      args: ['--json'],
      outputFormat: 'jsonl',
      capabilities: plannerCapabilities,
      model: 'shell-planner-model',
      ...watchdogs,
      ...commonGeneration,
    },
  },
  {
    role: 'planner',
    existing: {
      kind: 'agent',
      command: 'planner-agent',
      args: ['--verbose'],
      outputFormat: 'text',
      capabilities: plannerCapabilities,
      model: 'agent-planner-model',
      ...watchdogs,
      ...commonGeneration,
    },
  },
  {
    role: 'implementer',
    existing: {
      kind: 'cli',
      tool: 'codex',
      args: ['--sandbox', 'workspace-write'],
      ...watchdogs,
      ...commonGeneration,
    },
  },
  {
    role: 'implementer',
    existing: {
      kind: 'api',
      provider: 'custom-endpoint',
      service: 'custom-endpoint',
      offering: 'payg',
      apiBase: 'https://api.example.test/v1',
      apiKey: 'test-key',
      model: 'qwen/qwen3-coder',
      ...commonGeneration,
    },
  },
  {
    role: 'implementer',
    existing: {
      kind: 'shell',
      command: 'implementer-shell',
      args: ['--apply'],
      outputFormat: 'text',
      model: 'shell-implementer-model',
      ...watchdogs,
      ...commonGeneration,
    },
  },
  {
    role: 'implementer',
    existing: {
      kind: 'agent',
      command: 'implementer-agent',
      args: ['--apply'],
      outputFormat: 'jsonl',
      model: 'agent-implementer-model',
      ...watchdogs,
      ...commonGeneration,
    },
  },
];

describe('same target runner rebuilds', () => {
  it.each(sameTargetCases)('preserves the complete $role $existing.kind config', (testCase) => {
    const opts = { ...existingToOpts(testCase.existing), existing: testCase.existing };
    const rebuilt =
      testCase.role === 'planner'
        ? buildRunnerConfig('planner', opts)
        : buildRunnerConfig('implementer', opts);

    expect(rebuilt).toEqual(testCase.existing);
  });

  it.each(sameTargetCases)(
    'changes only the model for a complete $role $existing.kind config',
    (testCase) => {
      const model = 'same-target-model-override';
      const rebuilt =
        testCase.role === 'planner'
          ? applyCLIOverrides(makeConfig({ planner: testCase.existing }), {
              planner: { model },
            }).config.planner
          : applyCLIOverrides(makeConfig({ implementer: testCase.existing }), {
              implementer: { model },
            }).config.implementer;

      expect(rebuilt).toEqual({ ...testCase.existing, model });
    },
  );
});

describe('applyCLIOverrides — unusable provider overrides', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ...sameTargetCases.filter((testCase) => testCase.existing.kind !== 'api'),
    ...sameTargetCases
      .filter((testCase) => testCase.role === 'planner' && testCase.existing.kind !== 'api')
      .map((testCase) => ({ ...testCase, role: 'reviewer' as const })),
  ])(
    'ignores an API base override on the $role $existing.kind seat without changing it',
    ({ role, existing }) => {
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      const config = makeConfig({ [role]: existing });

      const result = applyCLIOverrides(config, {
        [role]: { apiBase: 'https://ignored.example.test/v1' },
      });

      expect(result.config).toBe(config);
      expect(result.ignoredFlags).toEqual([
        {
          notice: `--${role}-api-base is ignored: the ${role} '${existing.kind}' runner does not use it.`,
          fix: 'Remove the flag from the command.',
        },
      ]);
      expect(stderr).not.toHaveBeenCalled();
    },
  );

  it('keeps the inherited reviewer when its API base override is ignored', () => {
    expect(
      applyCLIOverrides(baseConfig, { reviewer: { apiBase: 'https://ignored.example.test/v1' } })
        .config,
    ).toBe(baseConfig);
  });

  it.each(['planner', 'implementer', 'reviewer'] as const)(
    'updates the API base on an existing API %s without changing its provider',
    (role) => {
      const existing = sameTargetCases.find(
        (testCase) => testCase.existing.kind === 'api',
      )?.existing;
      if (existing === undefined) throw new Error('missing API runner fixture');
      const config = makeConfig({ [role]: existing });
      const apiBase = 'https://replacement.example.test/v1';

      const result = applyCLIOverrides(config, { [role]: { apiBase } });

      expect(result.config[role]).toEqual({ ...existing, apiBase });
      expect(result.ignoredFlags).toEqual([]);
    },
  );

  it('warns when --implementer-api-key-env is supplied for a CLI runner', () => {
    const { ignoredFlags } = applyCLIOverrides(baseConfig, {
      implementer: {
        tool: 'claude-code',
        model: 'claude-sonnet-4-5',
        apiKey: 'env:FOO',
      },
    });
    expect(ignoredFlags).toEqual([
      {
        notice: expect.stringMatching(/^--implementer-api-key-env is ignored/),
        fix: 'Remove the flag from the command.',
      },
    ]);
  });

  it('warns when --planner-api-base is supplied for a CLI runner', () => {
    const { ignoredFlags } = applyCLIOverrides(baseConfig, {
      planner: {
        tool: 'claude-code',
        apiBase: 'https://example.com/v1',
      },
    });
    expect(ignoredFlags).toEqual([
      {
        notice: expect.stringMatching(/^--planner-api-base is ignored/),
        fix: 'Remove the flag from the command.',
      },
    ]);
  });

  it('names the CLI identity and the YAML route when API flags collide with a CLI tool id', () => {
    const result = applyCLIOverrides(baseConfig, {
      implementer: {
        tool: 'opencode',
        model: 'opencode/test-model',
        apiBase: 'https://my-endpoint.example/v1',
        apiKey: 'env:MY_KEY',
      },
    });
    const output = result.ignoredFlags.map((flag) => flag.notice).join('\n');

    expect(result.config.implementer).toEqual({
      kind: 'cli',
      tool: 'opencode',
      model: 'opencode/test-model',
    });
    expect(output).toMatch(
      /--implementer-api-base is ignored: 'opencode' selects the OpenCode CLI runner/,
    );
    expect(output).toMatch(
      /--implementer-api-key-env is ignored: 'opencode' selects the OpenCode CLI runner/,
    );
    expect(output).toMatch(/implementer\.kind: api in splitbrief\.yaml/);
  });

  it('does not warn when api-key-env is supplied for an API runner', () => {
    const { ignoredFlags } = applyCLIOverrides(baseConfig, {
      implementer: {
        tool: 'ollama',
        model: 'qwen2.5-coder:7b',
        apiBase: 'http://localhost:11434/v1',
        apiKey: 'env:OLLAMA_LOCAL_API_KEY',
      },
    });
    expect(ignoredFlags).toEqual([]);
  });
});

describe('applyCLIOverrides — runner commands', () => {
  it('uses shell config for planner command override without explicit tool', () => {
    const { config: result } = applyCLIOverrides(baseConfig, {
      planner: { command: 'custom-planner' },
    });

    expect(result.planner.kind).toBe('shell');
    if (result.planner.kind === 'shell') {
      expect(result.planner.command).toBe('custom-planner');
    }
  });

  it('uses shell config for implementer command override without explicit tool', () => {
    const { config: result } = applyCLIOverrides(baseConfig, {
      implementer: { command: 'custom-implementer', model: 'custom-model' },
    });

    expect(result.implementer.kind).toBe('shell');
    if (result.implementer.kind === 'shell') {
      expect(result.implementer.command).toBe('custom-implementer');
      expect(result.implementer.model).toBe('custom-model');
    }
  });

  it('carries auto to a different target while resetting source state', () => {
    const config = makeConfig({
      implementer: {
        kind: 'api',
        provider: 'custom-endpoint',
        service: 'custom-endpoint',
        offering: 'payg',
        apiBase: 'https://api.example.test/v1',
        apiKey: 'test-key',
        model: 'anthropic/claude-opus-4.6',
        customModels: ['anthropic/claude-opus-4.6', 'source-only-model'],
        effort: 'high',
      },
    });

    const { config: automatic } = applyCLIOverrides(config, {
      implementer: { tool: 'copilot', model: 'auto' },
    });

    expect(automatic.implementer).toEqual({ kind: 'cli', tool: 'copilot', model: 'auto' });

    const { config: result } = applyCLIOverrides(config, { implementer: { tool: 'copilot' } });

    expect(result.implementer).toEqual({ kind: 'cli', tool: 'copilot' });
  });

  it('keeps every other field when --model auto lands on the current target', () => {
    const config = makeConfig({
      implementer: {
        kind: 'cli',
        tool: 'codex',
        model: 'gpt-5.4',
        customModels: ['gpt-5.4', 'gpt-5-codex'],
        effort: 'high',
        contextLength: 250_000,
      },
    });

    const { config: result } = applyCLIOverrides(config, { implementer: { model: 'auto' } });

    expect(result.implementer).toEqual({
      ...config.implementer,
      model: 'auto',
    });
  });

  it('preserves a configured variant through an unrelated runner override', () => {
    const config = makeConfig({
      implementer: {
        kind: 'cli',
        tool: 'opencode',
        model: 'openai/gpt-5.6-luna',
        variant: 'my-preset',
      },
    });

    const { config: result } = applyCLIOverrides(config, {
      implementer: { model: 'openai/gpt-5.6-mini' },
    });

    expect(result.implementer).toEqual({
      kind: 'cli',
      tool: 'opencode',
      model: 'openai/gpt-5.6-mini',
      variant: 'my-preset',
    });
  });

  it('applies API base and env API key overrides to API implementers', () => {
    const { config: result } = applyCLIOverrides(baseConfig, {
      implementer: {
        tool: 'ollama',
        model: 'qwen2.5-coder:7b',
        apiBase: 'http://127.0.0.1:22000/v1',
        apiKey: 'env:OLLAMA_LOCAL_API_KEY',
        contextLength: 131_072,
      },
    });

    expect(result.implementer).toMatchObject({
      kind: 'api',
      provider: 'ollama',
      model: 'qwen2.5-coder:7b',
      apiBase: 'http://127.0.0.1:22000/v1',
      apiKey: 'env:OLLAMA_LOCAL_API_KEY',
      contextLength: 131_072,
    });
  });

  it('applies args and output format overrides to CLI implementers', () => {
    const { config: result } = applyCLIOverrides(baseConfig, {
      implementer: {
        tool: 'opencode',
        model: 'opencode/test-cheap-model',
        args: ['--reasoning', 'medium'],
      },
    });

    expect(result.implementer).toMatchObject({
      kind: 'cli',
      tool: 'opencode',
      model: 'opencode/test-cheap-model',
      args: ['--reasoning', 'medium'],
    });
  });

  it('updates the default implementer profile when profiles are configured', () => {
    const config = makeConfig({
      implementerProfiles: {
        default: 'local-qwen',
        profiles: {
          'cloud-cheap': {
            kind: 'api',
            provider: 'custom-endpoint',
            apiBase: 'https://api.example.test/v1',
            apiKey: 'test-key',
            model: 'qwen/qwen3-coder',
          },
          'local-qwen': {
            kind: 'api',
            provider: 'ollama',
            apiBase: 'http://localhost:11434/v1',
            model: 'qwen2.5-coder:7b',
            label: 'Local Qwen',
          },
        },
      },
    });

    const { config: result } = applyCLIOverrides(config, {
      implementer: {
        tool: 'opencode',
        model: 'opencode/test-cheap-model',
        args: ['--reasoning', 'medium'],
        contextLength: 131_072,
      },
    });
    const resolved = resolveImplementerProfiles(result);

    expect(resolved.defaultProfile).toMatchObject({
      name: 'local-qwen',
      label: 'Local Qwen',
      capabilities: { writesFiles: 'direct' },
      config: {
        kind: 'cli',
        tool: 'opencode',
        model: 'opencode/test-cheap-model',
        args: ['--reasoning', 'medium'],
        contextLength: 131_072,
      },
    });
    expect(
      resolved.profiles.find((profile) => profile.name === 'cloud-cheap')?.config,
    ).toMatchObject({
      kind: 'api',
      provider: 'custom-endpoint',
    });
  });

  it('applies planner runner fields without changing implementer config', () => {
    const { config: result } = applyCLIOverrides(baseConfig, {
      planner: {
        tool: 'custom-endpoint',
        model: 'claude-sonnet-4-5',
        apiBase: 'https://api.example.test/v1',
        apiKey: 'test-key',
        contextLength: 200_000,
      },
    });

    expect(result.planner).toMatchObject({
      kind: 'api',
      provider: 'custom-endpoint',
      model: 'claude-sonnet-4-5',
      apiBase: 'https://api.example.test/v1',
      apiKey: 'test-key',
      contextLength: 200_000,
    });
    expect(result.implementer).toEqual(baseConfig.implementer);
  });

  it('applies reviewer runner fields without changing the planner', () => {
    const { config: result } = applyRunnerOverrides(
      'reviewer',
      { tool: 'codex', model: 'gpt-5.4' },
      baseConfig,
    );

    expect(result.reviewer).toMatchObject({ kind: 'cli', tool: 'codex', model: 'gpt-5.4' });
    expect(result.planner).toEqual(baseConfig.planner);
  });

  it('writes the review seat when --reviewer names the planner tool', () => {
    const { config: result } = applyRunnerOverrides(
      'reviewer',
      { tool: 'claude-code' },
      baseConfig,
    );

    expect(result.reviewer).toMatchObject({ kind: 'cli', tool: 'claude-code' });
  });

  it('leaves the review seat with the planner when the reviewer override is discarded', () => {
    const { config: result } = applyRunnerOverrides(
      'reviewer',
      { apiKey: 'env:MY_KEY' },
      baseConfig,
    );

    expect(result.reviewer).toBeUndefined();
  });

  it('names the reviewer seat when a reviewer override fails validation', () => {
    expect(() => applyRunnerOverrides('reviewer', { tool: 'shell' }, baseConfig)).toThrow(
      /reviewer shell kind/,
    );
  });
});

it('requires a separate reviewer to set the format when REVIEW inherits a command', () => {
  for (const kind of ['shell', 'agent'] as const) {
    const config = makeConfig({ planner: { kind, command: 'node', outputFormat: 'text' } });
    expect
      .soft(() => applyCLIOverrides(config, { reviewer: format }), kind)
      .toThrow(/--reviewer-output-format.+REVIEW has no shell or agent runner of its own/);
  }
});

it('a reviewer selected with arguments also accepts its format', () => {
  const config = makeConfig({ planner: { kind: 'shell', command: 'node' }, reviewer: 'none' });
  const reviewer = { args: ['review.mjs'] };
  const selected = applyCLIOverrides(config, { reviewer }).config.reviewer;
  expect(selected).toMatchObject({ kind: 'shell', args: reviewer.args });
  expect(
    applyCLIOverrides(config, { reviewer: { ...reviewer, ...format } }).config.reviewer,
  ).toMatchObject({ kind: 'shell', command: 'node', args: reviewer.args, ...format });
});
