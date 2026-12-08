import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import {
  makeCallbacks,
  makeImplementer,
  makePlanner,
  TEST_SINKS,
} from '#testing/helpers/orchestrator-factories.js';
import { cleanupTempDir, createTempProjectDir } from '#testing/helpers/temp-dir.js';
import { runTrackedWorkflow, settleTrackedWorkflows } from '#testing/helpers/tracked-workflow.js';
import { typedCallFromTasks } from '#testing/helpers/typed-planner.js';
import { readEvidenceLedger } from '../../../core/evidence/ledger-storage.js';
import { ensureSessionDir } from '../../../core/sessions/spec-files.js';
import { loadState } from '../../../core/state/persistence.js';
import { WORKFLOW_USER_CANCELLED_ABORT_REASON } from '../../events/workflow-cancel.js';
import type { ImplementerOptions } from '../../implementers/types.js';

const dirs: string[] = [];
afterEach(async () => {
  await settleTrackedWorkflows();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) cleanupTempDir(dir);
});

/**
 * Holds the put-back of an attempt until the run either waits for it or closes without it, so the
 * close and the put-back never race: the order the run takes decides what the close reads.
 */
async function holdPutBack(): Promise<void> {
  const entries = await import('../isolation/entry-snapshot.js');
  const isolation = await import('../isolation/create.js');
  const close = await import('./close.js');
  const { restoreWorkspaceFiles } = entries;
  const { createRunIsolation } = isolation;
  const { closeRunIfOpen } = close;
  const held = Promise.withResolvers<void>();
  vi.spyOn(entries, 'restoreWorkspaceFiles').mockImplementation(async (input) => {
    await held.promise;
    return restoreWorkspaceFiles(input);
  });
  vi.spyOn(isolation, 'createRunIsolation').mockImplementation((opts) => {
    const handle = createRunIsolation(opts);
    return {
      ...handle,
      putBacksSettled: () => {
        held.resolve();
        return handle.putBacksSettled();
      },
    };
  });
  vi.spyOn(close, 'closeRunIfOpen').mockImplementation(async (...args) => {
    try {
      return await closeRunIfOpen(...args);
    } finally {
      held.resolve();
    }
  });
}

describe('End run during a brief that wrote a file in the project folder', () => {
  it('books for the cut brief only files that its put-back left in the project', async () => {
    const projectDir = createTempProjectDir('end-run-put-back-');
    dirs.push(projectDir);
    createTestGitRepo(projectDir);
    const ref = { projectDir, sessionId: 'end-run-put-back-sid' };
    ensureSessionDir(projectDir, ref.sessionId);
    await holdPutBack();
    const controller = new AbortController();

    await runTrackedWorkflow({
      prepared: makePreparedExecution({
        ...ref,
        feature: 'end the run after a write',
        config: makeConfig({
          validation: { endChecks: false, testCommand: 'noop' },
          workflow: { approve: 'none', isolation: 'none' },
        }),
      }),
      sinks: TEST_SINKS,
      callbacks: makeCallbacks().callbacks,
      signal: controller.signal,
      _planner: makePlanner({ typedCall: typedCallFromTasks([makeTask({ id: 'T001' })]) }),
      _implementer: makeImplementer({
        implement: vi.fn().mockImplementation(async (opts: ImplementerOptions) => {
          mkdirSync(join(opts.projectDir, 'src'), { recursive: true });
          writeFileSync(join(opts.projectDir, 'src/marker.ts'), 'export const MARKER = 1;\n');
          controller.abort(WORKFLOW_USER_CANCELLED_ABORT_REASON);
          return { success: false, output: '' };
        }),
      }),
    });

    expect(loadState(ref)?.closed?.as).toBe('ended');
    expect(existsSync(join(projectDir, 'src/marker.ts'))).toBe(false);
    const booked = readEvidenceLedger(ref)?.tasks.find((task) => task.id === 'T001');
    expect(booked?.changedFiles.filter((file) => !existsSync(join(projectDir, file)))).toEqual([]);
  });
});
