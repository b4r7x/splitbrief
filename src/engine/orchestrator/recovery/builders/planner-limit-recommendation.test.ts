import { expect, it } from 'vitest';
import { buildPlannerCallFailedRecoveryIssue } from './planner.js';

it('review F3: a planner output limit keeps the signed-out replacement manual', () => {
  const issue = buildPlannerCallFailedRecoveryIssue({
    diagnosis: {
      failure: 'output-token-limit',
      message: 'Planning failed: output token limit reached',
    },
    phase: 'planning',
    runner: { kind: 'cli', tool: 'codex' },
    seatSwap: {
      seat: 'plan',
      currentTool: 'codex',
      detectedTools: [{ tool: 'claude-code', ready: false }],
    },
    createdAt: '2026-11-21T10:00:00Z',
  });
  expect(issue.availableActions).toContain('switch-seat');
  expect(issue.recommendedAction).not.toBe('switch-seat');
});
