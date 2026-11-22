import type { EngineEvent, EngineEventOf } from '../../../engine/events/types.js';

const TRANSCRIPT_ROWLESS_EVENT_TYPES = [
  'workflow_started',
  'workflow_config',
  'spec_approved',
  'spec_rejected',
  'spec_regenerated',
  'plan_approved',
  'plan_rejected',
  'plan_regenerated',
  'plan_card_opened',
  'planner_questions_asked',
  'briefs_approved',
  'briefs_rejected',
  'all_tasks_done',
  'planner_status',
  'planner_heartbeat',
  'steerable_call',
  'drift_chain_detected',
  'drift_report',
  'approval_mode_changed',
  'snapshot_created',
  'snapshot_restored',
  'snapshot_restore_conflict',
  'mode_resolved',
  'mode_advice',
  'instant_plan_received',
  'tasks_planned',
  'task_completed',
  'task_escalating',
  'task_scope_widened',
  'task_settled',
  'task_review_needed',
  'review_started',
  'review_step',
  'review_fix_started',
  'hint_failed',
  'task_replaced',
  'tasks_inserted',
  'task_validating',
  'checks_run',
  'seat_retry',
  'seat_wait_started',
  'seat_wait_ended',
  'no_progress_cut',
  'seat_answer_refused',
  'consult_bound_spent',
  'workspace_closed',
  'run_failed',
  'apply_started',
  'apply_finished',
  'approval_prompted',
  'approval_granted',
  'approval_rejected',
  'approval_sticky_recorded',
  'replay_started',
  'replay_complete',
  'clarifications_collected',
  'clarification_answered',
  'runner_call_stalled',
  'runner_call_started',
  'runner_call_session_id',
  'runner_call_stall_cleared',
  'runner_call_runtime_status',
  'runner_call_heartbeat',
  'runner_call_completed',
  'debug',
] as const satisfies readonly EngineEvent['type'][];

type TranscriptRowlessEvent =
  | Extract<EngineEvent, { type: (typeof TRANSCRIPT_ROWLESS_EVENT_TYPES)[number] }>
  | (Extract<EngineEvent, { type: 'runner_call_activity' }> & { kind: 'session' | 'unknown' })
  | (Extract<EngineEvent, { type: 'review_completed' }> & {
      blockingFindings?: undefined;
      setAside?: undefined;
    })
  | (Extract<EngineEvent, { type: 'workflow_complete' }> & { review?: 'passed' | 'failed' });

const transcriptRowlessEventTypes: ReadonlySet<string> = new Set(TRANSCRIPT_ROWLESS_EVENT_TYPES);

export function isProtocolActivity(
  event: Pick<EngineEventOf<'runner_call_activity'>, 'kind' | 'label'>,
): boolean {
  return event.kind === 'unknown' && /^tool StructuredOutput$/i.test(event.label.trim());
}

export function isTranscriptRowlessEvent(event: EngineEvent): event is TranscriptRowlessEvent {
  return (
    transcriptRowlessEventTypes.has(event.type) ||
    (event.type === 'runner_call_activity' &&
      (event.kind === 'session' || isProtocolActivity(event))) ||
    // A review shows a row only for what failed it or what its reviewer set aside; its outcome is
    // the stage's own summary row.
    (event.type === 'review_completed' &&
      (event.blockingFindings ?? []).length === 0 &&
      (event.setAside ?? []).length === 0) ||
    // A run ends with no row of its own, unless no seat reviewed it: that is said once.
    (event.type === 'workflow_complete' && event.review !== 'none')
  );
}
