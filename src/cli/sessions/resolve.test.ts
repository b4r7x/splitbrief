import { describe, expect, it } from 'vitest';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { applyCommand } from '../../core/recovery/resume-command.js';
import { readyToApplyGuidance } from './resolve.js';

const ref = { sessionId: 'sess-1', projectDir: '/project' };
const workspace = {
  kind: 'worktree',
  path: '/nonexistent/splitbrief-ready-workspace',
  base: { snapshotId: 'workspace-base', head: null },
} as const;

const accepted = makeWorkflowState({
  phase: 'complete',
  reviewStatus: 'failed',
  acceptedAsIs: { at: '2026-09-01T00:00:00.000Z', findings: ['F1'] },
  workspace,
});

describe('the Apply command of a run that is ready to apply', () => {
  it('names --action apply-as-is for a run that was accepted as is', () => {
    expect(String(applyCommand(ref, accepted, '--json'))).toBe(
      'splitbrief continue sess-1 --project /project --action apply-as-is --json',
    );
    expect(String(readyToApplyGuidance(ref, accepted, '--json').message)).toBe(
      'Run sess-1 is ready to apply.\nApply with: splitbrief continue sess-1 --project /project --action apply-as-is --json\nDiscard with: splitbrief continue sess-1 --project /project --action discard --json',
    );
  });

  it.each(['passed', 'none'] as const)(
    'names --action apply for a run whose review status is %s',
    (reviewStatus) => {
      const ready = makeWorkflowState({ phase: 'complete', reviewStatus, workspace });

      expect(String(applyCommand(ref, ready, '--json'))).toBe(
        'splitbrief continue sess-1 --project /project --action apply --json',
      );
      expect(String(readyToApplyGuidance(ref, ready, '--json').message)).toBe(
        'Run sess-1 is ready to apply.\nApply with: splitbrief continue sess-1 --project /project --action apply --json\nDiscard with: splitbrief continue sess-1 --project /project --action discard --json',
      );
    },
  );
});
