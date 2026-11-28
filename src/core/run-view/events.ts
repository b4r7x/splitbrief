import type { CrewSeatId } from '../crew/identity.js';
import type { SeatIdentity } from '../providers/seat-identity.js';
import type { MessageTiming } from '../queue/state.js';
import type { FileAction, RunnerKind, TaskCompletionMethod } from '../schemas/enums.js';
import type { ClarificationQuestion } from '../schemas/question.js';
import type { RUNNER_CALL_ROLES } from '../schemas/runner-call.js';
import type { RecoveryIssue } from '../schemas/recovery/schemas.js';
import type { StepCut, StepRef } from '../schemas/run-step.js';
import type { CheckResult } from '../schemas/task.js';
import type { SeatWait } from '../schemas/workflow/seat.js';

// The engine events the run view folds, by the fields it reads. `core/` cannot import the engine
// schema; `engine/events/run-view-events.test.ts` checks each engine event is assignable here.

export type SeatWaitStartedEvent = {
  type: 'seat_wait_started';
  seat: CrewSeatId;
  resetAt: string;
  tool?: string | undefined;
  wait?: SeatWait | undefined;
};
export type SeatWaitEndedEvent = {
  type: 'seat_wait_ended';
  seat: CrewSeatId;
  kept?: true | undefined;
};

export type RecoveryPromptedEvent = {
  type: 'recovery_prompted';
  issue?: RecoveryIssue | undefined;
  at?: StepRef | undefined;
};
export type RecoveryResolvedEvent = { type: 'recovery_resolved'; issueId: string };

export type PlannerQuestionsAskedEvent = {
  type: 'planner_questions_asked';
  questions: readonly ClarificationQuestion[];
};
export type TurnInterruptedEvent = {
  type: 'turn_interrupted';
  at?: StepCut | undefined;
  kept?: readonly string[] | undefined;
  step?: StepRef | undefined;
};
export type RunFailedEvent = { type: 'run_failed'; message: string };
/** The seats a run pass holds: `reviewerSeat` is present when REVIEW is None for that pass. */
export type WorkflowConfigEvent = { type: 'workflow_config' } & SeatIdentity;
type SeatCall = {
  callId: string;
  role: (typeof RUNNER_CALL_ROLES)[number];
};
export type RunnerCallStartedEvent = SeatCall & { type: 'runner_call_started' };
export type RunnerModelEvent = SeatCall & {
  type: 'runner_call_session_id';
  runnerName?: string | undefined;
  model?: string | undefined;
  backendKind: RunnerKind;
  resolvedModel?: string | undefined;
};
/**
 * An attempt takes the workspace, or its BUILD call starts, with the brief files that a put-back of
 * the attempt leaves.
 */
export type AttemptStartedEvent = {
  type: 'task_attempt_started' | 'implementer_generate_running';
  keptAtStart?: number | undefined;
};
/**
 * The row of a brief start, an attempt revert, a brief restore or a denied write, or the end of a
 * step that recorded the brief's writes or the start of the consult of the brief, with the brief
 * files it left.
 */
export type BriefKeptEvent = {
  type: 'task_started' | 'task_writes_recorded' | 'consult_started' | 'info' | 'warning' | 'error';
  briefKept?: number | undefined;
};
export type RunRejectedEvent = { type: 'run_rejected'; restored: readonly string[] };

export type TasksPlannedEvent = {
  type: 'tasks_planned';
  tasks: readonly { id: string; title: string; file: string; action: FileAction }[];
  total: number;
};
export type TaskStartedEvent = {
  type: 'task_started';
  taskId: string;
  title: string;
  total: number;
  file: string;
  files?: readonly string[] | undefined;
  action: FileAction;
  tool?: string | undefined;
  model?: string | undefined;
  axes?: readonly string[] | undefined;
  backendKind?: RunnerKind | undefined;
  implementerProfile?: string | undefined;
};
export type WorkflowResumedEvent = { type: 'workflow_resumed' };
export type TaskCompletedEvent = {
  type: 'task_completed';
  taskId: string;
  method: TaskCompletionMethod;
};
export type TaskSkippedEvent = { type: 'task_skipped'; taskId: string };
export type TaskEscalatingEvent = { type: 'task_escalating'; taskId: string };
export type TaskReplacedEvent = { type: 'task_replaced'; taskId: string; revision: number };
export type QueueReaderEvent = {
  type: 'queue_reader';
  seat?: CrewSeatId | undefined;
  taskId?: string | undefined;
  timing?: MessageTiming | undefined;
};
export type TaskResetEvent = { type: 'task_reset'; taskId: string };
export type ChecksRunEvent = {
  type: 'checks_run';
  taskId: string;
  results: readonly CheckResult[];
};
export type WorkflowCompleteEvent = {
  type: 'workflow_complete';
  completedTasks?: number | undefined;
};

export type BriefEvent =
  | TasksPlannedEvent
  | TaskStartedEvent
  | WorkflowResumedEvent
  | TaskCompletedEvent
  | TaskSkippedEvent
  | TaskEscalatingEvent
  | TaskReplacedEvent
  | TaskResetEvent
  | ChecksRunEvent
  | WorkflowCompleteEvent;
