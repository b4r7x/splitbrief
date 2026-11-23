import { describe, expect, it } from 'vitest';
import { cliDetectionFor } from '#testing/helpers/factories/detection.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { resolveReviewerRunner } from '../config/accessors/reviewer-runner.js';
import { createDefaultConfig } from '../config/load/defaults.js';
import {
  type CrewDetection,
  detectedSeatReady,
  selectDefaultCrew,
  selectInitialCrew,
} from './default.js';

const runningOllama = {
  provider: 'ollama',
  available: true,
  isLocal: true,
  models: [{ id: 'qwen3-coder:30b' }, { id: 'installed-coder', displayName: 'Installed coder' }],
};

describe('selectInitialCrew', () => {
  it('uses defaults when no crew is detected and no overrides are supplied', () => {
    const selected = selectInitialCrew({ detected: null, overrides: {} });
    expect(selected.effective).toEqual(createDefaultConfig());
    expect(selected.persisted).toEqual(selected.effective);
  });

  it('persists the explicit crew when no crew is detected', () => {
    const selected = selectInitialCrew({
      detected: null,
      overrides: {
        planner: { command: 'node' },
        implementer: { command: 'node', model: 'fixture' },
        reviewer: { command: 'node' },
      },
    });
    expect(selected.effective.planner).toMatchObject({ kind: 'shell', command: 'node' });
    expect(selected.effective.implementer).toMatchObject({
      kind: 'shell',
      command: 'node',
      model: 'fixture',
    });
    expect(selected.effective.reviewer).toMatchObject({ kind: 'shell', command: 'node' });
    expect(selected.persisted).toEqual(selected.effective);
  });

  it('keeps the detected crew for persistence and applies overrides to the invocation', () => {
    const detected = selectDefaultCrew({
      cliTools: [cliDetectionFor('ready', 'codex')],
      providers: [],
    });
    if (detected === null) throw new Error('Expected a ready crew');
    const selected = selectInitialCrew({
      detected,
      overrides: { implementer: { command: 'node', model: 'fixture' } },
    });
    expect(selected.persisted).toEqual(detected);
    expect(selected.effective.planner).toEqual(detected.planner);
    expect(selected.effective.implementer).toMatchObject({
      kind: 'shell',
      command: 'node',
      model: 'fixture',
    });
    expect(selected.effective.reviewer).toBeUndefined();
  });

  it('keeps the detected seats when only a Prompt budget is given, and applies it to the invocation', () => {
    const detected = selectDefaultCrew({
      cliTools: [cliDetectionFor('ready', 'codex')],
      providers: [],
    });
    if (detected === null) throw new Error('Expected a ready crew');
    const selected = selectInitialCrew({
      detected,
      overrides: { planner: { contextLength: 200_000 }, implementer: { contextLength: 32_768 } },
    });
    expect(selected.persisted).toEqual(detected);
    expect(selected.effective.planner).toMatchObject({
      kind: 'cli',
      tool: 'codex',
      contextLength: 200_000,
    });
    expect(selected.effective.implementer).toMatchObject({
      kind: 'cli',
      tool: 'codex',
      contextLength: 32_768,
    });
  });

  it('first start checks the format against the detected reviewer', () => {
    const detected = makeConfig({ reviewer: { kind: 'cli', tool: 'codex' } });
    const planner = { command: 'node' };
    expect(selectInitialCrew({ detected, overrides: { planner } }).effective.reviewer).toEqual(
      detected.reviewer,
    );
    expect(() =>
      selectInitialCrew({ detected, overrides: { planner, reviewer: { outputFormat: 'jsonl' } } }),
    ).toThrow(/--reviewer-output-format.+REVIEW has no shell or agent runner of its own/);
  });

  it('keeps the planner budget off the separate reviewer selected by its arguments', () => {
    const selected = selectInitialCrew({
      detected: null,
      overrides: {
        planner: { command: 'node', contextLength: 65_536 },
        reviewer: { args: ['review.mjs'] },
      },
    });
    const reviewer = { kind: 'shell', command: 'node', args: ['review.mjs'] };
    expect(selected.effective.reviewer).toEqual(reviewer);
    expect(selected.persisted.reviewer).toEqual(reviewer);
  });

  it('keeps a Prompt budget out of the saved crew when no crew is detected', () => {
    const selected = selectInitialCrew({
      detected: null,
      overrides: { implementer: { contextLength: 4096 } },
    });
    expect(selected.effective.implementer.contextLength).toBe(4096);
    expect(selected.persisted).toEqual(createDefaultConfig());
  });
});

describe('selectInitialCrew with an implementer flag over the default crew', () => {
  it('refuses --implementer ollama with no model', () => {
    expect(() =>
      selectInitialCrew({ detected: null, overrides: { implementer: { tool: 'ollama' } } }),
    ).toThrow("implementer: 'model' is required but was not provided.");
  });

  it('gives Claude Code with the model of --implementer-model alone', () => {
    const selected = selectInitialCrew({
      detected: null,
      overrides: { implementer: { model: 'opus' } },
    });
    expect(selected.effective.implementer).toEqual({
      kind: 'cli',
      tool: 'claude-code',
      model: 'opus',
    });
  });

  it('keeps Claude Code and drops the endpoint of --implementer-api-base with no tool', () => {
    const selected = selectInitialCrew({
      detected: null,
      overrides: { implementer: { apiBase: 'http://127.0.0.1:12434/v1', model: 'custom-coder' } },
    });
    expect(selected.effective.implementer).toEqual({
      kind: 'cli',
      tool: 'claude-code',
      model: 'custom-coder',
    });
  });
});

