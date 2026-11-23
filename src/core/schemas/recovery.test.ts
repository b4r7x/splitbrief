import { describe, expect, it } from 'vitest';
import { RecoveryIssueSchema } from './recovery/schemas.js';

const saved = {
  id: 'rec_2026_04_28_002',
  phase: 'implementing',
  status: 'awaiting-user',
  files: [],
  affectedTaskIds: [],
  message: 'Halted',
  details: [],
  createdAt: '2026-04-28T12:00:00.000Z',
} as const;

describe('RecoveryIssueSchema', () => {
  it('rejects a recommended action that is not available', () => {
    const result = RecoveryIssueSchema.safeParse({
      ...saved,
      reason: 'review-failed',
      availableActions: ['revise', 'end-run'],
      recommendedAction: 'continue',
    });

    expect(result.success).toBe(false);
  });

  it('rejects a selected action that is not available', () => {
    const result = RecoveryIssueSchema.safeParse({
      ...saved,
      reason: 'review-failed',
      status: 'applying',
      availableActions: ['revise', 'end-run'],
      recommendedAction: 'revise',
      selectedAction: 'continue',
    });

    expect(result.success).toBe(false);
  });

  it('reads a halt an older run saved with a pause into the actions its halt still offers', () => {
    const issue = RecoveryIssueSchema.parse({
      ...saved,
      reason: 'runner-usage-limit',
      status: 'paused',
      availableActions: [
        'retry-same-worker',
        'route-bigger-worker',
        'switch-seat',
        'skip-current-task',
        'pause-run',
        'end-run',
      ],
      recommendedAction: 'pause-run',
      selectedAction: 'pause-run',
    });

    expect(issue.status).toBe('awaiting-user');
    expect(issue.availableActions).toEqual([
      'retry-same-worker',
      'switch-seat',
      'skip-current-task',
      'end-run',
    ]);
    expect(issue.recommendedAction).toBe('retry-same-worker');
    expect(issue.selectedAction).toBeUndefined();
  });

  it('drops an action the cause no longer offers on its halt', () => {
    const issue = RecoveryIssueSchema.parse({
      ...saved,
      reason: 'checkout-changed',
      availableActions: ['retry-same-worker', 'switch-seat', 'skip-current-task', 'end-run'],
      recommendedAction: 'switch-seat',
    });

    expect(issue.availableActions).toEqual(['retry-same-worker', 'skip-current-task', 'end-run']);
    expect(issue.recommendedAction).toBe('retry-same-worker');
  });

  it.each([
    { reason: 'runner-usage-limit', phase: 'implementing', seat: 'build', message: 'Halted' },
    {
      reason: 'planner-call-failed',
      phase: 'planning',
      seat: 'plan',
      message: 'Planning failed: output token limit reached',
    },
  ])(
    'updates a saved $reason recommendation while keeping the unavailable replacement selectable',
    ({ reason, phase, seat, message }) => {
      const issue = RecoveryIssueSchema.parse({
        ...saved,
        reason,
        phase,
        message,
        availableActions: ['retry-same-worker', 'switch-seat', 'end-run'],
        recommendedAction: 'switch-seat',
        switchSeat: {
          seat,
          candidates: [{ tool: 'claude-code', readiness: 'not-ready' }],
        },
      });

      expect(issue.recommendedAction).toBe('retry-same-worker');
      expect(issue.availableActions).toContain('switch-seat');
      expect(issue.switchSeat?.candidates).toEqual([
        { tool: 'claude-code', readiness: 'not-ready' },
      ]);
    },
  );

  it('keeps End run when nothing an old halt offered is left', () => {
    const issue = RecoveryIssueSchema.parse({
      ...saved,
      reason: 'scope-violation',
      availableActions: ['pause-run'],
      recommendedAction: 'pause-run',
    });

    expect(issue.availableActions).toEqual(['end-run']);
    expect(issue.recommendedAction).toBe('end-run');
  });
});

describe('RecoveryIssueSchema, unknown saved actions', () => {
  it('still refuses an action name no release ever offered', () => {
    const result = RecoveryIssueSchema.safeParse({
      ...saved,
      reason: 'retry-exhausted',
      availableActions: ['retry-same-worker', 'teleport'],
      recommendedAction: 'retry-same-worker',
    });

    expect(result.success).toBe(false);
  });
});
