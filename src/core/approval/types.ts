import type { ActionClass } from '../schemas/enums.js';
import type { Phase } from '../schemas/enums.js';
import type { TaskId } from '../schemas/task.js';
import type { UserMessageInput } from '../types/user-input.js';

export const CONFIRM_PHRASE = 'I confirm';

/** The reason a person's deny carries. Runs store this code; `denialReasonText` gives its words. */
export const USER_DENIED_REASON = 'user_denied';

/** The words a deny reason reads as wherever a run shows it. */
export function denialReasonText(reason: string): string {
  return reason === USER_DENIED_REASON ? 'you declined the write' : reason;
}

/** What a gate does with an action class: let it through, or ask for a confirmation. */
export type ApprovalTier = 'auto' | 'confirm';

export type TieredApprovalRequest = {
  tier: 'confirm';
  actionClass: ActionClass;
  actionDescription: string;
  taskId?: TaskId | undefined;
  phase: Phase;
};

export type TieredApprovalResponse =
  | { decision: 'deny'; reason: string }
  | { decision: 'confirm'; phrase: string; reason: string };

export type ApprovalReviewResult =
  | ({
      approved: true;
      action?: undefined;
      comment?: undefined;
    } & (
      | { unattended?: undefined; allowProtectedWrites?: undefined }
      | { unattended: true; allowProtectedWrites?: true | undefined }
    ))
  | { approved: false; action: 'edit'; comment?: string | undefined }
  | {
      approved: false;
      action: 'revise';
      message: UserMessageInput;
      taskIds?: TaskId[] | undefined;
      /** The continuation already recorded this correction as a user message. */
      messageId?: string | undefined;
    }
  | { approved: false; action: 'end-run'; comment?: undefined }
  // No decision: a superseded or torn-down prompt. The gate re-asks rather than
  // reading silence as an answer; only 'end-run' ends a run.
  | { approved: false; action?: undefined; comment?: undefined };
