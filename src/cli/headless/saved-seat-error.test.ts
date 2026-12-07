import { expect, it, vi } from 'vitest';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { createInitialState } from '../../core/state/machine.js';
import { emitRecoveryAndFailIfPending } from './outcome.js';

it('JSON preserves the reported error from a saved seat halt without providerMessage', () => {
  const raw = 'Invalid API key · Please run /login';
  const state = {
    ...createInitialState('resume'),
    pendingRecovery: makeRecoveryIssue({
      reason: 'runner-unauthenticated',
      message: 'Claude Code is signed out.',
      details: ['Claude Code reported: ' + raw, 'no fallback set'],
      facts: { tool: 'Claude Code' },
    }),
  };
  const writeRecord = vi.fn();
  expect(() =>
    emitRecoveryAndFailIfPending({
      projectDir: '/project',
      plain: false,
      state,
      sessionId: 'saved',
      reviewNone: false,
      writeRecord,
    }),
  ).toThrow(raw);
  expect(writeRecord.mock.calls[0]?.[0]).toMatchObject({
    type: 'recovery_required',
    providerMessage: raw,
  });
});
