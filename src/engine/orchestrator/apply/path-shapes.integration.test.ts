import { appendFileSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { withApplyRun } from '#testing/helpers/apply-run.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { makeBusRecorder } from '#testing/helpers/orchestrator-factories.js';
import { saveState } from '../../../core/state/persistence.js';
import { readChangeEntryForDiff } from '../approval/file-snapshots/entry/read.js';
import { readApplyEntry } from './entry-read.js';
import { runApply } from './run.js';
import { captureReviewedCandidate } from './states.js';

function replaceFolderWithFile(dir: string): void {
  writeFileSync(join(dir, 'legacy'), 'replacement\n');
}

it.each([
  {
    shape: 'folder to file',
    workspace: replaceFolderWithFile,
    observe: 'workspace',
    apply: 'halted',
    undo: null,
    review: 'absent',
  },
  {
    shape: 'file to folder',
    checkout(dir: string) {
      mkdirSync(join(dir, 'legacy'));
    },
    observe: 'checkout',
    apply: 'halted',
    undo: null,
    review: 'fs-invalid-id',
  },
  {
    shape: 'folder to ignored file',
    checkout(dir: string) {
      appendFileSync(join(dir, '.git/info/exclude'), '\n/legacy\n!/legacy/\n');
      replaceFolderWithFile(dir);
    },
    observe: 'checkout',
    apply: 'applied',
    undo: null,
    review: 'absent',
  },
  {
    shape: 'folder to symlink',
    workspace(dir: string) {
      symlinkSync('target', join(dir, 'legacy'));
    },
    observe: 'workspace',
    apply: 'halted',
    undo: null,
    review: 'path-symlink-parent',
  },
  {
    shape: 'circular parent symlink',
    checkout(dir: string) {
      symlinkSync('legacy', join(dir, 'legacy'));
    },
    observe: 'checkout',
    apply: 'halted',
    undo: null,
    review: 'path-symlink-parent',
  },
  {
    shape: 'missing path',
    observe: 'workspace',
    apply: 'applied',
    undo: { kind: 'absent' },
    review: 'absent',
  },
  {
    shape: 'same replacement on both sides',
    workspace: replaceFolderWithFile,
    checkout: replaceFolderWithFile,
    observe: 'checkout',
    apply: 'applied',
    undo: null,
    review: 'absent',
  },
])('classifies $shape for Apply, Undo Apply and review scope', async (row) => {
  const path = row.shape === 'file to folder' ? 'legacy' : 'legacy/old.txt';
  const ignoredReplacement = row.shape === 'folder to ignored file';
  await withApplyRun(
    { ...(!ignoredReplacement && { [path]: 'old\n' }), 'target/old.txt': 'linked\n' },
    {
      sessionId: 'apply-path-shapes',
      atBase(dir) {
        if (!ignoredReplacement) return;
        mkdirSync(join(dir, 'legacy'));
        writeFileSync(join(dir, path), 'old\n');
      },
    },
    async (run) => {
      rmSync(join(run.ws, 'legacy'), { recursive: true });
      row.workspace?.(run.ws);
      if (row.checkout !== undefined) {
        rmSync(join(run.dir, 'legacy'), { recursive: true });
        row.checkout(run.dir);
      }
      writeFileSync(join(run.ws, 'ready.txt'), 'ready\n');

      const observedDir = row.observe === 'workspace' ? run.ws : run.dir;
      await expect.soft(readApplyEntry(observedDir, path), 'Undo Apply').resolves.toEqual(row.undo);
      const review = readChangeEntryForDiff(observedDir, path);
      if (row.review === 'absent') {
        await expect.soft(review, 'review scope').resolves.toEqual({ kind: 'absent' });
      } else {
        await expect.soft(review, 'review scope').rejects.toMatchObject({ kind: row.review });
      }

      const ref = { projectDir: run.dir, sessionId: run.sessionId };
      const reviewedCandidate = await captureReviewedCandidate({
        ...ref,
        workspace: run.workspace,
      });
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
      expect(result.outcome, result.state.pendingRecovery?.details.join('\n')).toBe(row.apply);
      expect(existsSync(join(run.dir, 'ready.txt'))).toBe(row.apply === 'applied');
    },
  );
});
