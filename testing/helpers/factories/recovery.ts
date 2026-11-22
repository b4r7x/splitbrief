import { taskId } from '../../../src/core/schemas/task.js';
import type { RecoveryIssue } from '../../../src/core/schemas/recovery/schemas.js';
import { buildSeatProtocolErrorRecoveryIssue } from '../../../src/engine/orchestrator/recovery/builders/seat-protocol.js';
import { typedOutputError } from '../../../src/engine/runners/typed-output.js';

export function makeRecoveryIssue(overrides: Partial<RecoveryIssue> = {}): RecoveryIssue {
  return {
    id: 'rec_2026_04_28_001',
    reason: 'retry-exhausted',
    phase: 'escalating',
    status: 'awaiting-user',
    taskId: taskId('T001'),
    taskTitle: 'Fix login validation',
    files: ['src/auth/session.ts'],
    affectedTaskIds: [taskId('T001')],
    message: 'T001 failed',
    details: ['npm test failed in src/auth/session.test.ts'],
    selectedImplementerProfile: 'local-qwen',
    availableActions: ['retry-same-worker', 'skip-current-task', 'end-run'],
    recommendedAction: 'retry-same-worker',
    createdAt: '2026-04-28T12:00:00.000Z',
    ...overrides,
  };
}

export function makeContractRecoveryIssue(
  seat: 'planner' | 'reviewer',
  errors: readonly string[],
): RecoveryIssue {
  return buildSeatProtocolErrorRecoveryIssue({
    id: 'contract-halt',
    error: typedOutputError.seatProtocol({
      seat,
      attempts: 2,
      transport: 'native',
      errors,
      answerPreview: '',
    }),
    phase: seat === 'planner' ? 'planning' : 'final-review',
    createdAt: '2026-04-28T12:00:00.000Z',
  });
}
