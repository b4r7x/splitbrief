import type { TieredApprovalRequest } from '../../../core/approval/types.js';
import { protectedWriteClass } from './action-classifier.js';
import { gateConfirmTier } from './confirm.js';
import type { GateActionInput, GateDecision } from './types.js';

export async function gateAction(input: GateActionInput): Promise<GateDecision> {
  const { actionDescription, targetPath, projectDir, phase, taskId } = input;
  const actionClass = protectedWriteClass(targetPath, projectDir);
  if (actionClass === null) return { allow: true };

  const request: TieredApprovalRequest = {
    tier: 'confirm',
    actionClass,
    actionDescription,
    phase,
    ...(taskId !== undefined && { taskId }),
  };
  return gateConfirmTier({ input, request, actionClass });
}
