import type { RunCommandRef } from '../../../../core/recovery/resume-command.js';
import type { OrchestratorCallbacks } from '../../types.js';
import type { Config } from '../../../../core/schemas/config.js';
import type { RecoveryAction } from '../../../../core/schemas/enums.js';
import type { RecoveryIssue } from '../../../../core/schemas/recovery/schemas.js';
import type { WorkflowState } from '../../../../core/schemas/workflow/state.js';
import type { UserMessageInput } from '../../../../core/types/user-input.js';
import type { EventBus } from '../../../events/types.js';
import type { ModelCacheAccessor } from '../../../providers/model/runtime-snapshot.js';

export type RecoveryActionBlockedCode =
  | 'no-pending-recovery'
  | 'action-not-available'
  | 'unsafe-continue'
  | 'missing-current-task'
  | 'skip-evidence-failed'
  | 'unconfirmed-workspace-writes'
  | 'isolation-project-moved'
  | 'profile-not-found'
  | 'seat-swap-unavailable'
  | 'fallback-read-failed'
  | 'candidate-not-offered';

export type RecoveryActionAppliedStatus =
  | 'continued'
  | 'closed'
  | 'skipped-current-task'
  | 'retry-current-task';

export type ApplyRecoveryActionResult =
  | ({
      ok: true;
      action: RecoveryAction;
      issue: RecoveryIssue;
      state: WorkflowState;
      implementerProfile?: string | undefined;
      currentConfig?: Config | undefined;
    } & (
      | { status: 'continued'; correctionRecorded: boolean }
      | { status: Exclude<RecoveryActionAppliedStatus, 'continued'> }
    ))
  | {
      ok: false;
      action: RecoveryAction;
      state: WorkflowState;
      status: 'blocked';
      code: RecoveryActionBlockedCode;
      message: string;
      issue?: RecoveryIssue | undefined;
      implementerProfile?: string | undefined;
    };

export type ApplyRecoveryActionBlocked = Extract<ApplyRecoveryActionResult, { ok: false }>;

export interface ApplyRecoveryActionOptions extends RunCommandRef {
  state: WorkflowState;
  action: RecoveryAction;
  bus: EventBus;
  config?: Config | undefined;
  onTieredApproval?: OrchestratorCallbacks['onTieredApproval'];
  modelCache?: ModelCacheAccessor | undefined;
  /** `revise`, `continue` and a seat-level retry: what the operator wants changed. */
  comment?: UserMessageInput | undefined;
  /**
   * The config the run's next entry runs on: `retry-later` holds its seat, and an answer reads
   * REVIEW None from it. Left out, `config` is the next entry's.
   */
  entryConfig?: Config | undefined;
}

export type ApplyRecoveryActionOptionsWithIssue = ApplyRecoveryActionOptions & {
  issue: RecoveryIssue;
};
