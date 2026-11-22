import { resolveApproveLevel } from '../../../core/config/runtime/resolve.js';
import { runPlanningSession } from './session.js';
import { runPlanApproval } from './approval.js';
import type { PlanningPhaseOptions, PlanningPhaseResult } from './types.js';

export async function runPlanningPhase(opts: PlanningPhaseOptions): Promise<PlanningPhaseResult> {
  const { wctx } = opts;
  const { config } = wctx;
  const approveLevel = resolveApproveLevel(config);

  let state = opts.state;
  if (state.approve !== approveLevel) {
    state = { ...state, approve: approveLevel };
  }

  const optsWithContext = { ...opts, state };

  const session = await runPlanningSession(optsWithContext);
  if (session.disposition === 'terminal') return session;
  return runPlanApproval(optsWithContext, session.state);
}
