import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { makeNoValidationConfig } from '#testing/helpers/factories/config.js';
import { makeCallbacks } from '#testing/helpers/orchestrator-factories.js';
import {
  cleanupTaskProjects,
  makeTaskWorkflowContext,
  setupTaskProject,
} from '#testing/helpers/orchestrator-task-context.js';
import { CONFIRM_PHRASE, type TieredApprovalResponse } from '../../../core/approval/types.js';
import { readEvidenceLedger } from '../../../core/evidence/ledger-storage.js';
import { captureWorkspaceSnapshot } from '../isolation/entry-snapshot.js';
import { gateTaskAttempt } from '../task/gates/attempt.js';

afterEach(cleanupTaskProjects);

async function applyGate(files: string[], response: TieredApprovalResponse) {
  const ref = setupTaskProject();
  const task = makeTask({ suggestedFiles: ['normal.ts', ...files] });
  const state = makeImplState([task]);
  const onTieredApproval = vi.fn(async () => response);
  const { callbacks } = makeCallbacks({ onTieredApproval });
  const wctx = makeTaskWorkflowContext({ ...ref, config: makeNoValidationConfig(), callbacks });
  try {
    const taskStartSnapshot = await captureWorkspaceSnapshot(ref.projectDir, ref);
    const workspace = await wctx.isolation.acquire({
      role: 'implementer',
      config: wctx.config,
      brief: { task, taskStartSnapshot },
    });
    for (const file of files) writeFileSync(join(workspace.projectDir, file), 'changed');
    const stopped = await gateTaskAttempt({
      wctx,
      task,
      state,
      workspace,
      approvals: { approvedFiles: [] },
    });
    return { stopped, onTieredApproval, ledger: readEvidenceLedger(ref) };
  } finally {
    await wctx.isolation.dispose();
  }
}

it('writes approval evidence to the ledger', async () => {
  const { stopped, ledger, onTieredApproval } = await applyGate(['.env.local'], {
    decision: 'confirm',
    phrase: CONFIRM_PHRASE,
    reason: 'approved',
  });
  expect(stopped).toBeUndefined();
  expect(onTieredApproval).toHaveBeenCalledTimes(1);
  expect(ledger?.approvals).toEqual([
    expect.objectContaining({ taskId: 'T001', actionDescription: 'write .env.local' }),
  ]);
});

it('records no approval evidence for an automatic allow', async () => {
  const { stopped, ledger, onTieredApproval } = await applyGate(['normal.ts'], {
    decision: 'deny',
    reason: 'unexpected approval prompt',
  });
  expect(stopped).toBeUndefined();
  expect(onTieredApproval).not.toHaveBeenCalled();
  expect(ledger).toBeNull();
});

it('each denied path records one rejection', async () => {
  const files = ['.env', '.env.local'];
  const { stopped, ledger, onTieredApproval } = await applyGate(files, {
    decision: 'deny',
    reason: 'denied',
  });
  expect(stopped?.pendingRecovery).toMatchObject({ reason: 'approval-denied', files });
  expect(onTieredApproval).toHaveBeenCalledTimes(files.length);
  expect(
    ledger?.rejections?.map(({ taskId, actionDescription }) => [taskId, actionDescription]),
  ).toEqual(files.map((file) => ['T001', `write ${file}`]));
});
