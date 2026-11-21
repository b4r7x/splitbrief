import { describe, expect, it } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { variantWithoutModelChecks } from './checks/runner/fields.js';
import { serializeReadinessCheckJson } from './json.js';
import type { ReadinessCheck } from './types.js';

const runnerWarning = {
  id: 'runners.reviewer.warning',
  severity: 'warning',
  summary: 'Runner warning',
} satisfies ReadinessCheck;

describe('readiness formatting', () => {
  it('gives a concrete installation action for an untrusted executable', () => {
    expect(
      serializeReadinessCheckJson({
        id: 'runners.planner.admission',
        severity: 'blocker',
        summary: 'The CLI executable is not trusted.',
        diagnosticState: 'untrusted-path',
      }).remediation,
    ).toBe(
      'Install the configured CLI outside the project. Put its absolute directory first on PATH, then run `splitbrief doctor` again.',
    );
  });
  it('publishes every seat a shared CLI problem stops', () => {
    expect(
      serializeReadinessCheckJson({
        id: 'runners.preparation.planner',
        severity: 'blocker',
        summary: 'PLAN and REVIEW cannot start with OpenAI Codex CLI.',
        runnerCause: { tool: 'codex', cause: 'missing-binary', seats: ['PLAN', 'REVIEW'] },
      }).seats,
    ).toEqual(['PLAN', 'REVIEW']);
  });

  it('OpenCode 2.0.429 variant warning has null stateId and keeps its fix', () => {
    const reviewer = { kind: 'cli', tool: 'opencode', variant: 'high' } as const;
    const warnings = variantWithoutModelChecks(
      makeConfig({ reviewer }),
      { role: 'reviewer' },
      reviewer,
      '2.0.429',
    );

    expect(warnings.map(serializeReadinessCheckJson)).toEqual([
      {
        id: 'runners.reviewer.variant-not-applied',
        severity: 'warning',
        summary:
          'REVIEW: the variant setting is not applied: OpenCode CLI 2.0.429 takes a variant only with a model.',
        stateId: null,
        remediation: 'Choose a model for REVIEW in Settings > Crew > REVIEW.',
      },
    ]);
  });

  it.each([
    ['summary', { summary: '429 files were scanned' }],
    ['details', { details: ['Scanned 429 files'] }],
    ['fix', { fix: 'See section 429 of the manual.' }],
  ] satisfies [string, Partial<ReadinessCheck>][])(
    'unrelated 429 in %s is not quota',
    (_field, override) => {
      expect(serializeReadinessCheckJson({ ...runnerWarning, ...override }).stateId).toBeNull();
    },
  );

  it('status in one field and 429 in another are independent', () => {
    const overrides = [
      { summary: 'Status', fix: '429 files need attention.' },
      { summary: 'Status:', details: ['429 files need attention.'] },
      { fix: 'Check status', details: ['429 files need attention.'] },
      { details: ['Status', '429 files need attention.'] },
    ];

    expect(
      overrides.map(
        (override) => serializeReadinessCheckJson({ ...runnerWarning, ...override }).stateId,
      ),
    ).toEqual([null, null, null, null]);
  });

  it('a longer number or dotted version is not HTTP 429', () => {
    const details = [
      'HTTP 4290',
      'status 1429',
      'HTTP 429.1',
      'OpenCode 2.0.429 Too Many Requests',
      'OpenCode 2.0.0-429 Too Many Requests',
      'OpenCode 2.0.0+429 Too Many Requests',
    ];

    expect(
      details.map(
        (detail) => serializeReadinessCheckJson({ ...runnerWarning, details: [detail] }).stateId,
      ),
    ).toEqual([null, null, null, null, null, null]);
  });

  it.each([
    'HTTP 429',
    'HTTP/1.1 429 Too Many Requests',
    'HTTP 429.',
    'status 429',
    'status=429',
    'status code: 429',
    'statusCode: 429',
    '{"status":429}',
    '{"status": "429"}',
    '429 Too Many Requests',
    'usage-limit',
  ])('%s retains quota-rate-limit', (detail) => {
    expect(serializeReadinessCheckJson({ ...runnerWarning, details: [detail] })).toMatchObject({
      stateId: 'quota-rate-limit',
      remediation:
        'Wait for quota or rate limits to reset, reduce request volume, or switch providers, then run `splitbrief doctor` again.',
    });
  });

  it.each([
    ['summary', { summary: '429 status code (no body)' }],
    ['fix', { fix: 'Retry the probe after HTTP (429).' }],
    ['first detail', { details: ['HTTP (429)', 'Connection closed.'] }],
    ['later detail', { details: ['Probe failed.', '429 status code (no body)'] }],
    ['HTTP version prefix', { details: ['HTTP/2 (429)'] }],
  ] satisfies [string, Partial<ReadinessCheck>][])(
    'recognizes an explicit 429 in the %s',
    (_field, override) => {
      expect(serializeReadinessCheckJson({ ...runnerWarning, ...override }).stateId).toBe(
        'quota-rate-limit',
      );
    },
  );

  it('explicit diagnosticState wins', () => {
    expect(
      serializeReadinessCheckJson({
        ...runnerWarning,
        diagnosticState: 'protocol-failure',
        details: ['HTTP 429'],
      }).stateId,
    ).toBe('protocol-failure');
  });

  it('an explicit fix wins over derived remediation', () => {
    const fix = 'Switch to the backup provider for REVIEW.';

    expect(
      serializeReadinessCheckJson({ ...runnerWarning, details: ['HTTP 429'], fix }),
    ).toMatchObject({ stateId: 'quota-rate-limit', remediation: fix });
  });
});
