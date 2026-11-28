import { expectTypeOf, it } from 'vitest';
import type {
  AttemptStartedEvent,
  BriefKeptEvent,
  ChecksRunEvent,
  PlannerQuestionsAskedEvent,
  QueueReaderEvent,
  RecoveryPromptedEvent,
  RecoveryResolvedEvent,
  RunFailedEvent,
  RunRejectedEvent,
  RunnerCallStartedEvent,
  RunnerModelEvent,
  SeatWaitEndedEvent,
  SeatWaitStartedEvent,
  TaskCompletedEvent,
  TaskEscalatingEvent,
  TaskReplacedEvent,
  TaskResetEvent,
  TaskSkippedEvent,
  TaskStartedEvent,
  TasksPlannedEvent,
  TurnInterruptedEvent,
  WorkflowCompleteEvent,
  WorkflowConfigEvent,
  WorkflowResumedEvent,
} from '../../core/run-view/events.js';
import type { EngineEventOf } from './types.js';

it('gives the run view every field it folds from each engine event', () => {
  expectTypeOf<EngineEventOf<'seat_wait_started'>>().toExtend<SeatWaitStartedEvent>();
  expectTypeOf<EngineEventOf<'seat_wait_ended'>>().toExtend<SeatWaitEndedEvent>();
  expectTypeOf<EngineEventOf<'tasks_planned'>>().toExtend<TasksPlannedEvent>();
  expectTypeOf<EngineEventOf<'task_started'>>().toExtend<TaskStartedEvent>();
  expectTypeOf<EngineEventOf<'workflow_resumed'>>().toExtend<WorkflowResumedEvent>();
  expectTypeOf<EngineEventOf<'task_completed'>>().toExtend<TaskCompletedEvent>();
  expectTypeOf<EngineEventOf<'task_skipped'>>().toExtend<TaskSkippedEvent>();
  expectTypeOf<EngineEventOf<'task_escalating'>>().toExtend<TaskEscalatingEvent>();
  expectTypeOf<EngineEventOf<'task_replaced'>>().toExtend<TaskReplacedEvent>();
  expectTypeOf<EngineEventOf<'queue_reader'>>().toExtend<QueueReaderEvent>();
  expectTypeOf<EngineEventOf<'task_reset'>>().toExtend<TaskResetEvent>();
  expectTypeOf<EngineEventOf<'checks_run'>>().toExtend<ChecksRunEvent>();
  expectTypeOf<EngineEventOf<'workflow_complete'>>().toExtend<WorkflowCompleteEvent>();
});

it('gives the run view every field it folds from the halt events', () => {
  expectTypeOf<EngineEventOf<'recovery_prompted'>>().toExtend<RecoveryPromptedEvent>();
  expectTypeOf<EngineEventOf<'recovery_resolved'>>().toExtend<RecoveryResolvedEvent>();
});

it('gives the run view every field it folds from the ask and stop events', () => {
  expectTypeOf<EngineEventOf<'planner_questions_asked'>>().toExtend<PlannerQuestionsAskedEvent>();
  expectTypeOf<EngineEventOf<'turn_interrupted'>>().toExtend<TurnInterruptedEvent>();
  expectTypeOf<EngineEventOf<'run_failed'>>().toExtend<RunFailedEvent>();
  expectTypeOf<EngineEventOf<'run_rejected'>>().toExtend<RunRejectedEvent>();
});

it('gives the run view the crew of a run pass and the model reports of its calls', () => {
  expectTypeOf<EngineEventOf<'workflow_config'>>().toExtend<WorkflowConfigEvent>();
  expectTypeOf<EngineEventOf<'runner_call_started'>>().toExtend<RunnerCallStartedEvent>();
  expectTypeOf<EngineEventOf<'runner_call_session_id'>>().toExtend<RunnerModelEvent>();
});

it('gives the run view the brief files that an attempt and its BUILD call start on', () => {
  expectTypeOf<EngineEventOf<'task_attempt_started'>>().toExtend<AttemptStartedEvent>();
  expectTypeOf<EngineEventOf<'implementer_generate_running'>>().toExtend<AttemptStartedEvent>();
});

it('gives the run view the brief files a revert, a restore, a denial row, a step that recorded the writes or a consult start left', () => {
  expectTypeOf<EngineEventOf<'task_writes_recorded'>>().toExtend<BriefKeptEvent>();
  expectTypeOf<EngineEventOf<'consult_started'>>().toExtend<BriefKeptEvent>();
  expectTypeOf<EngineEventOf<'info'>>().toExtend<BriefKeptEvent>();
  expectTypeOf<EngineEventOf<'warning'>>().toExtend<BriefKeptEvent>();
  expectTypeOf<EngineEventOf<'error'>>().toExtend<BriefKeptEvent>();
});
