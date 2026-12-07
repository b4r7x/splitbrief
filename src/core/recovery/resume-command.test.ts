import { describe, expect, it } from 'vitest';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { continuesHeadless, formatResumeCommand } from './resume-command.js';

const skipIssue = makeRecoveryIssue({ recommendedAction: 'skip-current-task' });

describe('formatResumeCommand', () => {
  it.each([
    [false, 'Review again'],
    [true, 'Continue'],
  ])(
    'names the row of a failed review the panel shows when REVIEW None is %s',
    (reviewNone, row) => {
      const issue = makeRecoveryIssue({
        reason: 'review-failed',
        availableActions: ['revise', 'end-run'],
        recommendedAction: 'revise',
      });

      expect(formatResumeCommand('s1', issue, reviewNone)).toBe(
        `splitbrief continue s1, then choose ${row} in the recovery panel`,
      );
    },
  );

  it('names the skip action the CLI accepts', () => {
    expect(formatResumeCommand('s1', skipIssue, false)).toBe(
      'splitbrief continue s1 --action skip',
    );
  });

  it('names the retry action', () => {
    expect(
      formatResumeCommand(
        's1',
        makeRecoveryIssue({ recommendedAction: 'retry-same-worker' }),
        false,
      ),
    ).toBe('splitbrief continue s1 --action retry');
  });

  it('opens the terminal for a retry that needs protected write approval', () => {
    const issue = makeRecoveryIssue({
      reason: 'approval-denied',
      facts: { denialReason: 'APPROVAL_REQUIRED' },
    });

    expect(formatResumeCommand('s1', issue, false)).toBe('splitbrief continue s1');
    expect(continuesHeadless(issue)).toBe(false);
  });

  it('names the end-run action', () => {
    expect(
      formatResumeCommand('s1', makeRecoveryIssue({ recommendedAction: 'end-run' }), false),
    ).toBe('splitbrief continue s1 --action end-run');
  });

  it('carries the first swap candidate for a seat switch', () => {
    const issue = makeRecoveryIssue({
      reason: 'runner-usage-limit',
      availableActions: ['retry-same-worker', 'switch-seat', 'skip-current-task', 'end-run'],
      recommendedAction: 'switch-seat',
      switchSeat: { seat: 'build', candidates: [{ tool: 'codex' }, { tool: 'cursor' }] },
    });
    expect(formatResumeCommand('s1', issue, false)).toBe(
      'splitbrief continue s1 --action switch-seat:codex',
    );
  });

  it('spells the candidate model and effort the parser reads back', () => {
    const issue = makeRecoveryIssue({
      reason: 'runner-usage-limit',
      availableActions: ['switch-seat', 'end-run'],
      recommendedAction: 'switch-seat',
      switchSeat: {
        seat: 'build',
        candidates: [{ tool: 'opencode', model: 'opencode-go/kimi-k3', effort: 'high' }],
      },
    });
    expect(formatResumeCommand('s1', issue, false)).toBe(
      'splitbrief continue s1 --action switch-seat:opencode:opencode-go/kimi-k3@high',
    );
  });

  it('spells a variant candidate with its variant word', () => {
    const issue = makeRecoveryIssue({
      reason: 'runner-usage-limit',
      availableActions: ['switch-seat', 'end-run'],
      recommendedAction: 'switch-seat',
      switchSeat: {
        seat: 'build',
        candidates: [{ tool: 'opencode', model: 'opencode-go/kimi-k3', variant: 'high' }],
      },
    });
    expect(formatResumeCommand('s1', issue, false)).toBe(
      'splitbrief continue s1 --action switch-seat:opencode:opencode-go/kimi-k3@high',
    );
  });

  it.each([
    ['skip-current-task', 'skip'],
    ['end-run', 'end-run'],
  ] as const)(
    'names the %s step of a cannot halt, which runs headless',
    (recommendedAction, flag) => {
      const issue = makeRecoveryIssue({
        reason: 'retry-exhausted',
        facts: { cannot: 'The SDK has no payment API.', cannotBy: 'planner' },
        availableActions: ['retry-same-worker', 'skip-current-task', 'end-run'],
        recommendedAction,
      });

      expect(formatResumeCommand('s1', issue, false)).toBe(
        `splitbrief continue s1 --action ${flag}`,
      );
      expect(continuesHeadless(issue)).toBe(true);
    },
  );

  // The recovery panel offers every action; `continue` opens it, so the line names the row there.
  it.each([
    ['no-progress', 'continue', 'Continue'],
    ['plan-checks-failed', 'revise', 'Send a correction'],
    ['review-failed', 'revise', 'Review again'],
    ['review-input-too-large', 'accept-as-is', 'Skip review with a note'],
    ['apply-partial', 'restore-backup', 'Restore backup'],
  ] as const)(
    'opens the recovery panel on a %s halt recommending %s, in the words of its row',
    (reason, action, label) => {
      const issue = makeRecoveryIssue({
        reason,
        availableActions: [action, 'end-run'],
        recommendedAction: action,
      });

      expect(formatResumeCommand('s1', issue, false)).toBe(
        `splitbrief continue s1, then choose ${label} in the recovery panel`,
      );
    },
  );
});

describe('continuesHeadless', () => {
  it('runs headless only a line that names its action', () => {
    expect(continuesHeadless(skipIssue)).toBe(true);
    expect(
      continuesHeadless(
        makeRecoveryIssue({
          reason: 'no-progress',
          availableActions: ['continue', 'end-run'],
          recommendedAction: 'continue',
        }),
      ),
    ).toBe(false);
  });

  it('sends a halt on an unanswered question to the recovery panel, which takes the answer', () => {
    const question = makeRecoveryIssue({
      reason: 'retry-exhausted',
      availableActions: ['retry-same-worker', 'skip-current-task', 'end-run'],
      recommendedAction: 'retry-same-worker',
      facts: { question: 'Which locale table does greet.ts read?' },
    });
    expect(continuesHeadless(question)).toBe(false);
    expect(formatResumeCommand('s1', question, false)).toBe(
      'splitbrief continue s1, then choose Try again in the recovery panel',
    );
  });
});
