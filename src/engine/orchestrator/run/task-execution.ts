import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { Summary } from '../../../core/schemas/summary.js';

import { buildSummary } from '../summary/build.js';
import { runCodeDir } from '../kept-work.js';
import { runBaseGate } from '../validation/base-gate.js';
import type { RunTasksAndReviewOptions } from './types.js';
import { buildAndReview } from './build-and-review.js';
import { ensureRunWorkspace } from './workspace.js';

export async function runTasksAndReview(
  opts: RunTasksAndReviewOptions,
): Promise<{ summary: Summary; completed: boolean; state: WorkflowState }> {
  const { setTrackedState, setCurrentTask } = opts;
  const initialWctx = opts.wctx;
  const { summaryBase } = opts;
  let { state } = opts;
  const bail = () => ({
    summary: buildSummary({ ...summaryBase, state }),
    completed: false,
    state,
  });

  if (opts.planning.disposition !== 'ready-for-tasks') {
    return bail();
  }

  const ref = { projectDir: initialWctx.projectDir, sessionId: initialWctx.sessionId };
  state = await ensureRunWorkspace(ref, initialWctx, state);
  setTrackedState(state);
  const wctx = {
    ...initialWctx,
    workspaceDir: runCodeDir(initialWctx.projectDir, state.workspace),
  };
  const baseGate = await runBaseGate({
    ref,
    workspaceDir: wctx.workspaceDir,
    config: wctx.config,
    bus: wctx.bus,
    state,
    phase: state.phase,
    signal: wctx.signal,
  });
  if (wctx.signal?.aborted) return bail();
  return buildAndReview({
    wctx: { ...wctx, baseGate },
    state,
    ref,
    summaryBase,
    setTrackedState,
    setCurrentTask,
  });
}
