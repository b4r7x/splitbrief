import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeBusRecorder, makeWctx } from '#testing/helpers/orchestrator-factories.js';
import { setupProject } from '#testing/helpers/planning-phase.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { createInitialState } from '../../../core/state/machine.js';
import { saveState } from '../../../core/state/persistence.js';
import { readEvidenceLedger } from '../../../core/evidence/ledger-storage.js';
import { runPlanApproval } from '../planning/approval.js';
import { gateAction } from './gate-action.js';

describe('plan and write gate', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) cleanupTempDir(dir);
  });

  it.each([
    { path: 'package.json', listed: true, approve: 'plan', saved: true, asks: false },
    { path: '.env.local', listed: false, approve: 'plan', saved: false, asks: true },
    { path: 'src/ordinary.ts', listed: true, approve: 'plan', saved: false, asks: false },
    { path: 'pnpm-lock.yaml', listed: true, approve: 'none', saved: false, asks: true },
  ] as const)(
    'plan approval and the later write agree on $path',
    async ({ path, listed, approve, saved, asks }) => {
      const ref = setupProject(dirs);
      const task = makeTask({
        protectedOperations: listed ? [{ path, operation: 'write' }] : [],
      });
      const state = {
        ...createInitialState('change files'),
        phase: 'reviewing-plan' as const,
        tasks: [task],
      };
      saveState(ref, state);
      const config = makeConfig({ workflow: { approve } });
      const onApprovalNeeded = vi.fn(async () => ({ approved: true }) as const);
      const onTieredApproval = vi.fn(async () => ({ decision: 'deny', reason: 'denied' }) as const);
      const callbacks = { onApprovalNeeded, onTieredApproval, onComplete: () => {} };
      const { bus } = makeBusRecorder();
      const wctx = makeWctx({ ...ref, config, callbacks, bus });
      const planned = await runPlanApproval(
        { wctx, planner: wctx.planner, state, feature: state.feature },
        state,
      );
      const actionDescription = `write ${path}`;

      expect(planned.disposition).toBe('ready-for-tasks');
      if (approve === 'none') {
        expect(onApprovalNeeded).not.toHaveBeenCalled();
      } else {
        expect(onApprovalNeeded).toHaveBeenCalledWith('plan', expect.any(String), [
          ...(saved ? [actionDescription] : []),
        ]);
      }
      const approvals = readEvidenceLedger(ref)?.approvals ?? [];
      expect(approvals.map((approval) => approval.actionDescription)).toEqual(
        saved ? [actionDescription] : [],
      );

      const input = {
        ...ref,
        bus,
        callbacks,
        phase: planned.state.phase,
        actionDescription,
        targetPath: path,
      };
      const decision = await gateAction(input);

      expect(decision.allow).toBe(!asks);
      expect(onTieredApproval).toHaveBeenCalledTimes(asks ? 1 : 0);
      if (asks) {
        expect(onTieredApproval).toHaveBeenCalledWith(
          expect.objectContaining({ tier: 'confirm', actionDescription }),
        );
      }
    },
  );
});
