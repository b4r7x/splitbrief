import type { ApprovalTier } from '../../../core/approval/types.js';
import type { TaskId } from '../../../core/schemas/task.js';
import type { Phase } from '../../../core/schemas/enums.js';
import type { ActionClass } from '../../../core/schemas/enums.js';
import type { OrchestratorCallbacks } from '../types.js';
import type { EventBus } from '../../events/types.js';

export type GateActionInput = {
  actionDescription: string;
  targetPath: string;
  projectDir: string;
  sessionId: string;
  phase: Phase;
  taskId?: TaskId;
  bus: EventBus;
  /** A path-level BUILD receipt cannot identify the writer of a later edit. */
  requireFreshConfirmation?: boolean;
  callbacks?: Partial<OrchestratorCallbacks> | undefined;
};

export type GateDecision = {
  allow: boolean;
  /** The confirmation was cancelled: the user stopped the run there, and denied nothing. */
  cancelled?: true;
  reason?: string;
  tier?: ApprovalTier;
  actionClass?: ActionClass;
  actionDescription?: string;
  confirmReason?: string;
  confirmApprovals?: Array<{
    tier: 'confirm';
    actionClass: ActionClass;
    actionDescription: string;
    reason: string;
  }>;
};
