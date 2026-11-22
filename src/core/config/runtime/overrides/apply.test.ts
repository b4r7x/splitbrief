import { afterEach, describe, it, expect, vi } from 'vitest';
import { configuredReviewerRunner } from '../../accessors/reviewer-runner.js';
import { applyCLIOverrides } from './apply.js';
import { workflowOptsToCLIOverrides } from './from-options.js';
import { CLIOverridesSchema } from './schema.js';
import type { Config } from '../../../schemas/config.js';
import { makeConfig } from '#testing/helpers/factories/config.js';

const baseConfig: Config = makeConfig({ workflow: { approve: 'plan' } });

describe('applyCLIOverrides — plannerEffort', () => {
  it('sets planner.effort when valid', () => {
    const { config: result } = applyCLIOverrides(baseConfig, { plannerEffort: 'high' });
    expect(result.planner.effort).toBe('high');
  });
  it('accepts max, the top of the vocabulary', () => {
    const { config: result } = applyCLIOverrides(baseConfig, { plannerEffort: 'max' });
    expect(result.planner.effort).toBe('max');
  });
  it('refuses a level outside the vocabulary and names every level it takes', () => {
    expect(() => applyCLIOverrides(baseConfig, { plannerEffort: 'turbo' })).toThrow(
      'Must be one of: off, none, minimal, low, medium, high, xhigh, max, ultra',
    );
  });
  it('leaves config untouched when override absent', () => {
    const { config: result } = applyCLIOverrides(baseConfig, {});
    expect(result.planner.effort).toBeUndefined();
  });
});

describe('applyCLIOverrides — contextLength', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('drops a top-level context length when parsing overrides', () => {
    const overrides = CLIOverridesSchema.parse({ contextLength: 16384 });

    expect(overrides).not.toHaveProperty('contextLength');
    expect(applyCLIOverrides(baseConfig, overrides).config).toEqual(baseConfig);
  });

  it.each([
    { seat: 'PLAN', opts: { plannerContextLength: 16384 }, expected: [16384, 8192, 4096] },
    { seat: 'BUILD', opts: { implementerContextLength: 16384 }, expected: [2048, 16384, 4096] },
    { seat: 'REVIEW', opts: { reviewerContextLength: 16384 }, expected: [2048, 8192, 16384] },
    { seat: 'BUILD environment', opts: {}, env: '16384', expected: [2048, 16384, 4096] },
    { seat: 'no override', opts: {}, expected: [2048, 8192, 4096] },
  ])('only the named seat owns its context length ($seat)', ({ opts, env, expected }) => {
    vi.stubEnv('SPLITBRIEF_CONTEXT_LENGTH', env);
    const input = makeConfig({
      planner: { kind: 'cli', tool: 'claude-code', contextLength: 2048 },
      implementer: { contextLength: 8192 },
      reviewer: { kind: 'cli', tool: 'codex', contextLength: 4096 },
    });
    const { config } = applyCLIOverrides(input, workflowOptsToCLIOverrides(opts));

    expect([
      config.planner.contextLength,
      config.implementer.contextLength,
      configuredReviewerRunner(config)?.contextLength,
    ]).toEqual(expected);
  });

  it('preserves a configured approve level when no approve override is given', () => {
    const config: Config = { ...baseConfig, workflow: { ...baseConfig.workflow, approve: 'none' } };
    expect(applyCLIOverrides(config, {}).config.workflow.approve).toBe('none');
  });
});

describe('workflowOptsToCLIOverrides with SPLITBRIEF_CONTEXT_LENGTH', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('sets the Prompt budget of the default implementer profile', () => {
    vi.stubEnv('SPLITBRIEF_CONTEXT_LENGTH', '4096');
    expect(
      applyCLIOverrides(baseConfig, workflowOptsToCLIOverrides({})).config.implementer
        .contextLength,
    ).toBe(4096);
  });

  it('lets the --implementer-context-length flag win over it', () => {
    vi.stubEnv('SPLITBRIEF_CONTEXT_LENGTH', '4096');
    expect(
      applyCLIOverrides(baseConfig, workflowOptsToCLIOverrides({ implementerContextLength: 8192 }))
        .config.implementer.contextLength,
    ).toBe(8192);
  });
});

describe('applyCLIOverrides — the reviewer seat', () => {
  it('--reviewer codex --reviewer-model <id> writes reviewer and leaves planner untouched', () => {
    const { config: result } = applyCLIOverrides(
      baseConfig,
      workflowOptsToCLIOverrides({ reviewer: 'codex', reviewerModel: 'gpt-5.4' }),
    );

    expect(result.reviewer).toMatchObject({ kind: 'cli', tool: 'codex', model: 'gpt-5.4' });
    expect(result.planner).toEqual(baseConfig.planner);
  });

  it('leaves reviewer unset when no reviewer flag is given', () => {
    expect(
      applyCLIOverrides(baseConfig, workflowOptsToCLIOverrides({})).config.reviewer,
    ).toBeUndefined();
  });

  it('--reviewer-effort applies to the reviewer seat, not the planner', () => {
    const { config: result } = applyCLIOverrides(
      baseConfig,
      workflowOptsToCLIOverrides({ reviewer: 'codex', reviewerEffort: 'high' }),
    );

    expect(configuredReviewerRunner(result)?.effort).toBe('high');
    expect(result.planner.effort).toBeUndefined();
  });

  it('refuses --reviewer-effort alone rather than forking the inherited seat', () => {
    expect(() =>
      applyCLIOverrides(baseConfig, workflowOptsToCLIOverrides({ reviewerEffort: 'high' })),
    ).toThrow(/inherits the planner; pass --reviewer/);
  });

  it('gives the @ word of --reviewer to a variant tool as its variant, with no notice', () => {
    const { config: result, ignoredFlags } = applyCLIOverrides(baseConfig, {
      reviewer: { tool: 'opencode', model: 'opencode-go/kimi-k3' },
      reviewerSpecVariant: 'high',
    });

    expect(configuredReviewerRunner(result)).toMatchObject({
      kind: 'cli',
      tool: 'opencode',
      model: 'opencode-go/kimi-k3',
      variant: 'high',
    });
    expect(ignoredFlags).toEqual([]);
  });

  it('names the @ word of --reviewer that a model-id tool does not take, and how to remove it', () => {
    const { config: result, ignoredFlags } = applyCLIOverrides(baseConfig, {
      reviewer: { tool: 'cursor' },
      reviewerSpecEffort: 'high',
    });

    expect(ignoredFlags).toEqual([
      {
        notice: '@high in --reviewer is ignored: the Cursor Agent CLI model id sets the effort.',
        fix: 'Remove @high from --reviewer.',
      },
    ]);
    expect(configuredReviewerRunner(result)?.effort).toBeUndefined();
  });

  it('refuses --reviewer-effort alone while REVIEW is None', () => {
    expect(() =>
      applyCLIOverrides(
        makeConfig({ reviewer: 'none' }),
        workflowOptsToCLIOverrides({ reviewerEffort: 'high' }),
      ),
    ).toThrow('REVIEW is set to None; pass --reviewer to give it a runner first.');
  });
});
