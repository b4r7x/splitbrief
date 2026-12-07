import type { RunnerConfig } from '../config/accessors/runner-config.js';
import type { CheckResult, Task, TaskId } from '../schemas/task.js';
import type { WorkflowState, PlannerConversation } from '../schemas/workflow/state.js';
import type { SeatSwitchRecord, SeatWait } from '../schemas/workflow/seat.js';
import type { RedCheck } from '../schemas/workflow/review-record.js';
import type { QueuedMessage } from '../schemas/workflow/queue.js';
import type { RecoveryAction, ReviewStatus } from '../schemas/enums.js';
import type {
  ConsultAnswer,
  ConsultQuestion,
  ConsultReason,
  ReportedDecision,
} from '../schemas/consult.js';
import type { RecoveryIssue } from '../schemas/recovery/schemas.js';
import type { Plan } from '../schemas/plan.js';
import type { TriageInput } from '../schemas/review/verdict.js';
import type { StepCut, StepRef } from '../schemas/run-step.js';

export type MachineAction = StateAction;

export type ResumeLoadResult =
  | { readonly kind: 'missing' }
  | { readonly kind: 'loaded'; readonly state: WorkflowState }
  | {
      readonly kind: 'invalid';
      readonly code: 'malformed' | 'future-version' | 'project-gone';
      readonly message: string;
    };