describe('selectDefaultCrew', () => {
  it.each([
    ['Claude Code and Codex', ['claude-code', 'codex'], 'claude-code', 'claude-code', 'codex'],
    [
      'Claude Code and OpenCode',
      ['claude-code', 'opencode'],
      'claude-code',
      'claude-code',
      'opencode',
    ],
    ['Codex and OpenCode', ['codex', 'opencode'], 'codex', 'codex', 'opencode'],
    ['Kilo Code and Cursor', ['kilo-code', 'cursor'], 'kilo-code', 'kilo-code', 'cursor'],
    [
      'three tools in reverse order',
      ['opencode', 'codex', 'claude-code'],
      'claude-code',
      'claude-code',
      'codex',
    ],
  ] as const)(
    'assigns the first ready planner-tier tool other than BUILD to REVIEW for %s',
    (_label, tools, plan, build, review) => {
      const config = selectDefaultCrew({
        cliTools: tools.map((tool) => cliDetectionFor('ready', tool)),
        providers: [{ provider: 'ollama', available: false, isLocal: true }],
      });
      if (config === null) throw new Error('Expected a ready crew');
      expect(config.planner).toEqual({ kind: 'cli', tool: plan });
      expect(config.implementer).toEqual({ kind: 'cli', tool: build });
      expect(resolveReviewerRunner(config)).toEqual({
        source: 'configured',
        runner: { kind: 'cli', tool: review },
      });
    },
  );

  it.each([
    ['one ready tool', {}],
    ['a duplicate detection', { cliTools: [cliDetectionFor('ready', 'claude-code')] }],
    ['an unavailable tool', { cliTools: [cliDetectionFor('unavailable', 'codex')] }],
    ['a signed-out tool', { cliTools: [cliDetectionFor('unauthenticated', 'codex')] }],
    ['an unlisted tool', { cliTools: [cliDetectionFor('ready', 'copilot')] }],
    ['an API provider', { providers: [runningOllama] }],
  ] as const)(
    'keeps REVIEW inherited when %s supplies no second eligible tool',
    (_label, { cliTools = [], providers = [] }: Partial<CrewDetection>) => {
      const config = selectDefaultCrew({
        cliTools: [cliDetectionFor('ready', 'claude-code'), ...cliTools],
        providers,
      });
      if (config === null) throw new Error('Expected a ready crew');
      expect(config).not.toHaveProperty('reviewer');
      expect(resolveReviewerRunner(config)).toEqual({
        source: 'planner',
        runner: { kind: 'cli', tool: 'claude-code' },
      });
    },
  );

  it('takes the first ready tool of claude-code, codex, opencode, then the other listed tools for BUILD', () => {
    const order = ['claude-code', 'codex', 'opencode', 'kilo-code'] as const;
    const builds = order.map(
      (_, index) =>
        selectDefaultCrew({
          cliTools: order
            .slice(index)
            .reverse()
            .map((tool) => cliDetectionFor('ready', tool)),
          providers: [],
        })?.implementer,
    );
    expect(builds).toEqual(order.map((tool) => ({ kind: 'cli', tool })));
  });

  it('falls back for both seats and refuses a crew when no tool is ready', () => {
    const cliTools = [
      cliDetectionFor('unavailable', 'claude-code'),
      cliDetectionFor('unauthenticated', 'opencode'),
      cliDetectionFor('ready', 'codex'),
    ];
    const config = selectDefaultCrew({ cliTools, providers: [] });
    expect(config?.planner).toEqual({ kind: 'cli', tool: 'codex' });
    expect(config?.implementer).toEqual({ kind: 'cli', tool: 'codex' });
    expect(selectDefaultCrew({ cliTools: cliTools.slice(0, 2), providers: [] })).toBeNull();
  });

  it('keeps a running Ollama with listed models out of the BUILD seat', () => {
    const config = selectDefaultCrew({
      cliTools: [cliDetectionFor('ready', 'claude-code')],
      providers: [runningOllama],
    });
    expect(config?.implementer).toEqual({ kind: 'cli', tool: 'claude-code' });
  });

  it('refuses a crew when no CLI tool is ready, also when Ollama runs with listed models', () => {
    const cliTools = [
      cliDetectionFor('unavailable', 'claude-code'),
      cliDetectionFor('unauthenticated', 'opencode'),
    ];
    expect(selectDefaultCrew({ cliTools, providers: [runningOllama] })).toBeNull();
  });
});

describe('detectedSeatReady', () => {
  it('reads an API seat as ready only on a model its server lists', () => {
    const seat = makeConfig({
      implementer: { kind: 'api', provider: 'ollama', model: 'installed-coder' },
    }).implementer;
    const detection = { cliTools: [], providers: [runningOllama] };
    expect(detectedSeatReady(seat, detection)).toBe(true);
    expect(detectedSeatReady({ ...seat, model: 'missing-coder' }, detection)).toBe(false);
  });
});
