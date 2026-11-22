import { describe, it, expect } from 'vitest';
import { resolveApproveLevel, resolveEndChecks, resolveReviewCadence } from './resolve.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import type { Config } from '../../schemas/config.js';

describe('resolveApproveLevel', () => {
  it('defaults to the plan card when the config names no level', () => {
    expect(resolveApproveLevel(makeConfig({ workflow: { git: { commitStrategy: 'none' } } }))).toBe(
      'plan',
    );
  });
  it('takes the config level', () => {
    expect(
      resolveApproveLevel(
        makeConfig({ workflow: { approve: 'none', git: { commitStrategy: 'none' } } }),
      ),
    ).toBe('none');
  });
});

describe('resolveReviewCadence', () => {
  it('cadence is none', () => {
    expect(
      resolveReviewCadence(makeConfig({ reviewer: 'none', workflow: { review: 'task' } })),
    ).toBe('none');
  });
});

describe('resolveEndChecks', () => {
  it('end checks off under None, stored value kept', () => {
    const stored = makeConfig({ validation: { endChecks: true } });
    const config: Config = { ...stored, reviewer: 'none' };

    expect(resolveEndChecks(config)).toBe(false);
    expect(config.validation.endChecks).toBe(true);
  });

  it('runs the End-of-run checks when the config names no value', () => {
    expect(resolveEndChecks(makeConfig())).toBe(true);
  });
  it('takes the config value', () => {
    expect(resolveEndChecks(makeConfig({ validation: { endChecks: false } }))).toBe(false);
    expect(resolveEndChecks(makeConfig({ validation: { endChecks: true } }))).toBe(true);
  });
});
