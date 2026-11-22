import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { withApplyRun } from '#testing/helpers/apply-run.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { makeBusRecorder } from '#testing/helpers/orchestrator-factories.js';
import { saveState } from '../../../core/state/persistence.js';
import { runApply } from './run.js';
import { captureReviewedCandidate } from './states.js';

it.each(['workspace', 'checkout'] as const)(
  'review F1: Apply honors a reviewed deletion with an ignored replacement in the %s',
  async (side) => {
    await withApplyRun(
      {},
      {
        sessionId: 'ignored-replacement',
        atBase(dir) {
          mkdirSync(join(dir, 'legacy'));
          writeFileSync(join(dir, 'legacy/old.txt'), 'old\n');
        },
      },
      async (run) => {
        rmSync(join(run.ws, 'legacy'), { recursive: true });
        writeFileSync(join(run.ws, 'ready.txt'), 'ready\n');
        const ref = { projectDir: run.dir, sessionId: run.sessionId };
        const input = { ...ref, workspace: run.workspace };
        const reviewedCandidate = await captureReviewedCandidate(input);
        expect(reviewedCandidate['legacy/old.txt']).toBe('absent');
        appendFileSync(join(run.dir, '.git/info/exclude'), '\n/legacy\n!/legacy/\n');
        if (side === 'checkout') rmSync(join(run.dir, 'legacy'), { recursive: true });
        writeFileSync(join(side === 'checkout' ? run.dir : run.ws, 'legacy'), 'generated\n');
        expect(await captureReviewedCandidate(input)).toEqual(reviewedCandidate);
        const state = makeWorkflowState({
          phase: 'complete',
          reviewStatus: 'passed',
          workspace: run.workspace,
          reviewedCandidate,
        });
        saveState(ref, state);
        const result = await runApply({
          wctx: { ...ref, bus: makeBusRecorder().bus },
          state,
          reviewNone: false,
        });
        expect(result.outcome, result.state.pendingRecovery?.details.join('\n')).toBe('applied');
        expect(existsSync(join(run.dir, 'legacy/old.txt'))).toBe(false);
        expect(existsSync(join(run.dir, 'ready.txt'))).toBe(true);
      },
    );
  },
);