export type StateAction =
  | { type: 'START' }
  | { type: 'BEGIN_PLANNING' }
  | { type: 'PLAN_DONE'; tasks: Task[] }
  | { type: 'PLAN_COMPILED'; plan: Plan; tasks: Task[] }
  | { type: 'BEGIN_IMPLEMENTATION' }
  | { type: 'START_TASK'; taskId: TaskId }
  | { type: 'TASK_SENT' }
  | { type: 'RECORD_DISPATCH'; taskId: TaskId }
  | { type: 'RESUME_TASK' }
  | { type: 'VALIDATION_PASS' }
  | { type: 'VALIDATION_FAIL' }
  | { type: 'SKIP_TASK'; taskId: TaskId }
  | {
      type: 'UPDATE_TASK_CODE';
      taskId: TaskId;
      action: Task['action'];
      code?: string;
      codeByFile?: Record<string, string>;
      contextCodeByFile?: Record<string, string>;
    }
  | { type: 'ALL_DONE' }
  | { type: 'REVIEW_DONE'; reviewStatus: ReviewStatus; candidate?: Record<string, string> }
  | {
      type: 'RECORD_REVIEW';
      review: NonNullable<WorkflowState['review']>;
      messageIds?: readonly string[];
    }
  | { type: 'RECORD_TRIAGE'; record: NonNullable<WorkflowState['triage']>[number] }
  | { type: 'START_FIX_CYCLE'; lastFixTaskId?: TaskId }
  | {
      type: 'REVIEW_CORRECTION';
      text: string;
      approvedFix?: NonNullable<WorkflowState['pendingTriage']>['approvedFix'];
      keepFixing?: true;
    }
  | {
      type: 'QUEUE_TRIAGE';
      inputs: NonNullable<WorkflowState['pendingTriage']>['inputs'];
      question?: NonNullable<WorkflowState['pendingTriage']>['question'];
      reviewAfterTaskId?: TaskId;
      plannerConsult?: true;
    }
  | { type: 'RECORD_WORKSPACE'; workspace: NonNullable<WorkflowState['workspace']> }
  | {
      type: 'ACCEPT_AS_IS';
      findings: string[];
      redChecks?: RedCheck[];
      note?: string;
      by?: 'planner';
    }
  | {
      type: 'APPLY_REVIEW_START';
      merged: { path: string; checkoutHunks: string }[];
      triage?: TriageInput[];
    }
  | { type: 'APPLY_RECHECK_START'; merged: { path: string; checkoutHunks: string }[] }
  | { type: 'RECORD_APPLY_INTEGRATED'; integrated: NonNullable<WorkflowState['applyIntegrated']> }
  | { type: 'BIND_APPLY_INTEGRATED'; candidate: Record<string, string> }
  | { type: 'RECORD_APPLY_RECHECK'; failures: string[]; notRun: string[] }
  | { type: 'APPLY_START'; backupId: string }
  | { type: 'APPLY_DONE'; files: string[] }
  | { type: 'APPLY_RESTORED' }
  | { type: 'APPLY_UNDONE'; conflicts: string[] }
  | { type: 'CLOSE_RUN'; at?: string; as?: 'discarded'; patch?: string }
  | {
      type: 'INTERRUPT_STEP';
      step: StepRef;
      source: 'user' | 'watchdog' | 'seat';
      /** Where the stop landed: inside the call, or on a boundary — between two briefs, before a review, or at a gate. */
      cut: StepCut;
      partialRef?: { kind: 'session-log'; index: number };
      steer?: NonNullable<WorkflowState['interruptedStep']>['steer'];
      /** The files the cut brief wrote that are still changed, its declared files first; recorded only when it kept any. */
      kept?: readonly string[];
      /** The brief continues with the consult its ended attempt earned, asked this question again. */
      consult?: ConsultQuestion;
    }
  | { type: 'RESUME_STEP' }
  /** The cut call continues in place: the park clears and the phase stays as it is. */
  | { type: 'CONTINUE_STEP' }
  /**
   * A reject put back these paths: the stop no longer keeps them, and each brief in `booked` (the
   * briefs that booked one of them) that passed is open again.
   */
  | { type: 'RECORD_REJECT'; removed: readonly string[]; booked: readonly TaskId[] }
  | {
      type: 'RESTORE_BRIEF_PARK';
      step: Extract<StepRef, { kind: 'brief' }>;
      source: 'user' | 'watchdog' | 'seat';
      at: string;
    }
  | { type: 'SET_PLANNER_CONVERSATION'; conversation: PlannerConversation }
  | { type: 'CLEAR_PLANNER_CONVERSATION' }
  | { type: 'SET_PLANNER_SESSION_ID'; sessionId: string | null; skillDigest?: string }
  | { type: 'RESET_TASK'; taskId: TaskId; profile?: string | undefined }
  | { type: 'REPLACE_TASK'; taskId: TaskId; task: Task }
  | { type: 'INSERT_TASKS'; parentId: TaskId | null; afterTaskId?: TaskId; tasks: Task[] }
  | {
      type: 'RECORD_CONSULT';
      taskId: TaskId;
      revision: number;
      reason: ConsultReason;
      answer: ConsultAnswer;
    }
  | { type: 'RECORD_DECISIONS'; taskId: TaskId; decisions: readonly ReportedDecision[] }
  | { type: 'RECORD_CORRECTION'; taskId: TaskId; text: string; displayText?: string }
  | { type: 'COUNT_ATTEMPT'; taskId: TaskId; failure?: string | undefined }
  | { type: 'START_SCHEDULED_REVIEW'; afterTaskId: TaskId }
  | { type: 'CLEAR_SCHEDULED_REVIEW' }
  | { type: 'RECORD_CHECK_RESULTS'; taskId: TaskId; results: CheckResult[] }
  | { type: 'SET_SEAT_WAIT'; wait: SeatWait }
  | { type: 'CLEAR_SEAT_WAIT' }
  | { type: 'DECIDE_FOR_ME' }
  | { type: 'CORRECT_PLAN'; comment: string; messageIds?: string[] | undefined }
  | { type: 'ENQUEUE_USER_MSG'; message: QueuedMessage }
  | { type: 'MARK_INJECTING_NATIVE'; id: string; attempt?: number }
  | { type: 'MARK_DELIVERED_NATIVE'; id: string; via?: 'mid-call' }
  | { type: 'MARK_NATIVE_DELIVERY_FAILED'; id: string }
  | { type: 'MARK_POSSIBLE_DUPLICATE'; id: string }
  | {
      type: 'DRAIN_QUEUE';
      ids?: string[];
      destination?: 'implementer' | 'reviewer';
      via?: 'mid-call';
    }
  | { type: 'CLEAR_QUEUE' }
  | { type: 'SET_PENDING_RECOVERY'; issue: RecoveryIssue }
  | { type: 'MARK_RECOVERY_APPLYING'; action: RecoveryAction }
  | { type: 'RESOLVE_PENDING_RECOVERY' }
  | { type: 'RESTART_ATTEMPT_ON_SEAT'; taskId: TaskId; profile?: string | undefined }
  | ({ type: 'RECORD_SEAT_SWITCH' } & Omit<SeatSwitchRecord, 'ts'>);

export interface TokenBudget {
  system: number;
  taskBody: number;
  outputReserve: number;
  total: number;
  remaining: number;
}

export type CodeContext =
  | { mode: 'whole-file'; content: string }
  | { mode: 'function-level'; imports: string; targetFunction: string; otherExports: string[] };

export interface SeatSkillContext {
  skillsContext?: string | undefined;
  /** Renders the run's selected skills for a runner in its workspace. */
  skillDelivery?: ((runner: RunnerConfig, workspaceDir: string) => string) | undefined;
}

export interface ProjectContext extends SeatSkillContext {
  name: string;
  dir: string;
  /** Whether this pass has an explicit skill selection, including a clear. */
  hasSkillOverride?: boolean | undefined;
  /** Where the run's global skills live: an implementer in isolation may read them, never write. */
  skillRoots?: readonly string[] | undefined;
}
