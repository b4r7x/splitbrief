import { describe, expect, it } from 'vitest';
import { cliReadinessFactsFor } from '#testing/helpers/factories/detection.js';
import { cliSeatReadiness, deriveCliReadiness } from '../cli-remediation.js';
import { configuredCliReadinessChecks } from './cli-readiness.js';

const opencodeNoCredential = deriveCliReadiness({
  ...cliReadinessFactsFor('unauthenticated', 'opencode'),
  providerAuth: { kind: 'empty' },
});
const servesOllama = { tool: 'opencode' as const, models: [{ id: 'ollama/llama3' }] };

describe('doctor seat readiness', () => {
  it('doctor blocks a providerless OpenCode seat that start refuses', () => {
    const seat = { slot: { role: 'implementer', profile: 'default' } as const, model: 'llama3' };
    const readiness = cliSeatReadiness(opencodeNoCredential, seat.model, servesOllama);

    expect(readiness.route.kind).not.toBe('configured');
    const checks = configuredCliReadinessChecks(
      new Map([['opencode', [seat]]]),
      [opencodeNoCredential],
      [servesOllama],
    );
    expect(checks.map((check) => `${check.severity}: ${check.summary}`)).toEqual([
      'blocker: Model "llama3" names no provider that OpenCode CLI serves.',
    ]);
    expect(readiness.state).not.toBe('ready');
  });
});
