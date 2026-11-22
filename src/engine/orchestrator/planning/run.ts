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

  const attachments = [...(opts.attachments ?? []), ...(wctx.drainPendingAttachments?.() ?? [])];
  const optsWithContext: PlanningPhaseOptions = {
    ...opts,
    state,
    ...(attachments.length > 0 ? { attachments } : {}),
  };

  const session = await runPlanningSession(optsWithContext);
  if (session.disposition === 'terminal') return session;
  return runPlanApproval(optsWithContext, session.state);
}
