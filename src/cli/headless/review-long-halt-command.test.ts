import { expect, it } from 'vitest';
import { createInitialState } from '../../core/state/machine.js';
import { buildSeatDownIssue } from '../../engine/orchestrator/recovery/builders/seat-down.js';
import { toErrorMessage } from '../../utils/format/errors.js';
import { emitRecoveryAndFailIfPending, recordWriterFor } from './outcome.js';

it('re-review F1: a long sign-in diagnostic leaves the continue command on stderr', () => {
  const scopes = Array.from({ length: 165 }, (_, i) => `projects/team-${i}/read`).join(', ');
  const issue = buildSeatDownIssue({
    seat: 'plan',
    phase: 'planning',
    runner: { kind: 'shell', command: 'provider' },
    words: `HTTP 401 Unauthorized. Requested scopes: ${scopes}. Ask the organization owner to renew access.`,
    classification: { class: 'account', cause: 'auth' },
    createdAt: '2026-11-21T10:00:00Z',
  });
  let stderr = '';
  try {
    emitRecoveryAndFailIfPending({
      state: { ...createInitialState('example'), pendingRecovery: issue },
      sessionId: 'saved-run',
      reviewNone: false,
      writeRecord: recordWriterFor(true),
    });
  } catch (error) {
    stderr = toErrorMessage(error, { preserveLineBreaks: true });
  }
  expect(stderr).toContain('runner-unauthenticated');
  expect(stderr.slice(-200)).toContain('Continue with: splitbrief continue saved-run');
});
