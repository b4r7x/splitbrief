import { describe, it, expect } from 'vitest';
import { configuredReviewerRunner } from './reviewer-runner.js';
import { getConfigValue, applyEdits, getIsolationStrategy } from './values.js';
import { makeConfig } from '#testing/helpers/factories/config.js';

const mockConfig = makeConfig({
  planner: { kind: 'cli', tool: 'claude-code', model: 'claude-sonnet-4-6' },
  implementer: { timeout: 300 },
});

describe('getConfigValue', () => {
  it('reads nested dot-path values', () => {
    expect(getConfigValue(mockConfig, 'planner.tool')).toBe('claude-code');
    expect(getConfigValue(mockConfig, 'workflow.compactionFormat')).toBe('auto');
    expect(getConfigValue(mockConfig, 'implementer.timeout')).toBe(300);
  });

  it('reads top-level values', () => {
    expect(getConfigValue(mockConfig, 'version')).toBe(3);
  });

  it('returns undefined for missing paths', () => {
    expect(getConfigValue(mockConfig, 'planner.nonexistent')).toBeUndefined();
    expect(getConfigValue(mockConfig, 'totally.wrong.path')).toBeUndefined();
  });

  it('returns undefined when traversing through a non-object', () => {
    expect(getConfigValue(mockConfig, 'version.nested')).toBeUndefined();
  });
});

describe('getIsolationStrategy', () => {
  it('defaults to worktree when workflow.isolation is omitted', () => {
    expect(getIsolationStrategy(mockConfig)).toBe('worktree');
  });

  it('returns the configured strategy', () => {
    const config = makeConfig({ workflow: { isolation: 'staged-copy' } });
    expect(getIsolationStrategy(config)).toBe('staged-copy');
  });
});

describe('applyEdits', () => {
  it('sets nested values immutably', () => {
    const updated = applyEdits(mockConfig, { 'workflow.isolation': 'staged-copy' });
    expect(updated.workflow.isolation).toBe('staged-copy');
    expect(mockConfig.workflow.isolation).toBeUndefined();
  });

  it('applies multiple edits at once', () => {
    const updated = applyEdits(mockConfig, {
      'workflow.mode': 'quick',
      'implementer.timeout': 700,
    });
    expect(updated.workflow.mode).toBe('quick');
    expect(updated.implementer.timeout).toBe(700);
  });

  it('refuses to edit a reviewer field while the seat inherits the planner', () => {
    expect(() => applyEdits(mockConfig, { 'reviewer.effort': 'high' })).toThrow(/review seat/i);
    expect(mockConfig.reviewer).toBeUndefined();
  });

  it('refuses to edit a reviewer field while REVIEW is None', () => {
    const config = makeConfig({ reviewer: 'none' });
    expect(() => applyEdits(config, { 'reviewer.effort': 'high' })).toThrow(
      expect.objectContaining({ kind: 'config-reviewer-inherited' }),
    );
    expect(config.reviewer).toBe('none');
  });

  it('edits a reviewer field once the seat has its own runner', () => {
    const config = makeConfig({
      reviewer: { kind: 'cli', tool: 'claude-code', model: 'claude-sonnet-4-6' },
    });
    expect(
      configuredReviewerRunner(applyEdits(config, { 'reviewer.effort': 'high' }))?.effort,
    ).toBe('high');
  });

  it('creates intermediate objects for new paths', () => {
    const updated = applyEdits(mockConfig, { 'planner.timeout': 500 });
    expect(updated.planner.timeout).toBe(500);
  });

  it('does not mutate the original config', () => {
    const original = structuredClone(mockConfig);
    applyEdits(mockConfig, { 'workflow.mode': 'quick' });
    expect(mockConfig).toEqual(original);
  });

  it('throws on edits that produce an invalid config', () => {
    expect(() => applyEdits(mockConfig, { 'implementer.model': '' })).toThrow();
  });
});
