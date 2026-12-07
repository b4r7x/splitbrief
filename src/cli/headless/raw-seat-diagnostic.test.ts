import { expect, it, vi } from 'vitest';
import { createInitialState } from '../../core/state/machine.js';
import { buildSeatDownIssue } from '../../engine/orchestrator/recovery/builders/seat-down.js';
import { emitRecoveryAndFailIfPending } from './outcome.js';

it('JSON keeps the actionable end of a sign-in diagnostic', () => {
  const scopes = Array.from({ length: 20 }, (_, i) => 'projects/team-' + i + '/read').join(', ');
  const remedy = 'Ask the organization owner to renew access.';
  const words = 'HTTP 401 Unauthorized. Requested scopes: ' + scopes + '. ' + remedy;
  const issue = buildSeatDownIssue({
    seat: 'plan',
    runner: { kind: 'shell', command: 'provider' },
    classification: { class: 'account', cause: 'auth' },
    phase: 'planning',
    words,
    createdAt: '2026-11-21T10:00:00Z',
  });
  const writeRecord = vi.fn();
  expect(() =>
    emitRecoveryAndFailIfPending({
      projectDir: '/project',
      plain: false,
      reviewNone: false,
      sessionId: 's-1',
      state: { ...createInitialState('test'), pendingRecovery: issue },
      writeRecord,
    }),
  ).toThrow(/Custom Shell reported: HTTP 401 Unauthorized[^\n]*…\nRecommended:/);
  expect(writeRecord.mock.calls[0]?.[0].providerMessage).toBe(words);
});
