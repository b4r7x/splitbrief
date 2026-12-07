import { readFileSync } from 'node:fs';
import { haltDiagnostics } from '../../../fixtures/seat-failure/halt-diagnostics.js';
import { join, relative, resolve } from 'node:path';
import { replacedFilesSavedIn } from '../../../../src/core/runtime/commands/messages.js';
import { redactSecrets } from '../../../../src/utils/redact/secrets.js';
import { projectRunnerCallActivity } from '../../../../src/engine/calls/activity/project.js';
import { reviewResumeProjection, reviewCheckCrashProjection } from './review-resume-projection.js';
import {
  buildPromptTooLargeProjection,
  buildPromptTooLargeRecoveryIssue,
  LEFT_ISOLATION_WRITE,
  reviewContractErrorMessage,
  reviewContractProjection,
  reviewContractRecoveryIssue,
  reviewPromptTooLargeProjection,
  reviewPromptTooLargeRecoveryIssue,
} from './halt-text-projections.js';
import { checkFailureText } from '../../../../src/engine/orchestrator/validation/failure-text.js';
import type { RecoveryIssue } from '../../../../src/core/schemas/recovery/schemas.js';
import type { StepRef } from '../../../../src/core/schemas/run-step.js';
import type { RunRecord } from '../../../../src/core/sessions/run/record.js';
import type { Summary } from '../../../../src/core/schemas/summary.js';
import { redCheckLine, redChecksOf } from '../../../../src/core/review/accepted.js';
import { RED_CHECK_INPUT } from './at-rest-projections.js';
import { retainedWorkspaceNotices, retainedWorkspaceProjection } from './retained-workspace.js';
import { closedQueueProjection } from './closed-queue-projection.js';
import {
  checksBaseProjection,
  checksFailedProjection,
  checksFoldProjection,
  checksRunningProjection,
} from './check-fold-projections.js';
import {
  cliBuildDiffExpandedProjection,
  cliStopContinuedProjection,
} from './cli-stop-continued.js';
import { approvalDraftDeletedProjection } from './approval-draft-deleted-projection.js';
import {
  approvalWordNudgeProjection,
  approvalWordsStayProjection,
} from './approval-words-stay-projection.js';
import { taskId, type Check, type Task, type TaskId } from '../../../../src/core/schemas/task.js';
import { buildRepoChecks } from '../../../../src/core/readiness/checks/repo.js';
import { retiredValueNotices } from '../../../../src/core/config/load/validation/config.js';
import { variantWithoutModelChecks } from '../../../../src/core/readiness/checks/runner/fields.js';
import {
  createStartReadinessRecord,
  startReadinessWarnings,
} from '../../../../src/core/readiness/format.js';
import type { WorkflowState } from '../../../../src/core/schemas/workflow/state.js';
import type { SeatSwitchRecord } from '../../../../src/core/schemas/workflow/seat.js';
import { makeTask } from '../../../helpers/factories/task.js';
import { resolveReviewCadence } from '../../../../src/core/config/runtime/resolve.js';
import {
  messageReader,
  messageReaderFields,
  sameMessageReader,
} from '../../../../src/core/queue/state.js';
import { EMPTY_RUN_VIEW, reduceRunView } from '../../../../src/core/run-view/reduce.js';
import { createInitialState } from '../../../../src/core/state/machine.js';
import { makeRunRecord } from '../../../helpers/factories/run-record.js';
import { makeSummary } from '../../../helpers/factories/summary.js';
import { cliDetectionFor } from '../../../helpers/factories/detection.js';
import { CURSOR_MODEL_REFUSAL } from '../../../helpers/cursor-refusal.js';
import { SessionLogEventEntrySchema } from '../../../../src/core/schemas/session-log.js';
import { engineEventFromLogEntry } from '../../../../src/engine/events/replay.js';
import { makeImplementerGenerate } from '../../../helpers/events/implementer.js';
import { makeRunnerActivity } from '../../../helpers/events/workflow-activity.js';
import { MAX_EVENTS } from '../../../../src/stores/workflow/events/merge.js';
import {
  makeReviewFixInsertedEvents,
  publishHaltedBriefStart,
} from '../../../helpers/events/task.js';
import {
  AGY_QUOTA_FILE,
  AGY_QUOTA_MODEL,
  AGY_QUOTA_TASK_ID,
  AGY_QUOTA_WORDS,
  haltAndSwitch,
} from '../../../helpers/events/agy-quota.js';
import { makePlanProposal, makeTaskSpec } from '../../../helpers/factories/plan.js';
import { formatPlanMarkdown } from '../../../../src/engine/spec/plan/markdown.js';
import {
  renderCheckNotes,
  reviewSeatRunNote,
} from '../../../../src/engine/spec/plan/render-checks.js';
import { NULL_CACHE } from '../../../../src/engine/providers/model/runtime-snapshot.js';
import { MAX_QUESTION_ROUNDS } from '../../../../src/engine/spec/prompts/plan-session.js';
import {
  buildRequiredChecksUnrunnableRecoveryIssue,
  type UnrunnableCheck,
} from '../../../../src/engine/orchestrator/recovery/builders/checks.js';
import {
  buildApplyConflictRecoveryIssue,
  buildApplyPartialRecoveryIssue,
} from '../../../../src/engine/orchestrator/recovery/builders/apply.js';
import { taskFromSpec } from '../../../../src/engine/spec/plan/tasks.js';
import { planConfirmations } from '../../../../src/engine/orchestrator/approval/confirm.js';
import {
  makeHaltedState,
  makeImplState,
  makeWorkflowState,
} from '../../../helpers/factories/workflow-state.js';
import { transition } from '../../../../src/core/state/machine.js';
import { isStopped } from '../../../../src/core/state/selectors.js';
import { deriveRunStatus } from '../../../../src/core/sessions/run/status.js';
import type { EngineEvent, EngineEventOf, EventBus } from '../../../../src/engine/events/types.js';
import type { ClarificationQuestion } from '../../../../src/core/schemas/question.js';
import type { ReviewArtifact } from '../../../../src/features/workflow/prompt-rows/review-document.js';
import { getWorkflowPromptRows } from '../../../../src/features/workflow/prompt-rows/workflow.js';
import { formatRecoveryPrompt } from '../../../../src/features/workflow/recovery/prompt-text.js';
import { projectRunnerCallEvents } from '../../../../src/engine/calls/event-projection.js';
import { formatUsageLimitWarning } from '../../../../src/core/recovery/usage-limit-step.js';
import { createRunnerCallRecorder } from '../../../../src/engine/calls/recorder/create.js';
import { createImplementerCallContext } from '../../../../src/engine/implementers/pipeline/call-result.js';
import type { RunnerCallContext, RunnerCallEvent } from '../../../../src/engine/calls/types.js';
import { claudeCodePlannerAdapter } from '../../../../src/engine/runners/cli-tools/claude-code/adapter.js';
import { commandCodeProtocolEvents } from '../../../../src/engine/runners/cli-tools/command-code/protocol.js';
import { recordCliProtocolEvent } from '../../../../src/engine/runners/cli-tools/process-invoke/protocol-event.js';
import { createCliTextForwarder } from '../../../../src/engine/runners/invoke-cli-adapter.js';
import type { ApprovalPromptState } from '../../../../src/stores/prompts/approval.js';
import type { TieredApprovalRequest } from '../../../../src/core/approval/types.js';
import type { StopIntent, StopParkKind, StopPhase } from '../../../../src/stores/workflow/stop.js';
import { type ScenarioId, scenarioId } from '../../contracts/identifiers.js';
import { outputLimitWarningProjection } from './output-limit-projection.js';
import { buildReviewFailedRecoveryIssue } from '../../../../src/engine/orchestrator/recovery/builders/review-failed.js';
import {
  buildLeftIsolationRecoveryIssue,
  buildCheckoutChangedRecoveryIssue,
} from '../../../../src/engine/orchestrator/recovery/builders/isolation.js';
import { buildDependencyBlockedRecoveryIssue } from '../../../../src/engine/orchestrator/recovery/builders/brief-blocked.js';
import { buildRetryExhaustedRecoveryIssue } from '../../../../src/engine/orchestrator/recovery/builders/retry.js';
import {
  buildRepeatedTimeoutRecoveryIssue,
  buildRunnerCheckFailedRecoveryIssue,
  buildMissingModelRecoveryIssue,
} from '../../../../src/engine/orchestrator/recovery/builders/runner-defect.js';
import {
  runnerDefectRow,
  runnerHaltRow,
} from '../../../../src/engine/orchestrator/recovery/builders/runner-defect.js';
import {
  buildSeatDownIssue,
  type SeatDownRecoveryOptions,
} from '../../../../src/engine/orchestrator/recovery/builders/seat-down.js';
import type { SeatSwapContext } from '../../../../src/engine/orchestrator/recovery/seat/swap-context.js';
import { parseUsageLimitReset } from '../../../../src/engine/runners/seat-failure/reset-time.js';
import {
  getRunnerCatalogDisplayName,
  getRunnerDisplayName,
  type RunnerConfig,
} from '../../../../src/core/config/accessors/runner-config.js';
import { timedOutMessage } from '../../../../src/lib/process/errors.js';
import { executableChangedMessage } from '../../../../src/engine/runners/cli-executable/identity.js';
import { cliToolCheckError } from '../../../../src/engine/runners/seat-gates.js';
import { CLI_TOOL_CATALOG } from '../../../../src/core/runners/cli-tool/catalog.js';
import type { SeatFailureClassification } from '../../../../src/engine/runners/seat-failure/classify.js';
import {
  consultHaltDetails,
  reviewSeatDetails,
} from '../../../../src/engine/orchestrator/recovery/builders/details.js';
import {
  buildPlanSessionHaltRecoveryIssue,
  buildPlannerCallFailedRecoveryIssue,
} from '../../../../src/engine/orchestrator/recovery/builders/planner.js';
import {
  diagnosePlannerCallFailure,
  plannerHaltRow,
} from '../../../../src/engine/orchestrator/recovery/planner-call-failure.js';
import { planningMutationError } from '../../../../src/engine/planners/mutation-error.js';
import { consultFailureLabel } from '../../../../src/engine/orchestrator/task/retry.js';
import { buildApprovalDeniedRecoveryIssue } from '../../../../src/engine/orchestrator/recovery/builders/approval.js';
import { publishWarning } from '../../../../src/engine/orchestrator/publish/notice.js';
import { keptCheckoutPathsMessage } from '../../../../src/engine/orchestrator/isolation/checkout-entries.js';
import {
  publishSeatAnswerRefused,
  publishSeatSwitched,
} from '../../../../src/engine/orchestrator/publish/seat.js';
import {
  publishRecoveryActionSelected,
  publishRecoveryPrompted,
  publishRecoveryResolved,
} from '../../../../src/engine/orchestrator/publish/recovery.js';
import { publishConsultAnswered } from '../../../../src/engine/orchestrator/publish/recovery.js';
import { publishTaskStart } from '../../../../src/engine/orchestrator/publish/task.js';
import {
  planCheckRow,
  publishReviewCheck,
  publishReviewChecks,
} from '../../../../src/engine/orchestrator/publish/review.js';
import { publishInfo } from '../../../../src/engine/orchestrator/publish/notice.js';
import { ALL_BRIEFS_SKIPPED_NOTICE } from '../../../../src/core/recovery/causes.js';
import { publishDebug } from '../../../../src/engine/orchestrator/publish/notice.js';
import { publishError } from '../../../../src/engine/orchestrator/publish/notice.js';
import { revertedDir } from '../../../../src/core/paths.js';
import type { Config } from '../../../../src/core/schemas/config.js';
import { error } from '../../../../src/utils/error.js';
import { createEventBus } from '../../../../src/engine/events/bus.js';
import { sanitizeDiscoveredValidation } from '../../../../src/engine/orchestrator/validation/plan-policy/sanitize.js';
import { commandTextRefusal } from '../../../../src/engine/orchestrator/validation/plan-policy/command.js';
import {
  BASE_IMPLEMENTER,
  BASE_PLANNER,
  LONG_SESSION_ID,
  VISUAL_FIXTURE_PROJECT_DIR,
  visualConfig,
  VISUAL_WORKFLOW_SESSION_ID,
  VISUAL_WIDE_CREW,
} from '../screen-fixtures.js';
import { VISUAL_FIXTURE_EPOCH } from '../common.js';
import { RUNNER_IDLE_WARN_MS } from '../../../../src/core/schemas/runner/fields.js';
import { seatAxisWords } from '../../../../src/core/runners/effort-channel.js';
import { formatSeatChangeIdentities } from '../../../../src/core/crew/identity.js';
import { formatRecoveryHeadline } from '../../../../src/core/recovery/headline.js';
import { fallbackBlockedReason } from '../../../../src/core/crew/fallback.js';
import { configWithSwitchedSeat } from '../../../../src/engine/orchestrator/recovery/seat/switch/config.js';
import type { ScopedCliCatalogAttempt } from '../../../../src/engine/detection/cli-catalog-outcomes.js';
import {
  MOVED_PROJECT_STARTED_IN,
  atRestProjections,
  reviewTaskCadenceProjection,
  reviewTaskOutOfScopeProjection,
} from './at-rest-projections.js';

type VisualConfigOverrides = Parameters<typeof visualConfig>[0];

export const WORKFLOW_FIXTURE_VERSION = 1;

export const WORKFLOW_FIXTURE_BOUNDS = Object.freeze({
  version: WORKFLOW_FIXTURE_VERSION,
  maxEventsPerFixture: 32,
  maxStringLength: 160,
  maxQuestionOptionLength: 640,
});

const FIXED_TS = VISUAL_FIXTURE_EPOCH;
export const WORKFLOW_FIXTURE_TASK_ID = taskId('T901');
const FIXED_CALL_ID = 'visual-call-001';
// The gallery's BUILD seat, as its API runner names its calls, so every surface names one seat.
const FIXED_RUNNER_NAME = 'ollama';
const FIXED_RUNNER_MODEL = 'qwen2.5-coder:7b';
const WORKFLOW_FEATURE = 'Visual fixture workflow';
export const WORKFLOW_FIXTURE_REVIEW_FILE = 'testing/visual/fixtures/workflow/projections.ts';
export const WORKFLOW_FIXTURE_REVIEW_PANEL_FILE =
  'testing/visual/fixtures/workflow/review-fixture.md';

export const WORKFLOW_FIXTURE_SECOND_FILE = 'testing/visual/fixtures/workflow/registry.ts';
export const WORKFLOW_FIXTURE_TASK_ID_2 = taskId('T902');
export const WORKFLOW_FIXTURE_TASK_ID_3 = taskId('T903');
export const WORKFLOW_FIXTURE_FIX_TASK_ID = taskId('T904');

export const WORKFLOW_FIXTURE_TEXT = Object.freeze({
  idle: WORKFLOW_FEATURE,
  planningNarration: 'Reading the parser before the fixture it pins.',
  planningRead: 'src/engine/streaming/parse-stream-json.ts',
  planningReply: 'The parser keeps the frames out of the reply.',
  implementation: 'Inspecting deterministic fixture contract',
  implementationTask: 'Project deterministic workflow activity',
  validationSkipReason: 'no affected test file found',
  review: 'package.json',
  reviewAnswer: 'Approve once',
  question: 'Which seat performs the per-slice review?',
  questionAnswer: 'Reviewer/planner seat',
  success: 'Visual fixture workflow complete',
  failure: 'Synthetic runner failure: bounded fixture',
  implementerFailure:
    'Edit bundle did not apply: testing/visual/fixtures/workflow/projections.ts hunk 2 no longer matches\nHint: the next attempt reads the current file',
  recovery: 'Change BUILD tool',
  recoveryPlan: 'Change PLAN tool',
  retryExhausted: 'failed',
  reviewFailed: 'Review again',
  reviewFixTask: 'Fix the finding the review raised',
  leftIsolation: 'Seat down · T901 left the isolation directory',
  checkoutChanged: 'Needs you · Repository changed under T901',
  apiContext: 'Nothing was sent to PLAN',
});

interface FixtureQuestion {
  readonly prompt: string;
  readonly answer: string;
  readonly questions?: readonly ClarificationQuestion[];
}

interface FixtureApproval {
  readonly actionDescription: string;
  readonly answer: string;
  readonly actionClass?: TieredApprovalRequest['actionClass'];
}

interface FixtureReview {
  readonly filePath: string;
  readonly source: string;
  /** The plan.json beside a plan card's plan.md, the file its Edit row opens. */
  readonly planJson?: string;
  /** What approving the plan card confirms, as the engine hands it to the card. */
  readonly confirms?: readonly string[];
}

interface FixtureStreaming {
  readonly lines: readonly string[];
}

/** What the user asked of the stop ladder; the registry stamps it after the events land. */
export interface FixtureStopState {
  readonly intent: StopIntent;
  readonly phase: StopPhase;
  readonly seatChange?: boolean;
  readonly parked?: {
    readonly kind: StopParkKind;
    readonly taskId: string;
    readonly kept?: readonly string[];
  };
}

/**
 * A run the screen opens at rest: its record, and the session log its transcript replays when the
 * scenario is about the replay itself rather than about the block at the tail.
 */
export interface FixtureAtRestRoute {
  readonly record: RunRecord;
  readonly log?: string | readonly EngineEvent[];
}

export interface WorkflowFixtureProjection {
  readonly scenarioId: ScenarioId;
  readonly feature: string;
  readonly events: readonly EngineEvent[];
  /** The events are the log of the pass before this one: the fixture run does not publish them. */
  readonly eventsAreLastPass?: boolean;
  /** What the continued pass publishes once it starts, on top of a last-pass log. */
  readonly nextPassEvents?: readonly EngineEvent[];
  readonly inputMode: 'normal' | 'review' | 'question';
  readonly sidebarVisible: boolean;
  readonly question?: FixtureQuestion;
  readonly questionPreview?: 'overflow-back' | 'write' | 'closed';
  readonly approval?: FixtureApproval;
  /**
   * A gate the fixture opens after its first frame, once the draft is typed: the crop still measures
   * the panel from these facts, while setup leaves the composer the keys until the gate opens.
   */
  readonly approvalAfterMount?: Pick<FixtureApproval, 'actionClass' | 'actionDescription'>;
  readonly review?: FixtureReview;
  /** The artifact the document review panel names, when the projection opens that gate. */
  readonly reviewArtifact?: ReviewArtifact;
  readonly streaming?: FixtureStreaming;
  /** The crew and workflow settings the saved run ran under, when they are not the gallery default. */
  readonly config?: VisualConfigOverrides;
  readonly cliModels?: readonly ScopedCliCatalogAttempt[];
  /**
   * The saved run the screen resumes; the production resume path hydrates it from disk, so a halt it
   * carries is prompted by the real recovery driver instead of staged by the fixture.
   */
  readonly resumeState?: WorkflowState;
  /**
   * What the resumed run does before it halts: the events it publishes, then the halt it saves as
   * the engine saves it, so the screen's own loop reads the halt back and opens the panel.
   */
  readonly resumedRun?: { readonly events: readonly EngineEvent[]; readonly halt: RecoveryIssue };
  readonly summary?: Readonly<Summary>;
  /** The record of the run this live screen continues, as the run screen carries it from rest. */
  readonly continuedFrom?: RunRecord;
  readonly stop?: FixtureStopState;
  /** Set when the scenario shows a run that is not moving; the screen mounts no runner. */
  readonly atRest?: FixtureAtRestRoute;
}

const WORKFLOW_IDLE_ID = scenarioId('workflow-idle');
const WORKFLOW_PLANNING_ID = scenarioId('workflow-planning');
const WORKFLOW_PLANNING_PATH_NOTICE_ID = scenarioId('workflow-planning-path-notice');
const WORKFLOW_IMPLEMENTATION_ID = scenarioId('workflow-implementation');
const WORKFLOW_IMPLEMENTATION_RETRY_ID = scenarioId('workflow-implementation-retry');
const WORKFLOW_VALIDATION_ID = scenarioId('workflow-validation');
const WORKFLOW_IMPLEMENTATION_ESCALATED_ID = scenarioId('workflow-implementation-escalated');
const WORKFLOW_IMPLEMENTATION_NARRATION_ID = scenarioId('workflow-implementation-narration');
const WORKFLOW_IMPLEMENTATION_SUBAGENT_TEXT_ID = scenarioId(
  'workflow-implementation-subagent-text',
);
const WORKFLOW_IMPLEMENTATION_PARALLEL_SUBAGENTS_ID = scenarioId(
  'workflow-implementation-parallel-subagents',
);
const WORKFLOW_IMPLEMENTATION_COMMAND_CODE_ID = scenarioId('workflow-implementation-command-code');
const WORKFLOW_IMPLEMENTATION_ADJACENT_NARRATION_ID = scenarioId(
  'workflow-implementation-adjacent-narration',
);
const WORKFLOW_IMPLEMENTATION_FENCED_HANDBACK_ID = scenarioId(
  'workflow-implementation-fenced-handback',
);
const WORKFLOW_IMPLEMENTATION_HANDBACK_UNCLOSED_QUOTE_ID = scenarioId(
  'workflow-implementation-handback-unclosed-quote',
);
const WORKFLOW_REVIEW_ID = scenarioId('workflow-review');
const WORKFLOW_REVIEW_FIX_ID = scenarioId('workflow-review-fix');
const WORKFLOW_REVIEW_FIX_NO_CHANGE_ID = scenarioId('workflow-review-fix-no-change');
const WORKFLOW_FINAL_REVIEW_ID = scenarioId('workflow-final-review');
const WORKFLOW_FINAL_REVIEW_FINDINGS_ID = scenarioId('workflow-final-review-findings');
const WORKFLOW_APPROVAL_CONFIRM_ID = scenarioId('workflow-approval-confirm');
const WORKFLOW_QUESTION_ID = scenarioId('workflow-question');
const WORKFLOW_PAUSED_MID_BRIEF_ID = scenarioId('workflow-paused-mid-brief');
const WORKFLOW_PAUSED_CUT_SEAT_ID = scenarioId('workflow-paused-cut-seat');
const WORKFLOW_RESUMED_KEPT_WORK_ID = scenarioId('workflow-resumed-kept-work');
const WORKFLOW_PAUSED_BOUNDARY_ID = scenarioId('workflow-paused-boundary');
const WORKFLOW_STOPPING_ID = scenarioId('workflow-stopping');
const WORKFLOW_FAILURE_ID = scenarioId('workflow-failure');
const WORKFLOW_RECOVERY_USAGE_LIMIT_ID = scenarioId('workflow-recovery-usage-limit');
const WORKFLOW_RECOVERY_RETRY_EXHAUSTED_ID = scenarioId('workflow-recovery-retry-exhausted');
const WORKFLOW_RECOVERY_REVIEW_FAILED_ID = scenarioId('workflow-recovery-review-failed');
const WORKFLOW_RECOVERY_LEFT_ISOLATION_ID = scenarioId('workflow-recovery-left-isolation');
const WORKFLOW_RECOVERY_CHECKOUT_CHANGED_ID = scenarioId('workflow-recovery-checkout-changed');
const WORKFLOW_API_CONTEXT_ID = scenarioId('workflow-api-context-insufficient');
const WORKFLOW_RECOVERY_PLAN_SEAT_ID = scenarioId('workflow-recovery-plan-seat');
const WORKFLOW_RECOVERY_PLAN_CHECKS_ID = scenarioId('workflow-recovery-plan-checks');
const WORKFLOW_RECOVERY_PLAN_QUESTIONS_ID = scenarioId('workflow-recovery-plan-questions');
const WORKFLOW_RECOVERY_PLAN_SWAPPED_ID = scenarioId('workflow-recovery-plan-swapped');
const WORKFLOW_RECOVERY_REVIEW_SEAT_ID = scenarioId('workflow-recovery-review-seat');
const WORKFLOW_RECOVERY_HINT_SEAT_ID = scenarioId('workflow-recovery-hint-seat');
const WORKFLOW_PLAN_ACTIVITY_ID = scenarioId('workflow-plan-activity');
const WORKFLOW_PLANNING_CLAUDE_FRAMES_ID = scenarioId('workflow-planning-claude-frames');
const WORKFLOW_PLANNER_SESSION_EXPIRED_ID = scenarioId('workflow-planner-session-expired');
const WORKFLOW_PLAN_USAGE_LIMIT_ID = scenarioId('workflow-plan-usage-limit');

function stoppedFixtureRoute(
  id: string,
  state: WorkflowState,
  log: readonly EngineEvent[],
  summary?: Summary,
): FixtureAtRestRoute {
  return {
    record: makeRunRecord({
      ref: { projectDir: VISUAL_FIXTURE_PROJECT_DIR, sessionId: `visual-${id}` },
      feature: state.feature,
      summary: summary ?? null,
      startedAt: new Date(FIXED_TS).toISOString(),
      hydration: {
        kind: 'loaded',
        state: { ...state, startedAt: new Date(FIXED_TS).toISOString() },
      },
      status: deriveRunStatus({
        state,
        liveness: 'not-alive',
        reviewNone: state.reviewerSeat === 'none',
      }),
    }),
    log,
  };
}

const longCallFoldProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-long-call-fold-expanded'),
  feature: 'Keep the build result in view',
  events: [],
  inputMode: 'normal',
  sidebarVisible: false,
  get atRest() {
    const feature = this.feature;
    const baseline: EngineEvent = {
      type: 'debug',
      ts: FIXED_TS,
      phase: 'implementing',
      message: 'Build is running',
    };
    const state = makeWorkflowState({
      feature,
      phase: 'complete',
      closed: { as: 'ended', at: new Date(FIXED_TS).toISOString() },
    });
    const recordedUpdate = (tool: number, sequence: number, target: string) =>
      makeRunnerActivity({
        ts: FIXED_TS + sequence,
        sequence,
        activityId: `call-1:tool:${tool}`,
        stage: 'updated',
        kind: 'read',
        label: `reading ${target}`,
        target,
      });
    return stoppedFixtureRoute(
      this.scenarioId,
      state,
      [
        // Replay adds two markers. Leave enough evictable entries before the diff.
        baseline,
        baseline,
        baseline,
        baseline,
        { type: 'user_message', ts: FIXED_TS, phase: 'implementing', text: feature },
        makeImplementerGenerate({
          ts: FIXED_TS,
          file: 'src/build.ts',
          diff: '+ Keep this line visible',
        }),
        ...Array.from({ length: MAX_EVENTS - 9 }, () => baseline),
        recordedUpdate(1, 1, 'src/build.ts'),
        {
          type: 'warning',
          ts: FIXED_TS + 1,
          phase: 'implementing',
          message: 'The checkout has local changes',
        },
        recordedUpdate(2, 2, 'src/config.ts'),
        recordedUpdate(3, 3, 'src/format.ts'),
        recordedUpdate(4, 4, 'src/report.ts'),
        recordedUpdate(1, 5, 'src/build-result.ts'),
      ],
      makeSummary({ feature, totalTasks: 0, completedByLocal: 0 }),
    );
  },
};

const idleProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_IDLE_ID,
  feature: WORKFLOW_FEATURE,
  events: [{ type: 'user_message', ts: FIXED_TS, phase: 'planning', text: WORKFLOW_FEATURE }],
  get atRest() {
    return stoppedFixtureRoute(
      'idle',
      makeWorkflowState({ phase: 'planning', feature: WORKFLOW_FEATURE }),
      this.events,
    );
  },
  inputMode: 'normal',
  sidebarVisible: false,
};

// One planning session: it asked a round of questions, took the answers and plans on. Nothing
// streams while the planner works; the byline carries the session.
const planningProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_PLANNING_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  events: [
    {
      type: 'workflow_started',
      ts: FIXED_TS,
      phase: 'planning',
      feature: WORKFLOW_FEATURE,
    },
    {
      type: 'planner_status',
      ts: FIXED_TS + 10,
      phase: 'planning',
      status: 'running',
      tool: 'claude-code',
      model: BASE_PLANNER.model,
      call: 'plan',
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 60,
      phase: 'planning',
      role: 'planner',
      content: 'plain',
      messageStart: true,
      text: 'Questions before the plan · round 1 of 2',
    },
    {
      type: 'user_message',
      ts: FIXED_TS + 70,
      phase: 'planning',
      text: '1. Which module should the plan cover?\nsrc/auth.ts\n\n2. Keep the public API?\nYes',
      qa: [
        { question: 'Which module should the plan cover?', answer: 'src/auth.ts' },
        { question: 'Keep the public API?', answer: 'Yes' },
      ],
    },
  ],
};

const OUTSIDE_COMPOSER_FILE =
  '/Users/me/notes/product-planning/archive/receiving-workflow/brief.md';

const planningQueuedProjection: WorkflowFixtureProjection = {
  ...planningProjection,
  scenarioId: scenarioId('workflow-planning-queued-before-steering'),
  events: [
    ...planningProjection.events,
    {
      type: 'user_message',
      ts: FIXED_TS + 80,
      phase: 'planning',
      text: 'Keep the public API and add the retry check.',
    },
    {
      type: 'message_queued',
      ts: FIXED_TS + 81,
      phase: 'planning',
      id: 'visual-plan-message',
      preview: 'Keep the public API and add the retry check.',
    },
  ],
};

const startAttachedFilesProjection: WorkflowFixtureProjection = {
  ...planningProjection,
  scenarioId: scenarioId('workflow-start-attached-files'),
  events: [
    ...planningProjection.events.filter(
      (event) => event.type === 'workflow_started' || event.type === 'planner_status',
    ),
    {
      type: 'user_message',
      ts: FIXED_TS + 20,
      phase: 'planning',
      text: WORKFLOW_FEATURE,
      attachedInputs: [
        {
          path: OUTSIDE_COMPOSER_FILE,
          kind: 'text',
        },
        { path: '/Volumes/design/receiving-flow.png', kind: 'image' },
      ],
    },
  ],
};

const composerOutsideFileProjection: WorkflowFixtureProjection = {
  ...planningProjection,
  scenarioId: scenarioId('workflow-composer-outside-file'),
  events: [
    ...planningProjection.events,
    {
      type: 'user_message',
      ts: FIXED_TS + 80,
      phase: 'planning',
      text: `Use @${OUTSIDE_COMPOSER_FILE} for the receiving flow.`,
      attachedInputs: [{ path: OUTSIDE_COMPOSER_FILE, kind: 'text' }],
    },
  ],
};

const questionOutsideFileProjection: WorkflowFixtureProjection = {
  ...planningProjection,
  scenarioId: scenarioId('workflow-question-outside-file'),
  events: [
    ...planningProjection.events.filter((event) => event.type !== 'user_message'),
    {
      type: 'user_message',
      ts: FIXED_TS + 70,
      phase: 'planning',
      text: `1. Which brief describes the receiving flow?\nPlease use @${OUTSIDE_COMPOSER_FILE}`,
      qa: [
        {
          question: 'Which brief describes the receiving flow?',
          answer: `Please use @${OUTSIDE_COMPOSER_FILE}`,
        },
      ],
      attachedInputs: [{ path: OUTSIDE_COMPOSER_FILE, kind: 'text' }],
    },
  ],
};

const planningPathNoticeProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_PLANNING_PATH_NOTICE_ID,
  feature: '/Users/dev/notes/brief.md plan from this brief',
  inputMode: 'normal',
  sidebarVisible: false,
  config: { planner: BASE_IMPLEMENTER },
  events: [
    {
      type: 'workflow_started',
      ts: FIXED_TS,
      phase: 'planning',
      feature: '/Users/dev/notes/brief.md plan from this brief',
    },
    {
      type: 'warning',
      ts: FIXED_TS + 10,
      phase: 'planning',
      message:
        'The plan seat reads no files, so it cannot open /Users/dev/notes/brief.md. Put @ before a file path to attach its text.',
    },
    {
      type: 'planner_status',
      ts: FIXED_TS + 20,
      phase: 'planning',
      status: 'running',
      tool: BASE_IMPLEMENTER.provider,
      model: BASE_IMPLEMENTER.model,
      call: 'plan',
    },
  ],
};

const START_READINESS_FEATURE = 'Fix the typo in the README';

/** The warnings a checkout-mode start states, worded by readiness itself. */
const checkoutRun = { projectDir: '/Users/dev/app', sessionId: VISUAL_WORKFLOW_SESSION_ID };
const startReadinessWarningsForFixture = startReadinessWarnings(
  createStartReadinessRecord(
    {
      generatedAt: new Date(FIXED_TS).toISOString(),
      projectDir: '/Users/dev/app',
      status: 'ready-with-warnings',
      counts: { ok: 0, info: 0, warning: 1, blocker: 0 },
      nextAction: { kind: 'continue', label: 'Continue', reason: 'warnings' },
      sections: [
        {
          id: 'repo',
          title: 'Repository',
          checks: buildRepoChecks(
            {
              isGitRepo: true,
              hasCommits: true,
              dirtyFiles: ['README.md'],
              untrackedFiles: ['my-notes.txt'],
            },
            'none',
          ),
        },
      ],
      metadata: {},
    },
    checkoutRun,
  ),
  checkoutRun,
);

const startReadinessWarningProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-start-readiness-warning'),
  feature: START_READINESS_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  config: { workflow: { isolation: 'none' } },
  events: [
    ...planningProjection.events
      .filter((event) => event.type === 'workflow_started' || event.type === 'planner_status')
      .map((event) =>
        event.type === 'workflow_started' ? { ...event, feature: START_READINESS_FEATURE } : event,
      ),
    { type: 'user_message', ts: FIXED_TS + 20, phase: 'planning', text: START_READINESS_FEATURE },
    ...startReadinessWarningsForFixture.map(
      (warning): EngineEvent => ({
        type: 'warning',
        ts: FIXED_TS + 21,
        phase: 'planning',
        ...warning,
      }),
    ),
  ],
};

const retiredAllowedPathsProjection: WorkflowFixtureProjection = {
  ...startReadinessWarningProjection,
  scenarioId: scenarioId('workflow-retired-allowed-paths'),
  events: [
    ...startReadinessWarningProjection.events.filter((event) => event.type !== 'warning'),
    ...retiredValueNotices({ approval: { allowedPaths: ['src/**'] } }).map(
      (message): EngineEvent => ({
        type: 'warning',
        ts: FIXED_TS + 21,
        phase: 'planning',
        message,
      }),
    ),
  ],
};

const retiredAllowedPathsAtRestProjection: WorkflowFixtureProjection = {
  ...retiredAllowedPathsProjection,
  scenarioId: scenarioId('workflow-at-rest-retired-allowed-paths'),
  events: [],
  get atRest() {
    return stoppedFixtureRoute(
      this.scenarioId,
      makeWorkflowState({ phase: 'planning', feature: this.feature }),
      retiredAllowedPathsProjection.events,
    );
  },
};

const START_VARIANT_FEATURE = 'Add a greeting helper';
const VARIANT_BUILD_SEAT = { kind: 'cli', tool: 'opencode', variant: 'high' } as const;
const VARIANT_BUILD_PROFILES = {
  implementerProfiles: {
    default: 'daily',
    profiles: { daily: { kind: 'cli', tool: 'codex' }, small: VARIANT_BUILD_SEAT },
  },
} as const;
const startVariantWarningsForFixture = startReadinessWarnings(
  createStartReadinessRecord(
    {
      generatedAt: new Date(FIXED_TS).toISOString(),
      projectDir: '/Users/dev/app',
      status: 'ready-with-warnings',
      counts: { ok: 0, info: 0, warning: 1, blocker: 0 },
      nextAction: { kind: 'continue', label: 'Continue', reason: 'warnings' },
      sections: [
        {
          id: 'runners',
          title: 'Runners',
          checks: variantWithoutModelChecks(
            visualConfig(VARIANT_BUILD_PROFILES),
            { role: 'implementer', profile: 'small' },
            VARIANT_BUILD_SEAT,
            CLI_TOOL_CATALOG.opencode.compatibility.testedVersion,
          ),
        },
      ],
      metadata: {},
    },
    { projectDir: '/Users/dev/app', sessionId: VISUAL_WORKFLOW_SESSION_ID },
  ),
  undefined,
);

const startVariantWarningProjection: WorkflowFixtureProjection = {
  ...startReadinessWarningProjection,
  scenarioId: scenarioId('workflow-start-variant-not-applied'),
  feature: START_VARIANT_FEATURE,
  config: VARIANT_BUILD_PROFILES,
  events: [
    ...planningProjection.events
      .filter((event) => event.type === 'workflow_started' || event.type === 'planner_status')
      .map((event) =>
        event.type === 'workflow_started' ? { ...event, feature: START_VARIANT_FEATURE } : event,
      ),
    { type: 'user_message', ts: FIXED_TS + 20, phase: 'planning', text: START_VARIANT_FEATURE },
    ...startVariantWarningsForFixture.map(
      (warning): EngineEvent => ({
        type: 'warning',
        ts: FIXED_TS + 21,
        phase: 'planning',
        ...warning,
      }),
    ),
  ],
};

// One slice per brief, three briefs, so the build-progress block has a fraction to report and the
// task header has a second file to count.
type TasksPlannedEvent = Extract<EngineEvent, { type: 'tasks_planned' }>;
const FIXTURE_TASKS_PLANNED: TasksPlannedEvent = {
  type: 'tasks_planned',
  ts: FIXED_TS + 50,
  phase: 'implementing',
  total: 3,
  tasks: [
    {
      id: WORKFLOW_FIXTURE_TASK_ID,
      title: WORKFLOW_FIXTURE_TEXT.implementationTask,
      index: 0,
      file: WORKFLOW_FIXTURE_REVIEW_FILE,
      action: 'modify',
    },
    {
      id: WORKFLOW_FIXTURE_TASK_ID_2,
      title: 'Register the bounded fixture projection',
      index: 1,
      file: WORKFLOW_FIXTURE_SECOND_FILE,
      action: 'modify',
    },
    {
      id: WORKFLOW_FIXTURE_TASK_ID_3,
      title: 'Capture the bounded fixture frame',
      index: 2,
      file: WORKFLOW_FIXTURE_REVIEW_PANEL_FILE,
      action: 'create',
    },
  ],
};

const wideCommandActivity = projectRunnerCallActivity(
  {
    ts: FIXED_TS + 350,
    callId: FIXED_CALL_ID,
    role: 'implementer',
    backendKind: 'api',
    runnerName: FIXED_RUNNER_NAME,
    model: FIXED_RUNNER_MODEL,
    axes: seatAxisWords(BASE_IMPLEMENTER),
    attempt: 1,
    type: 'call_tool_use_delta',
    channel: 'tool',
    toolUseId: 'wide-command',
    name: 'Bash',
    inputDelta: JSON.stringify({
      command:
        'npm exec vitest run src/engine/calls/activity.test.ts src/features/workflow/display/activity-display-text.test.ts --reporter=verbose',
    }),
  },
  4,
  VISUAL_FIXTURE_PROJECT_DIR,
);
if (wideCommandActivity === null) throw new Error('Missing wide command fixture activity');

function compiledPlanEvent(
  ts: number,
  sessionId: string,
  facts: Pick<EngineEventOf<'plan_compiled'>, 'summary' | 'briefs' | 'criteria' | 'changed'>,
): EngineEventOf<'plan_compiled'> {
  const dir = `.splitbrief/sessions/${sessionId}`;
  return {
    type: 'plan_compiled',
    ts,
    phase: 'planning',
    ...facts,
    planPath: `${dir}/plan.md`,
    tasksPath: `${dir}/tasks.md`,
  };
}

const firstBriefAfterPlanProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-first-brief-after-plan'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  // A plan of real length, so the settled Plan row carries a duration past a minute.
  events: [
    {
      type: 'workflow_started',
      ts: FIXED_TS - 720_000,
      phase: 'planning',
      feature: WORKFLOW_FEATURE,
    },
    { type: 'user_message', ts: FIXED_TS - 719_990, phase: 'planning', text: WORKFLOW_FEATURE },
    compiledPlanEvent(FIXED_TS + 15_000, 'visual-first-brief-after-plan', {
      summary: 'Project the workflow events, register the projection, and capture the frame.',
      briefs: FIXTURE_TASKS_PLANNED.total,
      criteria: 2,
      changed: false,
    }),
    { type: 'plan_approved', ts: FIXED_TS + 30_000, phase: 'reviewing-plan' },
    {
      ...FIXTURE_TASKS_PLANNED,
      ts: FIXED_TS + 30_050,
      tasks: FIXTURE_TASKS_PLANNED.tasks.map((task, index) => ({
        ...task,
        id: taskId(`T00${index + 1}`),
      })),
    },
    {
      type: 'task_started',
      ts: FIXED_TS + 30_100,
      phase: 'implementing',
      taskId: taskId('T001'),
      title: WORKFLOW_FIXTURE_TEXT.implementationTask,
      index: 0,
      total: 3,
      file: WORKFLOW_FIXTURE_REVIEW_FILE,
      action: 'modify',
      tool: 'ollama',
      model: FIXED_RUNNER_MODEL,
    },
  ],
};

const implementationProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_IMPLEMENTATION_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  events: [
    {
      type: 'workflow_started',
      ts: FIXED_TS,
      phase: 'implementing',
      feature: WORKFLOW_FEATURE,
    },
    FIXTURE_TASKS_PLANNED,
    {
      type: 'task_started',
      ts: FIXED_TS + 100,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      title: WORKFLOW_FIXTURE_TEXT.implementationTask,
      index: 0,
      total: 3,
      file: WORKFLOW_FIXTURE_REVIEW_FILE,
      files: [WORKFLOW_FIXTURE_REVIEW_FILE, WORKFLOW_FIXTURE_SECOND_FILE],
      action: 'modify',
      tool: 'ollama',
      model: FIXED_RUNNER_MODEL,
    },
    {
      type: 'runner_call_started',
      ts: FIXED_TS + 200,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      callId: FIXED_CALL_ID,
      role: 'implementer',
      backendKind: 'api',
      runnerName: FIXED_RUNNER_NAME,
      model: FIXED_RUNNER_MODEL,
      axes: seatAxisWords(BASE_IMPLEMENTER),
      attempt: 1,
      sequence: 0,
    },
    {
      type: 'runner_call_activity',
      ts: FIXED_TS + 290,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      callId: FIXED_CALL_ID,
      role: 'implementer',
      backendKind: 'api',
      runnerName: FIXED_RUNNER_NAME,
      model: FIXED_RUNNER_MODEL,
      axes: seatAxisWords(BASE_IMPLEMENTER),
      attempt: 1,
      sequence: 1,
      activityId: 'visual-call-001:warn:1',
      stage: 'warning',
      kind: 'warning',
      label: 'warning fixture drift detected',
      redacted: false,
      rawAvailable: false,
    },
    {
      type: 'runner_call_activity',
      ts: FIXED_TS + 300,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      callId: FIXED_CALL_ID,
      role: 'implementer',
      backendKind: 'api',
      runnerName: FIXED_RUNNER_NAME,
      model: FIXED_RUNNER_MODEL,
      axes: seatAxisWords(BASE_IMPLEMENTER),
      attempt: 1,
      sequence: 2,
      activityId: 'visual-call-001:read:1',
      stage: 'completed',
      kind: 'read',
      label: WORKFLOW_FIXTURE_TEXT.implementation,
      target: WORKFLOW_FIXTURE_REVIEW_FILE,
      redacted: false,
      rawAvailable: false,
    },
    {
      type: 'runner_call_activity',
      ts: FIXED_TS + 320,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      callId: FIXED_CALL_ID,
      role: 'implementer',
      backendKind: 'api',
      runnerName: FIXED_RUNNER_NAME,
      model: FIXED_RUNNER_MODEL,
      axes: seatAxisWords(BASE_IMPLEMENTER),
      attempt: 1,
      sequence: 3,
      activityId: 'visual-call-001:read:2',
      stage: 'completed',
      kind: 'read',
      label: WORKFLOW_FIXTURE_TEXT.implementation,
      redacted: false,
      rawAvailable: false,
    },
    {
      type: 'runner_call_activity',
      ts: FIXED_TS + 350,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      callId: FIXED_CALL_ID,
      role: 'implementer',
      backendKind: 'api',
      runnerName: FIXED_RUNNER_NAME,
      model: FIXED_RUNNER_MODEL,
      axes: seatAxisWords(BASE_IMPLEMENTER),
      attempt: 1,
      sequence: 4,
      ...wideCommandActivity,
    },
  ],
  streaming: {
    lines: ['Reading fixture contract', 'Projecting bounded activity'],
  },
};

const implementationQueuedProjection: WorkflowFixtureProjection = {
  ...implementationProjection,
  scenarioId: scenarioId('workflow-implementation-queued'),
  config: { implementer: BASE_PLANNER },
  events: [
    ...implementationProjection.events.map((event): EngineEvent => {
      if (event.type === 'task_started') {
        return { ...event, taskId: taskId('T003'), tool: 'claude-code', model: BASE_PLANNER.model };
      }
      if (event.type === 'runner_call_started' || event.type === 'runner_call_activity') {
        return {
          ...event,
          taskId: taskId('T003'),
          backendKind: 'cli',
          runnerName: 'claude',
          model: BASE_PLANNER.model,
          axes: seatAxisWords(BASE_PLANNER),
        };
      }
      if (event.type === 'tasks_planned') {
        return {
          ...event,
          tasks: event.tasks.map((task) => ({
            ...task,
            id: task.id === WORKFLOW_FIXTURE_TASK_ID ? taskId('T003') : task.id,
          })),
        };
      }
      if ('taskId' in event && event.taskId === WORKFLOW_FIXTURE_TASK_ID) {
        return { ...event, taskId: taskId('T003') };
      }
      return event;
    }),
    {
      type: 'message_queued',
      ts: FIXED_TS + 400,
      phase: 'implementing',
      id: 'visual-build-message',
      preview: 'Keep the parser changes small.',
    },
  ],
};

const implementationDeliveredProjection: WorkflowFixtureProjection = {
  ...implementationQueuedProjection,
  scenarioId: scenarioId('workflow-implementation-delivered'),
  events: [
    ...implementationQueuedProjection.events,
    {
      type: 'queue_drained',
      ts: FIXED_TS + 500,
      phase: 'implementing',
      count: 1,
      ids: ['visual-build-message'],
      seat: 'build',
      taskId: 'T003',
    },
  ],
};

const implementationSteerableProjection: WorkflowFixtureProjection = {
  ...implementationDeliveredProjection,
  scenarioId: scenarioId('workflow-implementation-steerable'),
  events: implementationDeliveredProjection.events.flatMap((event): EngineEvent[] => {
    if (event.type === 'message_queued') {
      return [
        {
          type: 'steerable_call',
          ts: FIXED_TS + 350,
          phase: 'implementing',
          seat: 'build',
          taskId: 'T003',
        },
        { ...event, steerable: true },
      ];
    }
    return [event.type === 'queue_drained' ? { ...event, via: 'mid-call' } : event];
  }),
};

const buildConsultProjection: WorkflowFixtureProjection = {
  ...implementationProjection,
  scenarioId: scenarioId('workflow-build-consult'),
  events: [
    ...implementationProjection.events.slice(0, 3),
    {
      type: 'runner_call_started',
      ts: FIXED_TS + 400,
      phase: 'escalating',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      callId: 'visual-build-consult',
      role: 'planner',
      backendKind: 'cli',
      runnerName: 'claude',
      model: BASE_PLANNER.model,
      axes: seatAxisWords(BASE_PLANNER),
      sequence: 0,
    },
  ],
};

// The brief's check failed and the planner answered the consult with a rewrite or a split, in the
// order the engine publishes them. The files of the failed attempt stay, so no row names restored
// files, and the next attempt starts on them.
const consultFailedEvents: EngineEvent[] = [
  ...implementationProjection.events.slice(0, 3),
  {
    type: 'task_validating',
    ts: FIXED_TS + 300,
    phase: 'validating-task',
    taskId: WORKFLOW_FIXTURE_TASK_ID,
    check: { id: 'K1', command: 'npm test -- src/parser.test.ts' },
  },
  {
    type: 'checks_run',
    ts: FIXED_TS + 320,
    phase: 'validating-task',
    taskId: WORKFLOW_FIXTURE_TASK_ID,
    results: [{ id: 'K1', status: 'fail' }],
  },
  {
    type: 'task_escalating',
    ts: FIXED_TS + 330,
    phase: 'escalating',
    taskId: WORKFLOW_FIXTURE_TASK_ID,
  },
];

const REWRITTEN_TITLE = 'Project the workflow activity and its fallback';

const buildConsultRewriteProjection: WorkflowFixtureProjection = {
  ...implementationProjection,
  scenarioId: scenarioId('workflow-build-consult-rewrite'),
  events: [
    ...consultFailedEvents,
    {
      type: 'consult_answered',
      ts: FIXED_TS + 400,
      phase: 'escalating',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      reason: 'failed',
      action: 'rewrite-task',
      diagnosis: 'The brief misses the fallback; keep the new projection and add the fallback.',
      newTaskIds: null,
      revision: 2,
    },
    {
      ...FIXTURE_TASKS_PLANNED,
      ts: FIXED_TS + 410,
      phase: 'escalating',
      tasks: FIXTURE_TASKS_PLANNED.tasks.map((task) =>
        task.id === WORKFLOW_FIXTURE_TASK_ID ? { ...task, title: REWRITTEN_TITLE } : task,
      ),
    },
    {
      type: 'task_replaced',
      ts: FIXED_TS + 420,
      phase: 'escalating',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      revision: 2,
    },
    {
      type: 'task_started',
      ts: FIXED_TS + 500,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      title: REWRITTEN_TITLE,
      index: 0,
      total: 3,
      lineageAttempt: 2,
      file: WORKFLOW_FIXTURE_REVIEW_FILE,
      files: [WORKFLOW_FIXTURE_REVIEW_FILE, WORKFLOW_FIXTURE_SECOND_FILE],
      action: 'modify',
      tool: 'ollama',
      model: FIXED_RUNNER_MODEL,
    },
  ],
};

const SPLIT_FIRST_ID = taskId('T904');
const SPLIT_SECOND_ID = taskId('T905');

const buildConsultSplitProjection: WorkflowFixtureProjection = {
  ...implementationProjection,
  scenarioId: scenarioId('workflow-build-consult-split'),
  events: [
    ...consultFailedEvents,
    {
      type: 'consult_answered',
      ts: FIXED_TS + 400,
      phase: 'escalating',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      reason: 'failed',
      action: 'split-task',
      diagnosis: 'The brief carries two jobs; the projection stays, the fallback moves to T905.',
      newTaskIds: [SPLIT_FIRST_ID, SPLIT_SECOND_ID],
    },
    {
      ...FIXTURE_TASKS_PLANNED,
      ts: FIXED_TS + 410,
      phase: 'escalating',
      total: 4,
      tasks: [
        {
          id: SPLIT_FIRST_ID,
          title: 'Project the workflow activity',
          index: 0,
          file: WORKFLOW_FIXTURE_REVIEW_FILE,
          action: 'modify',
        },
        {
          id: SPLIT_SECOND_ID,
          title: 'Add the activity fallback',
          index: 1,
          file: WORKFLOW_FIXTURE_SECOND_FILE,
          action: 'modify',
        },
        ...FIXTURE_TASKS_PLANNED.tasks
          .slice(1)
          .map((task, index) => ({ ...task, index: index + 2 })),
      ],
    },
    {
      type: 'tasks_inserted',
      ts: FIXED_TS + 420,
      phase: 'escalating',
      parentId: WORKFLOW_FIXTURE_TASK_ID,
      taskIds: [SPLIT_FIRST_ID, SPLIT_SECOND_ID],
    },
    {
      type: 'task_started',
      ts: FIXED_TS + 500,
      phase: 'implementing',
      taskId: SPLIT_FIRST_ID,
      title: 'Project the workflow activity',
      index: 0,
      total: 4,
      lineageAttempt: 2,
      file: WORKFLOW_FIXTURE_REVIEW_FILE,
      files: [WORKFLOW_FIXTURE_REVIEW_FILE],
      action: 'modify',
      tool: 'ollama',
      model: FIXED_RUNNER_MODEL,
    },
  ],
};

// The planner answered the consult with guidance, and BUILD runs the attempt it guided. The whole
// consult, that attempt included, runs in the escalating phase.
const consultAnsweredEvents: EngineEvent[] = [
  ...consultFailedEvents,
  {
    type: 'consult_started',
    ts: FIXED_TS + 350,
    phase: 'escalating',
    taskId: WORKFLOW_FIXTURE_TASK_ID,
  },
  {
    type: 'consult_answered',
    ts: FIXED_TS + 400,
    phase: 'escalating',
    taskId: WORKFLOW_FIXTURE_TASK_ID,
    reason: 'failed',
    action: 'guidance',
    diagnosis: 'The projection reads the old field; read the activity from the event instead.',
    newTaskIds: null,
  },
];

const buildConsultAnsweredProjection: WorkflowFixtureProjection = {
  ...implementationProjection,
  scenarioId: scenarioId('workflow-build-consult-answered'),
  events: consultAnsweredEvents,
};

const consultGuidedEvents: EngineEvent[] = [
  ...consultAnsweredEvents,
  {
    ...fixtureBuildCall(WORKFLOW_FIXTURE_TASK_ID, FIXED_TS + 500, 'visual-build-consult-guided'),
    phase: 'escalating',
    attempt: 2,
  },
];

const buildConsultGuidedProjection: WorkflowFixtureProjection = {
  ...implementationProjection,
  scenarioId: scenarioId('workflow-build-consult-guided'),
  events: consultGuidedEvents,
};

// A stop cut the attempt the consult guided, and Continue takes the brief up again before BUILD's
// next call starts.
const buildConsultContinuedProjection: WorkflowFixtureProjection = {
  ...implementationProjection,
  scenarioId: scenarioId('workflow-build-consult-continued'),
  events: [
    ...consultGuidedEvents,
    {
      type: 'turn_interrupted',
      ts: FIXED_TS + 600,
      phase: 'escalating',
      source: 'user',
      at: 'mid-step',
      step: { kind: 'brief', taskId: WORKFLOW_FIXTURE_TASK_ID, attempt: 2 },
    },
    { type: 'workflow_resumed', ts: FIXED_TS + 30_000, phase: 'escalating' },
  ],
};

// A stop cut the brief while its check ran, and Continue takes the brief up again: BUILD goes first.
const buildChecksContinuedProjection: WorkflowFixtureProjection = {
  ...implementationProjection,
  scenarioId: scenarioId('workflow-build-checks-continued'),
  events: [
    ...consultFailedEvents.slice(0, 4),
    {
      type: 'turn_interrupted',
      ts: FIXED_TS + 600,
      phase: 'validating-task',
      source: 'user',
      at: 'mid-step',
      step: { kind: 'brief', taskId: WORKFLOW_FIXTURE_TASK_ID, attempt: 0 },
    },
    { type: 'workflow_resumed', ts: FIXED_TS + 30_000, phase: 'validating-task' },
  ],
};

// The brief's BUILD call ended and its own check runs: no seat call is open, and the screen names
// the check and its clock rather than an implementing brief.
const buildBriefCheckProjection: WorkflowFixtureProjection = {
  ...implementationProjection,
  scenarioId: scenarioId('workflow-build-brief-check'),
  events: [
    ...implementationProjection.events.slice(0, 4),
    {
      type: 'runner_call_completed',
      ts: FIXED_TS + 9_000,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      callId: FIXED_CALL_ID,
      role: 'implementer',
      backendKind: 'api',
      runnerName: FIXED_RUNNER_NAME,
      model: FIXED_RUNNER_MODEL,
      axes: seatAxisWords(BASE_IMPLEMENTER),
      attempt: 1,
      sequence: 2,
      durationMs: 8_800,
      startedAt: FIXED_TS + 200,
      endedAt: FIXED_TS + 9_000,
      status: 'completed',
      error: null,
      partial: false,

      nativeSessionId: null,
    },
    {
      type: 'task_validating',
      ts: FIXED_TS + 9_100,
      phase: 'validating-task',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
    },
    {
      type: 'task_validating',
      ts: FIXED_TS + 9_200,
      phase: 'validating-task',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      check: { id: 'K2', command: 'npm test -- src/parser.test.ts' },
    },
  ],
};

// The plan named the check after its brief, `T901-K2`: the screen names the brief once.
const buildBriefCheckOwnIdProjection: WorkflowFixtureProjection = {
  ...buildBriefCheckProjection,
  scenarioId: scenarioId('workflow-build-brief-check-own-id'),
  events: buildBriefCheckProjection.events.map(
    (event): EngineEvent =>
      event.type === 'task_validating' && event.check !== undefined
        ? { ...event, check: { ...event.check, id: `${WORKFLOW_FIXTURE_TASK_ID}-K2` } }
        : event,
  ),
};

const buildBriefCheckBaseWaitProjection: WorkflowFixtureProjection = {
  ...buildBriefCheckProjection,
  scenarioId: scenarioId('workflow-build-brief-check-base-wait'),
  events: [
    ...implementationProjection.events.slice(0, 2),
    {
      type: 'full_suite',
      ts: FIXED_TS,
      phase: 'implementing',
      status: 'running',
      id: 'V2',
      command: 'npm test -- src/parser.test.ts',
      moment: 'base',
    },
    ...buildBriefCheckProjection.events.slice(2),
    {
      type: 'full_suite',
      ts: FIXED_TS + 9_300,
      phase: 'validating-task',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      status: 'running',
      id: 'K2',
      command: 'npm test -- src/parser.test.ts',
      moment: 'plan',
      waitsOnBase: true,
    },
  ],
};

// A session from before reviewer checks: a brief gate whose red stages are also red at the run base
// accepts them as pre-existing failures. The rows stay for replaying such a session.
const validationProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_VALIDATION_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  get events(): EngineEvent[] {
    return [
      {
        type: 'workflow_started',
        ts: FIXED_TS,
        phase: 'implementing',
        feature: WORKFLOW_FEATURE,
      },
      FIXTURE_TASKS_PLANNED,
      {
        type: 'task_started',
        ts: FIXED_TS + 100,
        phase: 'implementing',
        taskId: WORKFLOW_FIXTURE_TASK_ID,
        title: WORKFLOW_FIXTURE_TEXT.implementationTask,
        index: 0,
        total: 3,
        file: WORKFLOW_FIXTURE_REVIEW_FILE,
        files: [WORKFLOW_FIXTURE_REVIEW_FILE, WORKFLOW_FIXTURE_SECOND_FILE],
        action: 'modify',
        tool: 'ollama',
        model: FIXED_RUNNER_MODEL,
      },
      {
        type: 'validate',
        ts: FIXED_TS + 400,
        phase: 'implementing',
        taskId: WORKFLOW_FIXTURE_TASK_ID,
        status: 'done',
        passed: true,
        exempt: true,
        stages: { typecheck: true, lint: false, test: false },
        attempted: { typecheck: true, lint: true, test: true },
        commands: { typecheck: 'npm run typecheck', lint: 'npm run lint', test: 'npm test' },
        skipped: { test: true },
        skippedReason: { test: WORKFLOW_FIXTURE_TEXT.validationSkipReason },
        duration: 1_800,
      },
      fixtureBriefPassed(FIXTURE_PLANNED_BRIEFS[0], FIXED_TS + 401),
      ...nextFixtureBuild(FIXED_TS + 402),
    ];
  },
};

// A run where a brief also changed files its brief did not suggest: its checks pass, the
// brief completes, and one dim row names the extra files for the reviewer.
const touchedNotSuggestedProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-touched-not-suggested'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  events: [
    { type: 'workflow_started', ts: FIXED_TS, phase: 'implementing', feature: WORKFLOW_FEATURE },
    FIXTURE_TASKS_PLANNED,
    {
      type: 'task_started',
      ts: FIXED_TS + 100,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      title: WORKFLOW_FIXTURE_TEXT.implementationTask,
      index: 0,
      total: 3,
      file: WORKFLOW_FIXTURE_REVIEW_FILE,
      action: 'modify',
      tool: 'ollama',
      model: FIXED_RUNNER_MODEL,
    },
    {
      type: 'checks_run',
      ts: FIXED_TS + 400,
      phase: 'validating-task',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      results: [
        { id: 'C1', status: 'pass' },
        { id: 'C2', status: 'pass' },
      ],
    },
    {
      type: 'task_completed',
      ts: FIXED_TS + 500,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      title: WORKFLOW_FIXTURE_TEXT.implementationTask,
      method: 'local',
      retries: 0,
      duration: 1_900,
      tool: 'ollama',
      model: FIXED_RUNNER_MODEL,
    },
    {
      type: 'task_touched_not_suggested',
      ts: FIXED_TS + 501,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      files: ['src/shared/format.ts', 'src/shared/format.test.ts'],
    },
  ],
};

// The moment between two briefs: T901 completed and T902 has not started, so no BUILD call is open
// and the composer names the brief BUILD reads a message on.
const betweenBriefsProjection: WorkflowFixtureProjection = {
  ...touchedNotSuggestedProjection,
  scenarioId: scenarioId('workflow-between-briefs'),
  events: [
    ...touchedNotSuggestedProjection.events.filter(
      (event) => event.type !== 'task_touched_not_suggested',
    ),
    {
      type: 'message_queued',
      ts: FIXED_TS + 501,
      phase: 'implementing',
      id: 'visual-build-message',
      preview: 'Use the new date helper',
    },
  ],
};

// A plan names `npm run lint`, and the run no longer approves the plan, so the plan command policy
// refuses the check: the brief's checks show it as a refused row with the rule it broke, and the
// brief completes on the check that ran.
const planCheckRefusedProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-plan-check-refused'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  events: [
    ...touchedNotSuggestedProjection.events.filter(
      (event) => event.type === 'workflow_started' || event.type === 'tasks_planned',
    ),
    ...touchedNotSuggestedProjection.events.filter((event) => event.type === 'task_started'),
    {
      type: 'full_suite',
      ts: FIXED_TS + 390,
      phase: 'validating-task',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      moment: 'plan',
      id: 'K2',
      command: 'npm run lint',
      status: 'refused',
      detail: commandTextRefusal('npm run lint', false) ?? '',
    },
    {
      type: 'checks_run',
      ts: FIXED_TS + 400,
      phase: 'validating-task',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      results: [
        { id: 'K1', status: 'pass' },
        { id: 'K2', status: 'refused' },
      ],
    },
    ...touchedNotSuggestedProjection.events.filter((event) => event.type === 'task_completed'),
  ],
};

// The plan's test check resolved no test command, so it did not run and has no command to name.
const planCheckNotRunProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-plan-check-not-run'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  events: [
    ...touchedNotSuggestedProjection.events.filter(
      (event) => event.type === 'workflow_started' || event.type === 'tasks_planned',
    ),
    ...touchedNotSuggestedProjection.events.filter((event) => event.type === 'task_started'),
    {
      type: 'full_suite',
      ts: FIXED_TS + 390,
      phase: 'validating-task',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      moment: 'plan',
      id: 'K4',
      command: '',
      status: 'not-run',
      detail: 'no test command for an unrecognised stack; set validation.test_command',
    },
    {
      type: 'checks_run',
      ts: FIXED_TS + 400,
      phase: 'validating-task',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      results: [
        { id: 'K1', status: 'pass' },
        { id: 'K4', status: 'not-runnable' },
      ],
    },
    ...touchedNotSuggestedProjection.events.filter((event) => event.type === 'task_completed'),
  ],
};

// The plan's test check names a test file the workspace does not hold, so it failed without a command.
const planCheckNoTestFileProjection: WorkflowFixtureProjection = {
  ...planCheckNotRunProjection,
  scenarioId: scenarioId('workflow-plan-check-no-test-file'),
  events: planCheckNotRunProjection.events.map((event): EngineEvent => {
    if (event.type === 'full_suite') {
      return {
        type: 'full_suite',
        ts: event.ts,
        phase: event.phase,
        taskId: WORKFLOW_FIXTURE_TASK_ID,
        moment: 'plan',
        id: 'K4',
        command: '',
        status: 'done',
        passed: false,
        duration: 0,
        detail: 'the workspace has no test file for src/loud.test.mjs',
      };
    }
    if (event.type === 'checks_run') {
      return {
        ...event,
        results: [
          { id: 'K1', status: 'pass' },
          { id: 'K4', status: 'fail' },
        ],
      };
    }
    return event;
  }),
};

// The brief's own test check names a test file the workspace does not hold, so it failed without a command.
const briefCheckUnranRedProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-brief-check-unran-red'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  events: [
    ...touchedNotSuggestedProjection.events.filter(
      (event) => event.type === 'workflow_started' || event.type === 'tasks_planned',
    ),
    ...touchedNotSuggestedProjection.events.filter((event) => event.type === 'task_started'),
    {
      type: 'full_suite',
      ts: FIXED_TS + 390,
      phase: 'validating-task',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      moment: 'plan',
      id: 'K1',
      command: '',
      status: 'done',
      passed: false,
      detail: 'the workspace has no test file for src/loud.test.mjs',
    },
    {
      type: 'checks_run',
      ts: FIXED_TS + 400,
      phase: 'validating-task',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      results: [{ id: 'K1', status: 'fail' }],
    },
    {
      type: 'task_retry',
      ts: FIXED_TS + 410,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      attempt: 1,
      maxRetries: 2,
      error: 'The workspace has no test file for src/loud.test.mjs',
    },
  ],
};

// The suite was red before the run: the project gate finds `npm test` red at the run base, and the
// brief's plan check runs the same command with only that failure, so the brief completes.
const planCheckPreExistingProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-plan-check-pre-existing'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  events: [
    ...touchedNotSuggestedProjection.events.filter(
      (event) => event.type === 'workflow_started' || event.type === 'tasks_planned',
    ),
    {
      type: 'full_suite',
      ts: FIXED_TS + 60,
      phase: 'implementing',
      moment: 'base',
      id: 'V1',
      command: 'npm test',
      status: 'done',
      passed: false,
      duration: 12_000,
    },
    ...touchedNotSuggestedProjection.events.filter((event) => event.type === 'task_started'),
    {
      type: 'full_suite',
      ts: FIXED_TS + 390,
      phase: 'validating-task',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      moment: 'plan',
      id: 'K1',
      command: 'npm test',
      status: 'done',
      passed: false,
      duration: 11_400,
      newFailures: 0,
      preExisting: 1,
      newKeys: [],
      preExistingKeys: ['src/legacy/report.test.ts > formats the legacy total'],
    },
    {
      type: 'checks_run',
      ts: FIXED_TS + 400,
      phase: 'validating-task',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      results: [{ id: 'K1', status: 'pass' }],
    },
    ...touchedNotSuggestedProjection.events.filter((event) => event.type === 'task_completed'),
  ],
};

/** What production code publishes on a bus of its own, stamped in order from `ts`. */
function publishedEvents(ts: number, publish: (bus: EventBus) => void): EngineEvent[] {
  const bus = createEventBus();
  const events: EngineEvent[] = [];
  bus.subscribe((event) => events.push(event));
  publish(bus);
  return events.map((event, index) => ({ ...event, ts: ts + index }));
}

// Research suggested a package script as the test command. The production sanitizer refuses it on a
// bus of its own, so the transcript carries the words a real run records.
function plannerCommandRefusals(ts: number): EngineEvent[] {
  return publishedEvents(ts, (bus) =>
    sanitizeDiscoveredValidation(
      { language: 'typescript', testCommand: 'npm run test:unit' },
      { bus, phase: 'planning' },
    ),
  );
}

// The plan's validation block named a package script as the test command: compiling the plan writes
// its two cards, and the sanitizer then refuses the script.
const plannerCommandsRefusedProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-planner-commands-refused'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  get events(): EngineEvent[] {
    return [...planCompiledProjection.events, ...plannerCommandRefusals(FIXED_TS + 300)];
  },
};

const FIXTURE_PLANNED_BRIEFS = [
  { id: WORKFLOW_FIXTURE_TASK_ID, title: WORKFLOW_FIXTURE_TEXT.implementationTask, index: 0 },
  { id: WORKFLOW_FIXTURE_TASK_ID_2, title: 'Register the bounded fixture projection', index: 1 },
  { id: WORKFLOW_FIXTURE_TASK_ID_3, title: 'Capture the bounded fixture frame', index: 2 },
] as const;

const RETRY_FAILED_BRIEF = { ...FIXTURE_PLANNED_BRIEFS[1], file: WORKFLOW_FIXTURE_SECOND_FILE };

const implementationRetryProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_IMPLEMENTATION_RETRY_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  events: [
    {
      type: 'workflow_started',
      ts: FIXED_TS,
      phase: 'implementing',
      feature: WORKFLOW_FEATURE,
    },
    FIXTURE_TASKS_PLANNED,
    orphanBriefStarted(RETRY_FAILED_BRIEF, FIXED_TS + 60),
    {
      type: 'task_completed',
      ts: FIXED_TS + 90,
      phase: 'implementing',
      taskId: RETRY_FAILED_BRIEF.id,
      title: RETRY_FAILED_BRIEF.title,
      method: 'failed',
      retries: 0,
      duration: 30,
    },
    {
      type: 'task_started',
      lineageAttempt: 6,
      ts: FIXED_TS + 100,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      title: WORKFLOW_FIXTURE_TEXT.implementationTask,
      index: 0,
      total: 3,
      file: WORKFLOW_FIXTURE_REVIEW_FILE,
      files: [WORKFLOW_FIXTURE_REVIEW_FILE, WORKFLOW_FIXTURE_SECOND_FILE],
      action: 'modify',
      tool: 'ollama',
      model: FIXED_RUNNER_MODEL,
    },
    {
      type: 'implementer_generate_failed',
      ts: FIXED_TS + 300,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      model: FIXED_RUNNER_MODEL,
      error: WORKFLOW_FIXTURE_TEXT.implementerFailure,
    },
    {
      type: 'task_retry',
      lineageAttempt: 7,
      ts: FIXED_TS + 400,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      attempt: 1,
      maxRetries: 2,
      error: WORKFLOW_FIXTURE_TEXT.failure,
    },
  ],
};

// The plan announced each brief, so a completion alone marks it passed and times it.
function fixtureBriefPassed(
  brief: Pick<TasksPlannedEvent['tasks'][number], 'id' | 'title' | 'index'>,
  ts: number,
): EngineEventOf<'task_completed'> {
  return {
    type: 'task_completed',
    ts,
    phase: 'implementing',
    taskId: brief.id,
    title: brief.title,
    method: 'local',
    retries: 0,
    duration: 120_000,
    tool: 'ollama',
    model: FIXED_RUNNER_MODEL,
  };
}

/** Every brief passes; the base re-run rows start with the build, before the first brief. */
function everyBriefPassed(
  briefs = FIXTURE_TASKS_PLANNED.tasks,
  baseRows: EngineEvent[] = [],
): EngineEvent[] {
  return [
    { type: 'workflow_started', ts: FIXED_TS, phase: 'implementing', feature: WORKFLOW_FEATURE },
    { ...FIXTURE_TASKS_PLANNED, tasks: briefs },
    ...baseRows,
    ...briefs.flatMap((brief, index) => [
      orphanBriefStarted(brief, FIXED_TS + 100 * (index + 1)),
      fixtureBriefPassed(brief, FIXED_TS + 100 * (index + 1) + 10),
    ]),
  ];
}

function orphanBriefStarted(
  brief: Pick<TasksPlannedEvent['tasks'][number], 'id' | 'title' | 'index'> & { file?: string },
  ts: number,
): EngineEventOf<'task_started'> {
  return {
    type: 'task_started',
    ts,
    phase: 'implementing',
    taskId: brief.id,
    title: brief.title,
    index: brief.index,
    total: 3,
    file: brief.file ?? WORKFLOW_FIXTURE_REVIEW_FILE,
    action: 'modify',
    tool: 'ollama',
    model: FIXED_RUNNER_MODEL,
  };
}

const completedOrphanRowsProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-completed-orphan-rows'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  events: [
    { type: 'workflow_started', ts: FIXED_TS, phase: 'implementing', feature: WORKFLOW_FEATURE },
    FIXTURE_TASKS_PLANNED,
    {
      type: 'warning',
      ts: FIXED_TS + 80,
      phase: 'implementing',
      message: 'Ignoring changed files that could not be read: src/tmp.lock.',
    },
    orphanBriefStarted(FIXTURE_PLANNED_BRIEFS[0], FIXED_TS + 100),
    fixtureBriefPassed(FIXTURE_PLANNED_BRIEFS[0], FIXED_TS + 200),
    {
      type: 'task_touched_not_suggested',
      ts: FIXED_TS + 201,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      files: ['src/shared/format.ts', 'src/shared/format.test.ts'],
    },
    orphanBriefStarted(FIXTURE_PLANNED_BRIEFS[1], FIXED_TS + 300),
  ],
};

const taskRowsContextFitProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-task-rows-context-fit'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  events: [
    { type: 'workflow_started', ts: FIXED_TS, phase: 'implementing', feature: WORKFLOW_FEATURE },
    FIXTURE_TASKS_PLANNED,
    {
      ...orphanBriefStarted(FIXTURE_PLANNED_BRIEFS[0], FIXED_TS + 100),
      contextFit: 'tight',
    },
    fixtureBriefPassed(FIXTURE_PLANNED_BRIEFS[0], FIXED_TS + 200),
    {
      ...orphanBriefStarted(
        { ...FIXTURE_PLANNED_BRIEFS[1], file: WORKFLOW_FIXTURE_SECOND_FILE },
        FIXED_TS + 300,
      ),
      contextFit: 'tight',
    },
    fixtureBriefPassed(FIXTURE_PLANNED_BRIEFS[1], FIXED_TS + 400),
    {
      ...orphanBriefStarted(
        { ...FIXTURE_PLANNED_BRIEFS[2], file: WORKFLOW_FIXTURE_REVIEW_PANEL_FILE },
        FIXED_TS + 500,
      ),
      contextFit: 'overflow',
    },
  ],
};

function fixtureBuildCall(
  task: TaskId,
  ts: number,
  callId: string,
): EngineEventOf<'runner_call_started'> {
  return {
    type: 'runner_call_started',
    taskId: task,
    ts,
    callId,
    phase: 'implementing',
    role: 'implementer',
    backendKind: 'api',
    runnerName: FIXED_RUNNER_NAME,
    model: FIXED_RUNNER_MODEL,
    axes: seatAxisWords(BASE_IMPLEMENTER),
    attempt: 1,
    sequence: 0,
  };
}

function nextFixtureBuild(ts: number): EngineEvent[] {
  const brief = { ...FIXTURE_PLANNED_BRIEFS[1], file: WORKFLOW_FIXTURE_SECOND_FILE };
  return [
    orphanBriefStarted(brief, ts),
    fixtureBuildCall(brief.id, ts + 1, `visual-build-${brief.id}`),
  ];
}

/** Every brief passed once; the review appended a fix task, and its build is starting. */
const reviewFixProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_REVIEW_FIX_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  get events(): EngineEvent[] {
    return [
      ...everyBriefPassed(),
      finalReviewStarted(FIXED_TS + 390, BASE_PLANNER),
      finalReviewCompleted({
        ts: FIXED_TS + 400,
        duration: 10,
        verdict: 'fail',
        seat: BASE_PLANNER,
      }),
      {
        type: 'review_fix_started',
        ts: FIXED_TS + 400,
        phase: 'implementing',
        cycle: 1,
        taskIds: [WORKFLOW_FIXTURE_FIX_TASK_ID],
      },
      {
        type: 'tasks_planned',
        ts: FIXED_TS + 405,
        phase: 'implementing',
        total: 4,
        tasks: [
          ...FIXTURE_TASKS_PLANNED.tasks,
          {
            id: WORKFLOW_FIXTURE_FIX_TASK_ID,
            title: WORKFLOW_FIXTURE_TEXT.reviewFixTask,
            index: 3,
            file: WORKFLOW_FIXTURE_SECOND_FILE,
            action: 'modify',
          },
        ],
      },
      {
        type: 'task_started',
        ts: FIXED_TS + 410,
        phase: 'implementing',
        taskId: WORKFLOW_FIXTURE_FIX_TASK_ID,
        title: WORKFLOW_FIXTURE_TEXT.reviewFixTask,
        index: 3,
        total: 4,
        file: WORKFLOW_FIXTURE_SECOND_FILE,
        action: 'modify',
        tool: 'ollama',
        model: FIXED_RUNNER_MODEL,
      },
      fixtureBuildCall(WORKFLOW_FIXTURE_FIX_TASK_ID, FIXED_TS + 411, 'visual-review-fix'),
    ];
  },
};

/**
 * The review's fix task reported `blocked`: the planner answered with guidance, the next attempt
 * stopped on the same decision, and the planner answers again while the run is still implementing.
 */
const buildFixConsultProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-build-fix-consult'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  get events(): EngineEvent[] {
    return [
      ...reviewFixProjection.events,
      {
        type: 'consult_answered',
        ts: FIXED_TS + 500,
        phase: 'implementing',
        taskId: WORKFLOW_FIXTURE_FIX_TASK_ID,
        reason: 'blocked',
        action: 'guidance',
        diagnosis: 'The finding asks for the cache key, not the whole entry.',
        newTaskIds: null,
      },
      {
        type: 'task_retry',
        lineageAttempt: 2,
        ts: FIXED_TS + 550,
        phase: 'implementing',
        taskId: WORKFLOW_FIXTURE_FIX_TASK_ID,
        attempt: 1,
        maxRetries: 2,
        error: 'Blocked: which cache key does the finding name?',
      },
      {
        type: 'runner_call_started',
        ts: FIXED_TS + 600,
        phase: 'implementing',
        taskId: WORKFLOW_FIXTURE_FIX_TASK_ID,
        callId: 'visual-build-fix-consult',
        role: 'planner',
        backendKind: 'cli',
        runnerName: 'claude',
        model: BASE_PLANNER.model,
        axes: seatAxisWords(BASE_PLANNER),
        sequence: 0,
      },
    ];
  },
};

const REVIEW_CHECK_TYPECHECK = { id: 'V1', command: 'npm run typecheck' } as const;
const REVIEW_CHECK_TEST = { id: 'V2', command: 'npm test' } as const;

const CODEX_REVIEW_SEAT = { kind: 'cli', tool: 'codex', model: 'gpt-6-astra' } as const;

function finalReviewStarted(
  ts: number,
  seat: Pick<EngineEventOf<'review_started'>, 'tool' | 'model'>,
): EngineEventOf<'review_started'> {
  return {
    type: 'review_started',
    ts,
    phase: 'final-review',
    scope: 'final',
    tool: seat.tool,
    model: seat.model,
  };
}

function finalReviewCompleted({
  ts,
  duration,
  verdict,
  seat,
  setAside,
  blockingFindings,
  findings,
}: {
  ts: number;
  duration: number;
  verdict: 'pass' | 'fail';
  seat: Pick<EngineEventOf<'review_started'>, 'tool' | 'model'>;
  setAside?: EngineEventOf<'review_completed'>['setAside'];
  blockingFindings?: EngineEventOf<'review_completed'>['blockingFindings'];
  findings?: EngineEventOf<'review_completed'>['findings'];
}): EngineEventOf<'review_completed'> {
  return {
    ...finalReviewStarted(ts, seat),
    type: 'review_completed',
    verdict,
    findings: findings ?? { blocking: verdict === 'fail' ? 1 : 0, minor: 0, outOfScope: 0 },
    ...(blockingFindings !== undefined && { blockingFindings }),
    ...(setAside !== undefined && { setAside }),
    duration,
  };
}

/**
 * One reviewer check before the final review, the project gate's run at the run base beside the
 * build, or a fix brief running it again; `newFailures`, `preExisting` and `notVerified` split a red
 * reviewer check by the run base.
 */
function reviewCheck(
  ts: number,
  check: { readonly id: string; readonly command: string },
  result:
    | {
        status: 'running' | 'not-run' | 'refused';
        moment?: 'base' | 'brief';
        detail?: string;
        waitsOnBase?: true;
      }
    | {
        status: 'done';
        moment?: 'base' | 'brief';
        passed: boolean;
        duration?: number;
        timedOut?: true;
        newFailures?: number;
        preExisting?: number;
        notVerified?: number;
        newKeys?: string[];
        preExistingKeys?: string[];
        own?: number;
        ownLeft?: number;
        deferred?: number;
        deferredTo?: string[];
        others?: number;
        detail?: string;
      },
  phase: 'final-review' | 'implementing' = 'final-review',
): EngineEvent {
  const { moment = 'pre-review', ...rest } = result;
  return {
    type: 'full_suite',
    ts,
    phase,
    id: check.id,
    command: check.command,
    moment,
    ...(rest.status === 'done' && { duration: 1_000 }),
    ...rest,
  };
}

// The project gate runs at the run base beside the build: the brief's BUILD call keeps the
// activity line, and the counts line names the base command and its clock.
const buildBaseRerunProjection: WorkflowFixtureProjection = {
  ...implementationProjection,
  scenarioId: scenarioId('workflow-build-base-rerun'),
  events: [
    ...implementationProjection.events.slice(0, 2),
    reviewCheck(
      FIXED_TS,
      REVIEW_CHECK_TYPECHECK,
      { status: 'running', moment: 'base' },
      'implementing',
    ),
    ...implementationProjection.events.slice(2),
  ],
};

const BASE_RERUN_LONG_COMMAND =
  'npx --no-install vitest run --project integration src/features/workflow/run-history.integration.test.ts src/features/workflow/conversation-rows/run-transcript.integration.test.ts';

const baseRerunLongCommandProjection: WorkflowFixtureProjection = {
  ...implementationProjection,
  scenarioId: scenarioId('workflow-base-rerun-long-command'),
  sidebarVisible: true,
  events: [
    ...implementationProjection.events.slice(0, 2),
    reviewCheck(
      FIXED_TS,
      { id: 'V5', command: BASE_RERUN_LONG_COMMAND },
      { status: 'done', moment: 'base', passed: true, duration: 94_108 },
      'implementing',
    ),
    ...implementationProjection.events.slice(2),
  ],
};

const checkTimedOutProjection: WorkflowFixtureProjection = {
  ...implementationProjection,
  scenarioId: scenarioId('workflow-check-timed-out'),
  sidebarVisible: true,
  events: [
    ...implementationProjection.events.slice(0, 2),
    reviewCheck(
      FIXED_TS,
      { id: 'V1', command: 'npm run release-check' },
      { status: 'done', moment: 'brief', passed: false, timedOut: true, duration: 3_600_417 },
      'implementing',
    ),
    ...implementationProjection.events.slice(2),
  ],
};

const reviewFixCyclesProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-review-fix-cycles'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  config: { reviewer: CODEX_REVIEW_SEAT },
  events: [
    { type: 'workflow_started', ts: FIXED_TS, phase: 'planning', feature: WORKFLOW_FEATURE },
    compiledPlanEvent(FIXED_TS + 20, 'visual-review-fix-cycles', {
      summary: 'Show workflow activity and validate the completed briefs.',
      briefs: FIXTURE_PLANNED_BRIEFS.length,
      criteria: 2,
      changed: false,
    }),
    { type: 'plan_approved', ts: FIXED_TS + 30, phase: 'reviewing-plan' },
    FIXTURE_TASKS_PLANNED,
    reviewCheck(
      FIXED_TS + 70,
      REVIEW_CHECK_TYPECHECK,
      { status: 'done', moment: 'base', passed: true, duration: 8_000 },
      'implementing',
    ),
    reviewCheck(
      FIXED_TS + 80,
      REVIEW_CHECK_TEST,
      { status: 'done', moment: 'base', passed: true, duration: 9_000 },
      'implementing',
    ),
    ...FIXTURE_PLANNED_BRIEFS.flatMap((brief, index) => [
      orphanBriefStarted(brief, FIXED_TS + 100 * (index + 1)),
      fixtureBriefPassed(brief, FIXED_TS + 100 * (index + 1) + 10),
    ]),
    finalReviewStarted(FIXED_TS + 900, CODEX_REVIEW_SEAT),
    reviewCheck(FIXED_TS + 1_000, REVIEW_CHECK_TYPECHECK, { status: 'done', passed: true }),
    reviewCheck(FIXED_TS + 2_000, REVIEW_CHECK_TEST, {
      status: 'done',
      passed: false,
      newFailures: 1,
      preExisting: 0,
    }),
    {
      type: 'runner_call_activity',
      ts: FIXED_TS + 3_500,
      phase: 'final-review',
      callId: 'visual-review-call-001',
      role: 'review',
      backendKind: 'cli',
      runnerName: 'codex',
      model: CODEX_REVIEW_SEAT.model,
      axes: seatAxisWords(CODEX_REVIEW_SEAT),
      sequence: 1,
      activityId: 'visual-review-call-001:read',
      stage: 'completed',
      kind: 'read',
      label: 'reading the failing test',
      target: WORKFLOW_FIXTURE_SECOND_FILE,
      redacted: false,
    },
    finalReviewCompleted({
      ts: FIXED_TS + 4_000,
      duration: 3_100,
      verdict: 'fail',
      seat: CODEX_REVIEW_SEAT,
    }),
    {
      type: 'review_fix_started',
      ts: FIXED_TS + 4_000,
      phase: 'implementing',
      cycle: 1,
      taskIds: [WORKFLOW_FIXTURE_FIX_TASK_ID],
    },
    {
      type: 'task_started',
      ts: FIXED_TS + 4_100,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_FIX_TASK_ID,
      title: WORKFLOW_FIXTURE_TEXT.reviewFixTask,
      index: 3,
      total: 4,
      file: WORKFLOW_FIXTURE_SECOND_FILE,
      action: 'modify',
      tool: 'ollama',
      model: FIXED_RUNNER_MODEL,
    },
    {
      type: 'task_completed',
      ts: FIXED_TS + 4_200,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_FIX_TASK_ID,
      title: WORKFLOW_FIXTURE_TEXT.reviewFixTask,
      method: 'local',
      retries: 0,
      duration: 100,
      tool: 'ollama',
      model: FIXED_RUNNER_MODEL,
    },
    finalReviewStarted(FIXED_TS + 4_900, CODEX_REVIEW_SEAT),
    reviewCheck(FIXED_TS + 5_000, REVIEW_CHECK_TYPECHECK, { status: 'done', passed: true }),
    reviewCheck(FIXED_TS + 7_000, REVIEW_CHECK_TEST, { status: 'running' }),
  ],
};

/**
 * The review after fix cycle 1 is stuck on the same blocker, the planner answers it with guidance,
 * and fix cycle 2 runs the reviewer's brief with that guidance.
 */
const reviewStuckPlannerProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-review-stuck-planner'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  config: { reviewer: CODEX_REVIEW_SEAT },
  get events(): EngineEvent[] {
    return [
      ...reviewFixCyclesProjection.events.slice(0, -2),
      reviewCheck(FIXED_TS + 5_000, REVIEW_CHECK_TYPECHECK, { status: 'done', passed: true }),
      reviewCheck(FIXED_TS + 6_000, REVIEW_CHECK_TEST, { status: 'done', passed: false }),
      finalReviewCompleted({
        ts: FIXED_TS + 6_500,
        duration: 1_600,
        verdict: 'fail',
        seat: CODEX_REVIEW_SEAT,
      }),
      {
        type: 'consult_answered',
        ts: FIXED_TS + 9_000,
        phase: 'final-review',
        taskId: WORKFLOW_FIXTURE_FIX_TASK_ID,
        reason: 'no-progress',
        seat: 'plan',
        action: 'guidance',
        diagnosis: 'The fix keeps patching the caller; the cache key is built in the registry.',
        newTaskIds: [taskId('T905')],
      },
      {
        type: 'review_fix_started',
        ts: FIXED_TS + 9_100,
        phase: 'implementing',
        cycle: 2,
        taskIds: [taskId('T905')],
      },
    ];
  },
};

/**
 * The review passed after one fix cycle, Apply found the checkout changed a file the run changed
 * and spent a second cycle on the merged result, and the run continued into that review.
 */
const applyRereviewProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-apply-rereview'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  config: { reviewer: CODEX_REVIEW_SEAT },
  events: [
    ...reviewFixCyclesProjection.events.slice(0, -2),
    reviewCheck(FIXED_TS + 5_000, REVIEW_CHECK_TYPECHECK, { status: 'done', passed: true }),
    reviewCheck(FIXED_TS + 6_000, REVIEW_CHECK_TEST, { status: 'done', passed: true }),
    finalReviewCompleted({
      ts: FIXED_TS + 6_500,
      duration: 1_600,
      verdict: 'pass',
      seat: CODEX_REVIEW_SEAT,
    }),
    {
      type: 'workflow_complete',
      ts: FIXED_TS + 6_600,
      phase: 'complete',
      review: 'passed',
      completedTasks: 4,
    },
    {
      type: 'review_fix_started',
      ts: FIXED_TS + 7_000,
      phase: 'final-review',
      cycle: 1,
      taskIds: [],
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 7_000,
      phase: 'final-review',
      text: 'Your checkout changed 1 file this run also changed (registry.ts); the merged result goes through its checks and the review again before Apply.',
    },
    { type: 'workflow_resumed', ts: FIXED_TS + 8_000, phase: 'final-review', inProcess: true },
    finalReviewStarted(FIXED_TS + 8_100, CODEX_REVIEW_SEAT),
    reviewCheck(FIXED_TS + 8_200, REVIEW_CHECK_TYPECHECK, { status: 'running' }),
  ],
};

const REVIEW_VERIFY_RERUN_FAILED_REVIEW_TS = FIXED_TS + 4_000;

const reviewVerifyRerunProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-review-verify-rerun'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  config: { reviewer: CODEX_REVIEW_SEAT },
  events: [
    ...reviewFixCyclesProjection.events.slice(
      0,
      reviewFixCyclesProjection.events.findIndex(
        (event) =>
          event.type === 'review_completed' && event.ts === REVIEW_VERIFY_RERUN_FAILED_REVIEW_TS,
      ) + 1,
    ),
    {
      type: 'review_fix_started',
      ts: FIXED_TS + 4_100,
      phase: 'implementing',
      cycle: 0,
      taskIds: [],
    },
    finalReviewStarted(FIXED_TS + 4_200, CODEX_REVIEW_SEAT),
    reviewCheck(FIXED_TS + 4_300, REVIEW_CHECK_TYPECHECK, { status: 'done', passed: true }),
    finalReviewCompleted({
      ts: FIXED_TS + 4_800,
      duration: 600,
      verdict: 'pass',
      seat: CODEX_REVIEW_SEAT,
    }),
    {
      type: 'workflow_complete',
      ts: FIXED_TS + 4_800,
      phase: 'complete',
      review: 'passed',
      completedTasks: 3,
    },
  ],
};

/**
 * A checkout run stopped inside the second brief, rejected in part and continued in the same
 * window: the reject put the first brief's file back, so it runs again before the second brief.
 */
function rerunBuildActivity(
  brief: (typeof FIXTURE_PLANNED_BRIEFS)[number],
  ts: number,
  label: string,
): EngineEventOf<'runner_call_activity'> {
  return {
    type: 'runner_call_activity',
    ts,
    phase: 'implementing',
    taskId: brief.id,
    callId: `visual-rerun-${brief.id}-${ts}`,
    role: 'implementer',
    backendKind: 'api',
    runnerName: FIXED_RUNNER_NAME,
    model: FIXED_RUNNER_MODEL,
    axes: seatAxisWords(BASE_IMPLEMENTER),
    attempt: 1,
    sequence: 1,
    activityId: `visual-rerun-${brief.id}-${ts}:write`,
    stage: 'completed',
    kind: 'write',
    label,
    target: brief.index === 0 ? WORKFLOW_FIXTURE_REVIEW_FILE : WORKFLOW_FIXTURE_SECOND_FILE,
    redacted: false,
    rawAvailable: false,
  };
}

const [REJECT_FIRST_BRIEF, REJECT_SECOND_BRIEF] = FIXTURE_PLANNED_BRIEFS;
const rejectedRerunProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-rejected-rerun'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  events: [
    { type: 'workflow_started', ts: FIXED_TS, phase: 'implementing', feature: WORKFLOW_FEATURE },
    FIXTURE_TASKS_PLANNED,
    orphanBriefStarted(REJECT_FIRST_BRIEF, FIXED_TS + 100),
    fixtureBriefPassed(REJECT_FIRST_BRIEF, FIXED_TS + 110),
    orphanBriefStarted(
      { ...REJECT_SECOND_BRIEF, file: WORKFLOW_FIXTURE_SECOND_FILE },
      FIXED_TS + 200,
    ),
    rerunBuildActivity(REJECT_SECOND_BRIEF, FIXED_TS + 210, 'editing the projection registry'),
    {
      type: 'turn_interrupted',
      ts: FIXED_TS + 220,
      phase: 'implementing',
      source: 'user',
      at: 'mid-step',
      step: { kind: 'brief', taskId: REJECT_SECOND_BRIEF.id, attempt: 0 },
    },
    {
      type: 'run_rejected',
      ts: FIXED_TS + 300,
      restored: [WORKFLOW_FIXTURE_REVIEW_FILE, WORKFLOW_FIXTURE_SECOND_FILE],
      removed: [WORKFLOW_FIXTURE_SECOND_FILE],
      conflicted: [],
      missing: 0,
    },
    { type: 'workflow_resumed', ts: FIXED_TS + 400, phase: 'implementing', inProcess: true },
    orphanBriefStarted(REJECT_FIRST_BRIEF, FIXED_TS + 500),
    rerunBuildActivity(REJECT_FIRST_BRIEF, FIXED_TS + 510, 'writing the activity projection'),
    fixtureBriefPassed(REJECT_FIRST_BRIEF, FIXED_TS + 520),
    orphanBriefStarted(
      { ...REJECT_SECOND_BRIEF, file: WORKFLOW_FIXTURE_SECOND_FILE },
      FIXED_TS + 600,
    ),
    fixtureBuildCall(
      REJECT_SECOND_BRIEF.id,
      FIXED_TS + 609,
      `visual-rerun-${REJECT_SECOND_BRIEF.id}-${FIXED_TS + 610}`,
    ),
    rerunBuildActivity(REJECT_SECOND_BRIEF, FIXED_TS + 610, 'editing the projection registry'),
  ],
};

/** The fix task the review appended passed, and so did the review: every brief counted once. */
const completeAfterFixTasksProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-complete-after-fix-tasks'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  get events(): EngineEvent[] {
    return [
      { type: 'workflow_started', ts: FIXED_TS, phase: 'implementing', feature: WORKFLOW_FEATURE },
      {
        ...FIXTURE_TASKS_PLANNED,
        total: 4,
        tasks: [
          ...FIXTURE_TASKS_PLANNED.tasks,
          {
            id: WORKFLOW_FIXTURE_FIX_TASK_ID,
            title: WORKFLOW_FIXTURE_TEXT.reviewFixTask,
            index: 3,
            file: WORKFLOW_FIXTURE_SECOND_FILE,
            action: 'modify',
          },
        ],
      },
      ...FIXTURE_PLANNED_BRIEFS.map((brief, index) =>
        fixtureBriefPassed(brief, FIXED_TS + 100 * (index + 1)),
      ),
      {
        ...orphanBriefStarted(
          {
            id: WORKFLOW_FIXTURE_FIX_TASK_ID,
            title: WORKFLOW_FIXTURE_TEXT.reviewFixTask,
            index: 3,
            file: WORKFLOW_FIXTURE_SECOND_FILE,
          },
          FIXED_TS + 400,
        ),
        total: 4,
        files: [WORKFLOW_FIXTURE_SECOND_FILE, WORKFLOW_FIXTURE_REVIEW_FILE],
      },
      {
        type: 'task_completed',
        ts: FIXED_TS + 500,
        phase: 'implementing',
        taskId: WORKFLOW_FIXTURE_FIX_TASK_ID,
        title: WORKFLOW_FIXTURE_TEXT.reviewFixTask,
        method: 'local',
        retries: 0,
        duration: 60_000,
        tool: 'ollama',
        model: FIXED_RUNNER_MODEL,
      },
      finalReviewStarted(FIXED_TS + 500, BASE_PLANNER),
      finalReviewCompleted({
        ts: FIXED_TS + 600,
        duration: 600,
        verdict: 'pass',
        seat: BASE_PLANNER,
      }),
      {
        type: 'workflow_complete',
        ts: FIXED_TS + 600,
        phase: 'complete',
        review: 'passed',
        completedTasks: 4,
      },
    ];
  },
};

/** The appended fix task's attempt verified the finding and edited nothing, then passed its gates. */
const reviewFixNoChangeProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_REVIEW_FIX_NO_CHANGE_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  get events(): EngineEvent[] {
    const second = FIXTURE_PLANNED_BRIEFS[1];
    return [
      ...everyBriefPassed(),
      finalReviewStarted(FIXED_TS + 390, BASE_PLANNER),
      finalReviewCompleted({
        ts: FIXED_TS + 400,
        duration: 10,
        verdict: 'fail',
        seat: BASE_PLANNER,
      }),
      {
        type: 'review_fix_started',
        ts: FIXED_TS + 400,
        phase: 'implementing',
        cycle: 1,
        taskIds: [second.id],
      },
      {
        type: 'implementer_generate_done',
        ts: FIXED_TS + 420,
        phase: 'implementing',
        taskId: second.id,
        file: WORKFLOW_FIXTURE_SECOND_FILE,
        files: [],
        linesAdded: 0,
        linesRemoved: 0,
        duration: 48_000,
        noChange: true,
      },
      fixtureBriefPassed(second, FIXED_TS + 430),
    ];
  },
};

/** Every brief passed; the review seat, on another tool than the build, judges the run. */
const finalReviewProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_FINAL_REVIEW_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  config: { reviewer: CODEX_REVIEW_SEAT },
  get events(): EngineEvent[] {
    return [
      ...everyBriefPassed(),
      finalReviewStarted(FIXED_TS + 450, CODEX_REVIEW_SEAT),
      { type: 'review_checks', ts: FIXED_TS + 450, phase: 'final-review', status: 'none' },
      {
        type: 'runner_call_started',
        ts: FIXED_TS + 520,
        phase: 'final-review',
        callId: 'visual-review-call-001',
        role: 'review',
        backendKind: 'cli',
        runnerName: 'codex',
        model: CODEX_REVIEW_SEAT.model,
        axes: seatAxisWords(CODEX_REVIEW_SEAT),
        attempt: 1,
        sequence: 0,
      },
    ];
  },
};

const finalReviewFindingsProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_FINAL_REVIEW_FINDINGS_ID,
  get atRest() {
    return stoppedFixtureRoute(
      'final-review-findings',
      makeWorkflowState({
        feature: WORKFLOW_FEATURE,
        phase: 'complete',
        reviewStatus: 'failed',
        tasks: FIXTURE_PLANNED_BRIEFS.map((brief) =>
          makeTask({ id: brief.id, title: brief.title, status: 'done' }),
        ),
      }),
      this.events,
    );
  },
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  config: { reviewer: CODEX_REVIEW_SEAT },
  get events(): EngineEvent[] {
    return [
      ...everyBriefPassed(),
      finalReviewStarted(FIXED_TS + 450, CODEX_REVIEW_SEAT),
      finalReviewCompleted({
        ts: FIXED_TS + 500,
        duration: 30_600,
        verdict: 'fail',
        seat: CODEX_REVIEW_SEAT,
        blockingFindings: [
          {
            id: 'F1',
            text: 'The test file does not contain the four examples of criterion 5 described in the specification.',
          },
          {
            id: 'F2',
            text: 'npm test failed: 2 tests.',
          },
        ],
        setAside: [
          {
            id: 'V6.1',
            reason: 'Transient 60 s timeout, passes in 50 s',
          },
        ],
        findings: { blocking: 2, minor: 0, outOfScope: 0 },
      }),
      { type: 'workflow_complete', ts: FIXED_TS + 500, phase: 'complete', review: 'failed' },
    ];
  },
};

// The plan check runs in the review phase before the review call starts; the heading stands above it.
const finalReviewPlanCheckProjection: WorkflowFixtureProjection = {
  ...finalReviewProjection,
  scenarioId: scenarioId('workflow-final-review-plan-check'),
  get events(): EngineEvent[] {
    return finalReviewProjection.events.flatMap((event): EngineEvent[] =>
      event.type === 'review_started'
        ? [
            {
              type: 'full_suite',
              ts: event.ts - 20,
              phase: 'final-review',
              status: 'done',
              id: 'K1',
              command: 'npm test',
              moment: 'plan',
              passed: true,
              duration: 113,
            },
            {
              type: 'checks_run',
              ts: event.ts - 10,
              phase: 'final-review',
              taskId: WORKFLOW_FIXTURE_TASK_ID,
              results: [{ id: 'K1', status: 'pass' }],
            },
            event,
          ]
        : [event],
    );
  },
};

// Every brief passed and the plan check runs in the review phase, twelve seconds in; the review call
// has not started.
const finalReviewPlanCheckRunningProjection: WorkflowFixtureProjection = {
  ...finalReviewProjection,
  scenarioId: scenarioId('workflow-final-review-plan-check-running'),
  get events(): EngineEvent[] {
    return [
      ...everyBriefPassed(),
      {
        type: 'full_suite',
        ts: FIXED_TS + 30_000,
        phase: 'final-review',
        status: 'running',
        id: 'K1',
        command: 'npm test',
        moment: 'plan',
      },
    ];
  },
};

// The review's verdict is in; it runs the checks behind its unverified claims, each on its own row.
const reviewVerifyProjection: WorkflowFixtureProjection = {
  ...finalReviewProjection,
  scenarioId: scenarioId('workflow-review-verify'),
  get events(): EngineEvent[] {
    return [
      ...finalReviewProjection.events,
      {
        type: 'runner_call_completed',
        ts: FIXED_TS + 20_000,
        phase: 'final-review',
        callId: 'visual-review-call-001',
        role: 'review',
        backendKind: 'cli',
        runnerName: 'codex',
        model: CODEX_REVIEW_SEAT.model,
        axes: seatAxisWords(CODEX_REVIEW_SEAT),
        attempt: 1,
        sequence: 1,
        status: 'completed',
        error: null,
        partial: false,
        startedAt: FIXED_TS + 520,
        endedAt: FIXED_TS + 20_000,
        durationMs: 19_480,

        nativeSessionId: null,
      },
      {
        type: 'full_suite',
        ts: FIXED_TS + 30_000,
        phase: 'final-review',
        status: 'done',
        id: 'K1',
        command: 'npm run typecheck',
        moment: 'verify',
        passed: true,
        duration: 9_200,
      },
      {
        type: 'full_suite',
        ts: FIXED_TS + 30_000,
        phase: 'final-review',
        status: 'running',
        id: 'K2',
        command: 'npm test',
        moment: 'verify',
      },
    ];
  },
};

// Two verify checks are red: one with only failures that the run base shows too, one with a new
// failure beside them. The first reuses the result its reviewer check settled on above them.
const reviewVerifyPreExistingProjection: WorkflowFixtureProjection = {
  ...finalReviewProjection,
  scenarioId: scenarioId('workflow-review-verify-pre-existing'),
  get events(): EngineEvent[] {
    const check = {
      type: 'full_suite',
      phase: 'final-review',
      status: 'done',
      passed: false,
    } as const;
    const redAtBase: EngineEvent = {
      ...check,
      ts: FIXED_TS + 500,
      id: 'V1',
      command: 'npm test',
      moment: 'pre-review',
      duration: 12_300,
      newFailures: 0,
      preExisting: 1,
      preExistingKeys: ['src/legacy.ts(3,7): error TS2322: Type number is not assignable.'],
    };
    const verify = { ...check, ts: FIXED_TS + 30_000, moment: 'verify' } as const;
    return [
      ...reviewVerifyProjection.events
        .slice(0, -2)
        .map((event): EngineEvent => (event.type === 'review_checks' ? redAtBase : event)),
      { ...verify, id: 'K1', command: 'npm run typecheck', passed: true, duration: 9_200 },
      {
        ...verify,
        id: 'V1',
        command: 'npm test',
        reusedAt: new Date(FIXED_TS + 500).toISOString(),
        newFailures: 0,
        preExisting: 1,
      },
      {
        ...verify,
        id: 'V2',
        command: 'npm run test:integration',
        duration: 21_400,
        newFailures: 1,
        preExisting: 2,
      },
    ];
  },
};

// The stop of a final review that runs after the last brief passed: the byline names the review.
const stoppingReviewProjection: WorkflowFixtureProjection = {
  ...finalReviewProjection,
  scenarioId: scenarioId('workflow-stopping-review'),
  stop: { intent: 'stop-now', phase: 'settling' },
};

// With End-of-run checks off nothing runs before the review, and one row says so.
const reviewChecksOffProjection: WorkflowFixtureProjection = {
  ...finalReviewProjection,
  scenarioId: scenarioId('workflow-review-checks-off'),
  get events(): EngineEvent[] {
    return finalReviewProjection.events.map(
      (event): EngineEvent =>
        event.type === 'review_checks'
          ? {
              type: 'review_checks',
              ts: event.ts,
              phase: event.phase,
              status: 'off',
            }
          : event,
    );
  },
};

// With REVIEW None the run ends after the last brief on one row, and no review stage opens.
const reviewNoneEndProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-review-none-end'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  config: { reviewer: 'none' },
  get events(): EngineEvent[] {
    return [
      ...everyBriefPassed(),
      { type: 'workflow_complete', ts: FIXED_TS + 450, phase: 'complete', review: 'none' },
    ];
  },
};

// With REVIEW None, Apply found the checkout changed a file the run changed, and the run continued
// into the checks of the merged result: no seat reviews it, so no review stage opens.
const applyRecheckReviewNoneProjection: WorkflowFixtureProjection = {
  ...reviewNoneEndProjection,
  scenarioId: scenarioId('workflow-apply-recheck-review-none'),
  get resumeState(): WorkflowState {
    return {
      ...resumingApplyState,
      reviewStatus: 'none',
      tasks: FIXTURE_TASKS_PLANNED.tasks.map((brief) => ({
        ...HALTED_TASK,
        id: brief.id,
        title: brief.title,
        status: 'done',
      })),
    };
  },
  eventsAreLastPass: true,
  get nextPassEvents(): EngineEvent[] {
    return [
      { type: 'workflow_resumed', ts: FIXED_TS + 8_000, phase: 'final-review', inProcess: true },
      { ...baseRunPass('final-review'), ts: FIXED_TS + 8_000, reviewerSeat: 'none' },
    ];
  },
  get events(): EngineEvent[] {
    return [
      ...reviewNoneEndProjection.events,
      {
        type: 'planner_text',
        ts: FIXED_TS + 7_000,
        phase: 'final-review',
        text: 'Your checkout changed 1 file this run also changed (registry.ts); the merged result goes through its checks again before Apply.',
      },
    ];
  },
};

const reviewFixNarrowRailProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-review-fix-narrow-rail'),
  feature: 'Add overdue book reporting',
  inputMode: 'normal',
  sidebarVisible: true,
  events: [
    {
      type: 'workflow_started',
      ts: FIXED_TS,
      phase: 'implementing',
      feature: 'Add overdue book reporting',
    },
    ...makeReviewFixInsertedEvents(),
  ],
};

const taskStatusesProjection: WorkflowFixtureProjection = {
  ...reviewFixNarrowRailProjection,
  scenarioId: scenarioId('workflow-task-statuses'),
  events: reviewFixNarrowRailProjection.events.map((event): EngineEvent => {
    if (event.type !== 'task_completed') return event;
    if (event.taskId === 'T002') return { ...event, method: 'escalated-full' };
    if (event.taskId === 'T003') return { ...event, method: 'failed' };
    if (event.taskId === 'T004')
      return {
        type: 'task_skipped',
        ts: event.ts,
        phase: event.phase,
        taskId: event.taskId,
        title: event.title,
        reason: 'No changes needed',
      };
    return event;
  }),
};

const implementationEscalatedProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_IMPLEMENTATION_ESCALATED_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  events: [
    {
      type: 'workflow_started',
      ts: FIXED_TS,
      phase: 'implementing',
      feature: WORKFLOW_FEATURE,
    },
    FIXTURE_TASKS_PLANNED,
    {
      type: 'task_started',
      ts: FIXED_TS + 100,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      title: WORKFLOW_FIXTURE_TEXT.implementationTask,
      index: 0,
      total: 3,
      file: WORKFLOW_FIXTURE_REVIEW_FILE,
      action: 'modify',
      tool: 'ollama',
      model: FIXED_RUNNER_MODEL,
    },
    {
      type: 'task_completed',
      ts: FIXED_TS + 600,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      title: WORKFLOW_FIXTURE_TEXT.implementationTask,
      method: 'escalated-full',
      retries: 2,
      duration: 500,
    },
  ],
};

const reviewProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_REVIEW_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'review',
  sidebarVisible: false,
  events: [
    {
      type: 'workflow_started',
      ts: FIXED_TS,
      phase: 'reviewing-plan',
      feature: WORKFLOW_FEATURE,
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 100,
      phase: 'reviewing-plan',
      role: 'planner',
      content: 'plain',
      text: 'Review the bounded synthetic projection.',
    },
  ],
  approval: {
    actionDescription: WORKFLOW_FIXTURE_TEXT.review,
    answer: WORKFLOW_FIXTURE_TEXT.reviewAnswer,
  },
  review: {
    filePath: WORKFLOW_FIXTURE_REVIEW_PANEL_FILE,
    source: 'Approve the bounded fixture projection.\n\nIt writes one file and runs one gate.',
  },
};

const reviewSubagentRowProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-review-subagent-row'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  config: { reviewer: CODEX_REVIEW_SEAT },
  events: [
    ...reviewProjection.events,
    finalReviewStarted(FIXED_TS + 190, CODEX_REVIEW_SEAT),
    {
      type: 'runner_call_activity',
      ts: FIXED_TS + 200,
      phase: 'final-review',
      callId: 'visual-review-call-001',
      role: 'review',
      backendKind: 'cli',
      runnerName: 'codex',
      model: CODEX_REVIEW_SEAT.model,
      axes: seatAxisWords(CODEX_REVIEW_SEAT),
      sequence: 1,
      activityId: 'visual-review-call-001:tool:collab-1',
      stage: 'completed',
      kind: 'task',
      label: 'task spawn_agent',
      redacted: false,
    },
  ],
};

const approvalConfirmProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_APPROVAL_CONFIRM_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  events: [
    {
      type: 'workflow_started',
      ts: FIXED_TS,
      phase: 'implementing',
      feature: WORKFLOW_FEATURE,
    },
    {
      type: 'task_started',
      ts: FIXED_TS + 100,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      title: WORKFLOW_FIXTURE_TEXT.implementationTask,
      index: 0,
      total: 1,
      file: WORKFLOW_FIXTURE_REVIEW_FILE,
      action: 'modify',
      tool: 'ollama',
      model: FIXED_RUNNER_MODEL,
    },
  ],
  approval: {
    actionClass: 'destructive',
    actionDescription: '.splitbrief/state.json',
    answer: WORKFLOW_FIXTURE_TEXT.reviewAnswer,
  },
};

// The same BUILD with no gate open yet: the fixture types a correction and then opens the gate.
const approvalConfirmOverDraftProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-approval-confirm-over-draft'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  approvalAfterMount: { actionClass: 'destructive', actionDescription: '.splitbrief/state.json' },
  events: approvalConfirmProjection.events,
};

// The same gate after Tab gives it the keys and Confirm with a reason opens its reason step.
const approvalConfirmReasonProjection: WorkflowFixtureProjection = {
  ...approvalConfirmOverDraftProjection,
  scenarioId: scenarioId('workflow-approval-confirm-reason'),
};

const approvalConfirmPackageProjection: WorkflowFixtureProjection = {
  ...approvalConfirmProjection,
  scenarioId: scenarioId('workflow-approval-confirm-package'),
  approval: {
    actionClass: 'package_change',
    actionDescription: 'write package.json',
    answer: WORKFLOW_FIXTURE_TEXT.reviewAnswer,
  },
};

const approvalConfirmSecretProjection: WorkflowFixtureProjection = {
  ...approvalConfirmProjection,
  scenarioId: scenarioId('workflow-approval-confirm-secret'),
  approval: {
    actionClass: 'sensitive_change',
    actionDescription: '.env.local',
    answer: WORKFLOW_FIXTURE_TEXT.reviewAnswer,
  },
};

const approvalConfirmLongPathProjection: WorkflowFixtureProjection = {
  ...approvalConfirmProjection,
  scenarioId: scenarioId('workflow-approval-confirm-long-path'),
  approval: {
    actionClass: 'write_out_of_scope',
    actionDescription:
      'write src/features/workflow/components/approval-prompt/confirm-panel-long-name.key',
    answer: WORKFLOW_FIXTURE_TEXT.reviewAnswer,
  },
};

// The plan card: two batches and one protected operation, rendered by the same formatter the
// planning session writes plan.md with.
const PLAN_CARD_PLAN = makePlanProposal({
  summary: 'Add a greeting module and expose it from the CLI.',
  decisions: ['Keep the greeting in one module', 'Add the CLI flag in a second batch'],
  criteria: [
    { id: 'C1', text: 'A name gets a greeting', checkIds: ['K1'] },
    { id: 'C2', text: 'The CLI prints the greeting', checkIds: ['K2'] },
  ],
  gate: ['npm run typecheck', 'npm test'],
  tasks: [
    makeTaskSpec(),
    makeTaskSpec({
      id: 'T002',
      title: 'Expose the greeting from the CLI',
      intent: 'Print the greeting for --name',
      criteria: ['C2'],
      checks: [{ id: 'K2', kind: 'test', value: 'src/cli.test.ts' }],
      suggestedFiles: ['src/cli.ts'],
      contextFiles: ['src/hello.ts'],
      protectedOperations: [
        { path: 'package.json', operation: 'write' },
        { path: 'package-lock.json', operation: 'write' },
      ],
      dependsOn: ['T001'],
      batch: 2,
    }),
  ],
});

function planCardTasksPlanned(ts: number): TasksPlannedEvent {
  return {
    type: 'tasks_planned',
    ts,
    phase: 'reviewing-plan',
    tasks: PLAN_CARD_PLAN.tasks.map((spec, index) => {
      const task = taskFromSpec(spec, VISUAL_FIXTURE_PROJECT_DIR);
      return {
        id: task.id,
        title: task.title,
        index,
        file: task.suggestedFiles[0],
        action: task.action,
      };
    }),
    total: PLAN_CARD_PLAN.tasks.length,
  };
}

const planCardProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-plan-card'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'review',
  sidebarVisible: true,
  events: [
    { type: 'user_message', ts: FIXED_TS, phase: 'planning', text: WORKFLOW_FEATURE },
    planCardTasksPlanned(FIXED_TS),
    {
      type: 'workflow_started',
      ts: FIXED_TS,
      phase: 'reviewing-plan',
      feature: WORKFLOW_FEATURE,
    },
  ],
  reviewArtifact: 'plan',
  review: {
    filePath: 'testing/visual/fixtures/workflow/plan-card/plan.md',
    source: formatPlanMarkdown(PLAN_CARD_PLAN, []),
    planJson: `${JSON.stringify(PLAN_CARD_PLAN, null, 2)}\n`,
    confirms: planConfirmations(
      PLAN_CARD_PLAN.tasks.map((spec) => taskFromSpec(spec, VISUAL_FIXTURE_PROJECT_DIR)),
      VISUAL_FIXTURE_PROJECT_DIR,
    ).map((confirmation) => confirmation.actionDescription),
  },
};

// The plan card's confirmation waiting over the words typed during its review phase: no seat
// takes them, so Enter hands them back under the confirmation and Tab gives it the keys.
const planCardConfirmWordsProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-plan-card-confirm-words'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  events: planCardProjection.events,
};

// The plan card of a plan whose render checks have no validation.render to run them: the planner
// kept them after its one repair, so the card opens with the note before anything it confirms.
const RENDER_NOTE_PLAN = makePlanProposal({
  ...PLAN_CARD_PLAN,
  checks: [{ id: 'K-render', kind: 'render', value: 'overlay-settings' }],
  criteria: [
    { id: 'C1', text: 'A name gets a greeting', checkIds: ['K1'] },
    { id: 'C2', text: 'The CLI prints the greeting', checkIds: ['K2', 'K-render'] },
  ],
});

const planCardRenderNoteProjection: WorkflowFixtureProjection = {
  ...planCardProjection,
  scenarioId: scenarioId('workflow-plan-card-render-note'),
  review: {
    filePath: 'testing/visual/fixtures/workflow/plan-card/plan.md',
    source: formatPlanMarkdown(
      RENDER_NOTE_PLAN,
      renderCheckNotes(RENDER_NOTE_PLAN, visualConfig(), NULL_CACHE),
    ),
    planJson: `${JSON.stringify(RENDER_NOTE_PLAN, null, 2)}\n`,
    confirms: planCardProjection.review?.confirms ?? [],
  },
};

// A plan-level check and a brief's render check: with REVIEW None the card names both, as neither runs.
const REVIEW_NONE_PLAN = makePlanProposal({
  ...PLAN_CARD_PLAN,
  checks: [{ id: 'K-suite', kind: 'test', value: 'src/hello.test.ts' }],
  criteria: [
    { id: 'C1', text: 'A name gets a greeting', checkIds: ['K1', 'K-suite'] },
    { id: 'C2', text: 'The CLI prints the greeting', checkIds: ['K2', 'K-render'] },
  ],
  tasks: PLAN_CARD_PLAN.tasks.map((task) =>
    task.id === 'T002'
      ? {
          ...task,
          checks: [
            ...task.checks,
            { id: 'K-render', kind: 'render' as const, value: 'overlay-settings' },
          ],
        }
      : task,
  ),
});

const planCardReviewNoneProjection: WorkflowFixtureProjection = {
  ...planCardRenderNoteProjection,
  scenarioId: scenarioId('workflow-plan-card-review-none'),
  config: { reviewer: 'none' },
  review: {
    filePath: 'testing/visual/fixtures/workflow/plan-card/plan.md',
    source: formatPlanMarkdown(
      REVIEW_NONE_PLAN,
      renderCheckNotes(REVIEW_NONE_PLAN, visualConfig({ reviewer: 'none' }), NULL_CACHE),
    ),
    planJson: `${JSON.stringify(REVIEW_NONE_PLAN, null, 2)}\n`,
    confirms: planCardProjection.review?.confirms ?? [],
  },
};

const NO_IMAGE_REVIEW_RUNNER = {
  kind: 'shell',
  command: './review.sh',
  model: 'auto',
} as const;

// The same plan with validation.render set, reviewed by a seat that cannot see images: the card
// opens with the one note that names the review seat.
const NO_IMAGE_REVIEW_CREW: VisualConfigOverrides = {
  reviewer: NO_IMAGE_REVIEW_RUNNER,
  validation: { render: 'npm run tui-shots -- --scenario {id} --output {out}' },
};

const planCardNoImageReviewerProjection: WorkflowFixtureProjection = {
  ...planCardRenderNoteProjection,
  scenarioId: scenarioId('workflow-plan-card-no-image-reviewer'),
  config: NO_IMAGE_REVIEW_CREW,
  review: {
    filePath: 'testing/visual/fixtures/workflow/plan-card/plan.md',
    source: formatPlanMarkdown(
      RENDER_NOTE_PLAN,
      renderCheckNotes(RENDER_NOTE_PLAN, visualConfig(NO_IMAGE_REVIEW_CREW), NULL_CACHE),
    ),
    planJson: `${JSON.stringify(RENDER_NOTE_PLAN, null, 2)}\n`,
    confirms: planCardProjection.review?.confirms ?? [],
  },
};

// Two run checks under different ids run one command, as `c-invariants` and `c-deleted-symbols`
// did in a real run: the confirms line names the command once.
const SHARED_COMMAND_PLAN = makePlanProposal({
  ...PLAN_CARD_PLAN,
  checks: [
    { id: 'c-typecheck', kind: 'cmd', value: 'npm run typecheck' },
    { id: 'c-invariants', kind: 'cmd', value: 'npm run check:invariants' },
    { id: 'c-deleted-symbols', kind: 'cmd', value: 'npm run check:invariants' },
  ],
});

const planCardSharedCommandProjection: WorkflowFixtureProjection = {
  ...planCardProjection,
  scenarioId: scenarioId('workflow-plan-card-shared-command'),
  review: {
    filePath: 'testing/visual/fixtures/workflow/plan-card/plan.md',
    source: formatPlanMarkdown(SHARED_COMMAND_PLAN, []),
    planJson: `${JSON.stringify(SHARED_COMMAND_PLAN, null, 2)}\n`,
    confirms: planConfirmations(
      SHARED_COMMAND_PLAN.tasks.map((spec) => taskFromSpec(spec, VISUAL_FIXTURE_PROJECT_DIR)),
      VISUAL_FIXTURE_PROJECT_DIR,
      {
        summary: SHARED_COMMAND_PLAN.summary,
        decisions: [],
        criteria: SHARED_COMMAND_PLAN.criteria,
        checks: SHARED_COMMAND_PLAN.checks,
        validation: SHARED_COMMAND_PLAN.validation,
      },
    ).map((confirmation) => confirmation.actionDescription),
  },
};

// The plan card as a run opens it: plan.md in the run's own session folder, under a session id
// long enough that the frame title has to shorten the path.
const planCardSessionPathProjection: WorkflowFixtureProjection = {
  ...planCardProjection,
  scenarioId: scenarioId('workflow-plan-card-session-path'),
  review: {
    filePath: `.splitbrief/sessions/${LONG_SESSION_ID}/plan.md`,
    source: formatPlanMarkdown(PLAN_CARD_PLAN, []),
    planJson: `${JSON.stringify(PLAN_CARD_PLAN, null, 2)}\n`,
    confirms: planCardProjection.review?.confirms ?? [],
  },
};

// The plan card of a plan whose project gate holds 10 commands, 4 of them vitest commands that
// name their files. The plan has no decision and no protected operation, so the gate starts
// under the criteria and the card has nothing to confirm.
const LONG_GATE_PLAN = makePlanProposal({
  ...PLAN_CARD_PLAN,
  decisions: [],
  gate: [
    'npm run format:check',
    'npm run typecheck',
    'npm run lint',
    'npx --no-install vitest run --project unit src/features/workflow/components/approval-prompt/confirm.test.tsx src/features/workflow/components/approval-prompt/document.test.tsx src/app/screens/workflow.test.tsx src/components/composer/composer.test.tsx testing/visual/catalog.test.ts testing/visual/fixtures.test.tsx',
    'npx --no-install vitest run --project integration testing/integration/ui/inline-stop-menu.test.tsx',
    'npx --no-install vitest run --project workflow-screen testing/integration/ui/workflow-key-ownership.test.tsx',
    'npx --no-install vitest run --config testing/e2e/vitest.e2e.config.ts testing/e2e/scenarios/gate-over-draft.test.ts testing/e2e/scenarios/plan-card-over-draft.test.ts testing/e2e/scenarios/recovery-menu-command.test.ts',
    'npm run build',
    'npm run invariants',
    'npm run skills:check',
  ],
  tasks: PLAN_CARD_PLAN.tasks.map((task) => ({ ...task, protectedOperations: null })),
});

const planCardLongGateProjection: WorkflowFixtureProjection = {
  ...planCardProjection,
  scenarioId: scenarioId('workflow-plan-card-long-gate'),
  review: {
    filePath: 'testing/visual/fixtures/workflow/plan-card/plan.md',
    source: formatPlanMarkdown(LONG_GATE_PLAN, []),
    planJson: `${JSON.stringify(LONG_GATE_PLAN, null, 2)}\n`,
    confirms: [],
  },
};

// The plan card over a plan.md taller than its pane, so the pane counts what is left and names the
// keys that move it.
const reviewLongProjection: WorkflowFixtureProjection = {
  ...planCardLongGateProjection,
  scenarioId: scenarioId('workflow-review-long'),
  sidebarVisible: false,
};

// The same plan under the stop options, which take the keys that scroll the document.
const stopSheetPlanLongProjection: WorkflowFixtureProjection = {
  ...reviewLongProjection,
  scenarioId: scenarioId('workflow-stop-sheet-plan-long'),
};

const planCompiledProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-plan-compiled'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  events: [
    { type: 'workflow_started', ts: FIXED_TS, phase: 'planning', feature: WORKFLOW_FEATURE },
    {
      type: 'planner_status',
      ts: FIXED_TS + 100,
      phase: 'planning',
      status: 'running',
      tool: 'claude-code',
      model: BASE_PLANNER.model,
      call: 'plan',
    },
    compiledPlanEvent(FIXED_TS + 200, 'visual-plan', {
      summary: PLAN_CARD_PLAN.summary,
      briefs: PLAN_CARD_PLAN.tasks.length,
      criteria: PLAN_CARD_PLAN.criteria.length,
      changed: false,
    }),
  ],
};

const REVISED_CARD_PLAN = {
  ...PLAN_CARD_PLAN,
  summary: 'Print a greeting for the supplied name and show the flag in CLI help.',
};
const revisedPlanEvent = compiledPlanEvent(FIXED_TS + 425, 'visual-plan', {
  summary: REVISED_CARD_PLAN.summary,
  briefs: REVISED_CARD_PLAN.tasks.length,
  criteria: REVISED_CARD_PLAN.criteria.length,
  changed: true,
});

const planChangedProjection: WorkflowFixtureProjection = {
  ...planCompiledProjection,
  scenarioId: scenarioId('workflow-plan-changed'),
  events: [
    ...planCompiledProjection.events,
    {
      type: 'user_message',
      ts: FIXED_TS + 400,
      phase: 'reviewing-plan',
      text: 'Include the greeting flag in CLI help.',
    },
    revisedPlanEvent,
  ],
};

const planCardEditedProjection: WorkflowFixtureProjection = {
  ...planCompiledProjection,
  scenarioId: scenarioId('workflow-plan-card-edited'),
  inputMode: 'review',
  events: [
    ...planCompiledProjection.events,
    planCardTasksPlanned(FIXED_TS + 250),
    { type: 'plan_card_opened', ts: FIXED_TS + 300, phase: 'reviewing-plan' },
    {
      type: 'plan_regenerated',
      ts: FIXED_TS + 400,
      phase: 'reviewing-plan',
      comment: '(edited plan.json)',
    },
    { ...revisedPlanEvent, phase: 'reviewing-plan', summary: PLAN_CARD_PLAN.summary },
    planCardTasksPlanned(FIXED_TS + 450),
    { type: 'plan_card_opened', ts: FIXED_TS + 500, phase: 'reviewing-plan' },
  ],
  reviewArtifact: 'plan',
  ...(planCardProjection.review !== undefined && { review: planCardProjection.review }),
};

const questionProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_QUESTION_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  events: [
    {
      type: 'workflow_started',
      ts: FIXED_TS,
      phase: 'planning',
      feature: WORKFLOW_FEATURE,
    },
    {
      type: 'planner_status',
      ts: FIXED_TS + 10,
      phase: 'planning',
      status: 'running',
      tool: 'claude-code',
      model: BASE_PLANNER.model,
      call: 'plan',
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 100,
      phase: 'planning',
      role: 'planner',
      content: 'plain',
      messageStart: true,
      text: 'Questions before the plan · round 1 of 2',
    },
  ],
  question: {
    prompt: WORKFLOW_FIXTURE_TEXT.question,
    answer: WORKFLOW_FIXTURE_TEXT.questionAnswer,
    questions: [
      {
        id: 'review-seat',
        type: 'choice',
        text: WORKFLOW_FIXTURE_TEXT.question,
        options: [
          'Reviewer/planner seat (review-only tool, per existing split-review design)',
          'Implementer seat reviewing its own diff slices',
        ],
        default: 'Reviewer/planner seat (review-only tool, per existing split-review design)',
      },
      {
        id: 'review-slice',
        type: 'choice',
        text: 'What should a ‘slice’ be when one Task Brief changes several files, including shared types and their callers?',
        options: [
          'One slice per changed file',
          'One slice per Task Brief/task',
          'Size-bounded chunks of the diff, keeping each function with its callers where possible. Include the original Task Brief, the surrounding unchanged lines, and validation results with every chunk so the reviewer can judge the change independently. If a function exceeds the limit, split it at a statement boundary and carry its signature into the next chunk. Keep Unicode paths such as src/レビュー.ts intact. Report findings against original file and line numbers, then merge duplicates before the final review.',
        ],
        default: 'One slice per changed file',
      },
      {
        id: 'review-location',
        type: 'choice',
        text: "Where should sliced review live so users can inspect a local diff and reuse the same review behavior in a workflow's final review step?",
        options: [
          'New option on the existing review CLI command',
          'New standalone CLI command',
          "Change to the workflow's final-review step",
          'All of the above, sharing one core',
        ],
        default: 'New option on the existing review CLI command',
      },
    ],
  },
};

const questionOverflowProjection: WorkflowFixtureProjection = {
  ...questionProjection,
  scenarioId: scenarioId('workflow-question-overflow'),
  questionPreview: 'overflow-back',
};

const questionDefaultProjection: WorkflowFixtureProjection = {
  ...questionProjection,
  scenarioId: scenarioId('workflow-question-default'),
  question: {
    prompt: 'Type your answer…',
    answer: '',
    questions: [
      {
        id: 'case',
        type: 'input',
        text: 'Which small words stay lower case?',
        default: 'a, an, and, or, nor',
      },
    ],
  },
};

const questionInputProjection: WorkflowFixtureProjection = {
  ...questionProjection,
  scenarioId: scenarioId('workflow-question-input'),
  questionPreview: 'write',
  question: {
    prompt: 'Type your answer…',
    answer: 'Review the current diff',
    questions: [
      {
        id: 'target',
        type: 'input',
        text: 'Which file or module do you want refactored?',
        default: 'src/features/workflow',
      },
      {
        id: 'goal',
        type: 'choice',
        text: 'What is the refactor goal?',
        options: ['Simplify/reduce complexity', 'Fix a specific bug', 'Just general cleanup'],
        default: 'Just general cleanup',
      },
    ],
  },
};

const plannerReplyProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-planner-reply'),
  feature: 'Refactor my code',
  inputMode: 'question',
  sidebarVisible: false,
  events: [
    { type: 'workflow_started', ts: FIXED_TS, phase: 'planning', feature: 'Refactor my code' },
    {
      type: 'planner_text',
      ts: FIXED_TS + 100,
      phase: 'planning',
      role: 'planner',
      content: 'plain',
      text: 'Which module should change? Tell me what is wrong or what behavior you want to improve.',
    },
  ],
  question: { prompt: 'Reply to the planner…', answer: 'Refactor src/auth.ts.', questions: [] },
};

// The flat numbered blob the planner prompt consumes. It is the qa pairs below joined, so only
// the pairs are content; the join is exempted from the string bound.
const ANSWERED_QUESTIONS_TEXT =
  '1. What should be refactored? Give a file/module/feature name or area of the codebase.\nI want you to first review the changes and then after review make tasks of fixes for implementer\n\n2. What kind of refactor?\nSimplify/clean up existing code';

const answeredQuestionsProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-question-answered'),
  feature: 'Refactor my code',
  inputMode: 'normal',
  sidebarVisible: false,
  events: [
    { type: 'workflow_started', ts: FIXED_TS, phase: 'planning', feature: 'Refactor my code' },
    {
      type: 'planner_text',
      ts: FIXED_TS + 100,
      phase: 'planning',
      role: 'planner',
      content: 'plain',
      text: 'Questions before the plan · round 1 of 2',
    },
    {
      type: 'user_message',
      ts: FIXED_TS + 200,
      phase: 'planning',
      text: ANSWERED_QUESTIONS_TEXT,
      qa: [
        {
          question:
            'What should be refactored? Give a file/module/feature name or area of the codebase.',
          answer:
            'I want you to first review the changes and then after review make tasks of fixes for implementer',
        },
        { question: 'What kind of refactor?', answer: 'Simplify/clean up existing code' },
      ],
    },
  ],
};

const repliedQuestionsProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-question-replied'),
  feature: 'Refactor the session module',
  inputMode: 'normal',
  sidebarVisible: false,
  events: [
    {
      type: 'workflow_started',
      ts: FIXED_TS,
      phase: 'planning',
      feature: 'Refactor the session module',
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 100,
      phase: 'planning',
      role: 'planner',
      content: 'plain',
      text: 'Questions before the plan · round 1 of 2',
    },
    {
      type: 'user_message',
      ts: FIXED_TS + 300,
      phase: 'planning',
      text: 'Change src/session.ts and keep the public API.',
      questions: [
        {
          id: 'module',
          type: 'choice',
          text: 'Which module should change?',
          options: ['src/auth.ts', 'src/session.ts'],
          default: 'src/auth.ts',
        },
        { id: 'api', type: 'confirm', text: 'Keep the public API?', default: true },
      ],
    },
    {
      type: 'planner_status',
      ts: FIXED_TS + 400,
      phase: 'planning',
      status: 'running',
      tool: 'claude-code',
      model: BASE_PLANNER.model,
      call: 'plan',
    },
  ],
};

const UNANSWERED_ROUND: ClarificationQuestion[] = [
  {
    id: 'module',
    type: 'choice',
    text: 'Which module should change?',
    options: ['src/auth.ts', 'src/session.ts'],
    default: 'src/auth.ts',
  },
  { id: 'api', type: 'confirm', text: 'Keep the public API?', default: true },
];

const unansweredQuestionsProjection: WorkflowFixtureProjection = {
  ...questionProjection,
  scenarioId: scenarioId('workflow-question-unanswered'),
  questionPreview: 'closed',
  events: [
    ...questionProjection.events,
    {
      type: 'planner_questions_asked',
      ts: FIXED_TS + 200,
      phase: 'planning',
      questions: UNANSWERED_ROUND,
    },
  ],
  question: { prompt: 'Type your answer…', answer: '', questions: UNANSWERED_ROUND },
};

const consultQuestionProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-consult-answer-default'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  events: [
    { type: 'workflow_started', ts: FIXED_TS, phase: 'implementing', feature: WORKFLOW_FEATURE },
    {
      type: 'task_started',
      ts: FIXED_TS + 100,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      title: 'Choose the store',
      action: 'modify',
      index: 0,
      total: 1,
      file: 'src/store.ts',
    },
    {
      type: 'runner_call_started',
      ts: FIXED_TS + 35_000,
      phase: 'escalating',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      callId: 'visual-consult-call-001',
      role: 'planner',
      backendKind: 'cli',
      runnerName: 'claude-code',
      model: BASE_PLANNER.model,
      axes: seatAxisWords(BASE_PLANNER),
      attempt: 1,
      sequence: 0,
    },
    {
      type: 'runner_call_completed',
      ts: FIXED_TS + 38_000,
      phase: 'escalating',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      callId: 'visual-consult-call-001',
      role: 'planner',
      backendKind: 'cli',
      runnerName: 'claude-code',
      model: BASE_PLANNER.model,
      axes: seatAxisWords(BASE_PLANNER),
      attempt: 1,
      sequence: 1,
      durationMs: 3_000,
      startedAt: FIXED_TS + 35_000,
      endedAt: FIXED_TS + 38_000,
      status: 'completed',
      error: null,
      partial: false,

      nativeSessionId: null,
    },
    {
      type: 'consult_answered',
      ts: FIXED_TS + 38_100,
      phase: 'escalating',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      reason: 'failed',
      action: 'ask-user',
      diagnosis: 'Only the operator knows the deployment.',
      newTaskIds: null,
    },
  ],
  question: {
    prompt: 'Reply to the planner…',
    answer: '',
    questions: [{ id: 'consult-store', type: 'input', text: 'Which store?', default: 'memory' }],
  },
};

const consultGuardQuestionProjection: WorkflowFixtureProjection = {
  ...consultQuestionProjection,
  scenarioId: scenarioId('workflow-consult-guard-question'),
  inputMode: 'question',
  events: [
    ...consultQuestionProjection.events.filter((event) => event.type !== 'consult_answered'),
    {
      type: 'consult_answered',
      ts: FIXED_TS + 38_100,
      phase: 'escalating',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      reason: 'failed',
      action: 'rewrite-task',
      diagnosis: 'The brief misses the fallback criterion.',
      newTaskIds: null,
      revision: 2,
    },
  ],
  question: {
    prompt: 'Reply to the planner…',
    answer: '',
    questions: [
      {
        id: 'ask-user',
        type: 'choice',
        text: 'SPLITBRIEF asked the planner to fix T901, but the rewritten brief changes its criteria: adds C4 (“Fit output in 60 columns”). How should T901 proceed?',
        options: [
          'Keep the original criteria and checks. Fix the implementation.',
          'Keep the original brief. Identify the exact blocker before editing.',
        ],
        default: 'Keep the original criteria and checks. Fix the implementation.',
      },
    ],
  },
};

const failureProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_FAILURE_ID,
  get atRest() {
    return stoppedFixtureRoute(
      'failure',
      makeWorkflowState({
        feature: WORKFLOW_FEATURE,
        phase: 'implementing',
        tasks: [
          makeTask({
            id: WORKFLOW_FIXTURE_TASK_ID,
            title: WORKFLOW_FIXTURE_TEXT.implementationTask,
            status: 'in_progress',
          }),
        ],
        lastFailure: {
          at: new Date(FIXED_TS + 800).toISOString(),
          message: WORKFLOW_FIXTURE_TEXT.failure,
          step: { kind: 'brief', taskId: WORKFLOW_FIXTURE_TASK_ID, attempt: 0 },
        },
      }),
      this.events,
    );
  },
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  events: [
    {
      type: 'workflow_started',
      ts: FIXED_TS,
      phase: 'implementing',
      feature: WORKFLOW_FEATURE,
    },
    {
      type: 'task_started',
      ts: FIXED_TS + 100,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      title: WORKFLOW_FIXTURE_TEXT.implementationTask,
      index: 0,
      total: 1,
      file: WORKFLOW_FIXTURE_REVIEW_FILE,
      action: 'modify',
      tool: 'ollama',
      model: FIXED_RUNNER_MODEL,
    },
    {
      type: 'runner_call_started',
      ts: FIXED_TS + 200,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      callId: FIXED_CALL_ID,
      role: 'implementer',
      backendKind: 'api',
      runnerName: FIXED_RUNNER_NAME,
      model: FIXED_RUNNER_MODEL,
      axes: seatAxisWords(BASE_IMPLEMENTER),
      attempt: 1,
      sequence: 0,
    },
    {
      type: 'runner_call_error',
      ts: FIXED_TS + 700,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      callId: FIXED_CALL_ID,
      role: 'implementer',
      backendKind: 'api',
      runnerName: FIXED_RUNNER_NAME,
      model: FIXED_RUNNER_MODEL,
      axes: seatAxisWords(BASE_IMPLEMENTER),
      attempt: 1,
      sequence: 1,
      status: 'failed',
      error: { code: 'synthetic-failure', message: WORKFLOW_FIXTURE_TEXT.failure },
      partial: false,
      startedAt: FIXED_TS + 200,
      endedAt: FIXED_TS + 700,
      durationMs: 500,

      nativeSessionId: null,
    },
    {
      type: 'error',
      ts: FIXED_TS + 800,
      phase: 'implementing',
      message: WORKFLOW_FIXTURE_TEXT.failure,
    },
    {
      type: 'workflow_cancelled',
      ts: FIXED_TS + 900,
      phase: 'implementing',
    },
  ],
};

/** The fallback a seat declares in config: a seat that cannot work moves to it. */
const SEAT_FALLBACK = {
  tool: 'opencode',
  model: 'opencode-go/deepseek-v4.1-flash',
  variant: 'max',
} as const;

/** Ollama's words at its limit, in the shape that names its reset as a clock. */
const OLLAMA_LIMIT_WORDS = 'quota exhausted · resets 5pm';

/**
 * The BUILD seat out of quota on the brief's first attempt, as the engine halts it. Five tools were
 * detected: more than the three the text prompt names, so the panel's own height is proved to
 * follow its action rows and not the offer. The ready fallback leads, then the detection order.
 * Built when the capture reads it, because the tool's clock resolves against the capture's own
 * clock and zone.
 */
function usageLimitRecoveryIssue(
  overrides: Readonly<
    Partial<Pick<SeatDownRecoveryOptions, 'runner' | 'seatSwap' | 'seatSwitches'>>
  > = {},
): RecoveryIssue {
  const config = visualConfig();
  const resetAt = parseUsageLimitReset(OLLAMA_LIMIT_WORDS);
  const classification: SeatFailureClassification =
    resetAt === null ? { class: 'account', cause: 'quota' } : { class: 'rate-limited', resetAt };
  return buildSeatDownIssue({
    id: 'rec_visual_usage_limit',
    seat: 'build',
    runner: { ...config.implementer, fallback: SEAT_FALLBACK },
    classification,
    words: OLLAMA_LIMIT_WORDS,
    task: HALTED_TASK,
    phase: 'implementing',
    attempts: 1,
    selectedImplementerProfile: 'local-fixture',
    seatSwap: {
      seat: 'build',
      currentTool: '',
      from: { tool: 'ollama', model: BASE_IMPLEMENTER.model },
      fallback: SEAT_FALLBACK,
      detectedTools: ['opencode', 'claude-code', 'codex', 'kilo-code', 'cursor'].map((tool) => ({
        tool,
        ready: true,
      })),
    },
    createdAt: new Date(FIXED_TS).toISOString(),
    ...overrides,
  });
}

const AGY_BUILD_SEAT = {
  kind: 'cli',
  tool: 'antigravity',
  model: 'gemini-3.8-flash-high',
} as const;
/** The isolation halts are raised only on a CLI implementer's tool calls. */
const AGY_CREW: VisualConfigOverrides = { implementer: AGY_BUILD_SEAT };

const HALTED_TASK = makeTask({
  id: WORKFLOW_FIXTURE_TASK_ID,
  title: WORKFLOW_FIXTURE_TEXT.implementationTask,
  suggestedFiles: [WORKFLOW_FIXTURE_REVIEW_FILE],
  status: 'in_progress',
});

/**
 * When a resumed run's saved state says it started. Left to the state factory, it is the wall clock
 * the module loaded at: later than the capture clock, and different on every capture.
 */
const RESUMED_RUN_STARTED_AT = new Date(FIXED_TS).toISOString();

/** The run the engine saves at a halt: the brief still in flight, at the phase the halt was raised in. */
function haltedResumeState(issue: RecoveryIssue, task: Task = HALTED_TASK): WorkflowState {
  return makeHaltedState(
    makeImplState([task], { feature: WORKFLOW_FEATURE, startedAt: RESUMED_RUN_STARTED_AT }),
    issue,
  );
}

/** The start of the brief a saved halt names, logged before the rows of the halt. */
function haltedBriefStart(state: WorkflowState, implementer: RunnerConfig): EngineEvent[] {
  return publishedEvents(FIXED_TS + 50, (bus) => publishHaltedBriefStart(bus, state, implementer));
}

const USAGE_LIMIT_RECOVERY_FIXTURE = {
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  config: { implementer: { ...BASE_IMPLEMENTER, fallback: SEAT_FALLBACK } },
} as const;

const usageLimitRecoveryProjection: WorkflowFixtureProjection = {
  ...USAGE_LIMIT_RECOVERY_FIXTURE,
  scenarioId: WORKFLOW_RECOVERY_USAGE_LIMIT_ID,
  get events() {
    const issue = usageLimitRecoveryIssue();
    return [
      ...haltedBriefStart(
        haltedResumeState(issue),
        USAGE_LIMIT_RECOVERY_FIXTURE.config.implementer,
      ),
      ...publishedEvents(FIXED_TS + 100, (bus) =>
        publishError({
          bus,
          phase: issue.phase,
          message: runnerHaltRow(
            issue,
            getRunnerCatalogDisplayName(visualConfig().implementer),
            OLLAMA_LIMIT_WORDS,
          ),
          resetAt: issue.resetAt,
        }),
      ),
    ];
  },
  get resumeState() {
    return haltedResumeState(usageLimitRecoveryIssue());
  },
};

const SIGNED_OUT_BUILD = { kind: 'cli', tool: 'claude-code' } as const;
const BUILD_SIGN_OUT_WORDS = 'Not logged in.';

function buildRetrySignedOutIssue(): RecoveryIssue {
  return buildSeatDownIssue({
    id: 'rec_visual_build_retry_signed_out',
    seat: 'build',
    runner: SIGNED_OUT_BUILD,
    classification: { class: 'account', cause: 'auth' },
    words: BUILD_SIGN_OUT_WORDS,
    task: HALTED_TASK,
    phase: 'escalating',
    attempts: 2,
    seatSwap: {
      seat: 'build',
      currentTool: 'claude-code',
      detectedTools: [{ tool: 'codex', ready: true }],
    },
    createdAt: new Date(FIXED_TS).toISOString(),
  });
}

const buildRetrySignedOutProjection: WorkflowFixtureProjection = {
  ...USAGE_LIMIT_RECOVERY_FIXTURE,
  scenarioId: scenarioId('workflow-recovery-build-retry-signed-out'),
  config: { implementer: SIGNED_OUT_BUILD },
  get events() {
    const issue = buildRetrySignedOutIssue();
    return [
      ...haltedBriefStart(haltedResumeState(issue), SIGNED_OUT_BUILD),
      ...publishedEvents(FIXED_TS + 100, (bus) =>
        publishError({
          bus,
          phase: issue.phase,
          message: runnerHaltRow(
            issue,
            getRunnerCatalogDisplayName(SIGNED_OUT_BUILD),
            BUILD_SIGN_OUT_WORDS,
          ),
        }),
      ),
    ];
  },
  get resumeState() {
    return haltedResumeState(buildRetrySignedOutIssue());
  },
};

const buildRetryApprovalDenied = buildApprovalDeniedRecoveryIssue({
  id: 'rec_visual_build_retry_approval_denied',
  task: HALTED_TASK,
  phase: 'escalating',
  deniedFiles: ['package.json'],
  denialReason: 'Keep the existing dependencies',
  createdAt: new Date(FIXED_TS).toISOString(),
});

const buildRetryApprovalDeniedProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-build-retry-approval-denied'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  events: haltedBriefStart(haltedResumeState(buildRetryApprovalDenied), BASE_IMPLEMENTER),
  resumeState: haltedResumeState(buildRetryApprovalDenied),
};

const OPENCODE_BALANCE_SEAT = {
  kind: 'cli',
  tool: 'opencode',
  model: 'deepseek/deepseek-flash',
} as const;
const BALANCE_WORDS = 'provider.quota: Insufficient Balance';

function balanceSpentRecoveryIssue(): RecoveryIssue {
  return buildSeatDownIssue({
    id: 'rec_visual_balance_spent',
    seat: 'build',
    runner: OPENCODE_BALANCE_SEAT,
    classification: { class: 'account', cause: 'balance' },
    words: BALANCE_WORDS,
    task: HALTED_TASK,
    phase: 'implementing',
    attempts: 1,
    selectedImplementerProfile: 'default',
    seatSwap: {
      seat: 'build',
      currentTool: 'opencode',
      detectedTools: [{ tool: 'claude-code', ready: true }],
    },
    createdAt: new Date(FIXED_TS).toISOString(),
  });
}

const balanceSpentRecoveryProjection: WorkflowFixtureProjection = {
  ...USAGE_LIMIT_RECOVERY_FIXTURE,
  scenarioId: scenarioId('workflow-recovery-balance-spent'),
  config: { implementer: OPENCODE_BALANCE_SEAT },
  get events() {
    const issue = balanceSpentRecoveryIssue();
    return [
      ...haltedBriefStart(haltedResumeState(issue), OPENCODE_BALANCE_SEAT),
      ...publishedEvents(FIXED_TS + 100, (bus) =>
        publishError({
          bus,
          phase: issue.phase,
          message: runnerHaltRow(
            issue,
            getRunnerCatalogDisplayName(OPENCODE_BALANCE_SEAT),
            BALANCE_WORDS,
          ),
        }),
      ),
    ];
  },
  get resumeState() {
    return haltedResumeState(balanceSpentRecoveryIssue());
  },
};

const CURSOR_REFUSAL_SEAT = {
  kind: 'cli',
  tool: 'cursor',
  model: 'claude-haiku-5-5-thinking-high',
} as const;

function cursorRefusalRecoveryIssue(): RecoveryIssue {
  return buildSeatDownIssue({
    id: 'rec_visual_cursor_refusal',
    seat: 'build',
    runner: CURSOR_REFUSAL_SEAT,
    classification: { class: 'account', cause: 'access' },
    words: CURSOR_MODEL_REFUSAL,
    task: HALTED_TASK,
    phase: 'implementing',
    attempts: 1,
    selectedImplementerProfile: 'default',
    seatSwap: {
      seat: 'build',
      currentTool: 'cursor',
      detectedTools: [
        { tool: 'claude-code', ready: true, readinessAgeMs: 600_001 },
        { tool: 'opencode', ready: false, readinessState: 'unauthenticated' },
        { tool: 'codex' },
      ],
    },
    createdAt: new Date(FIXED_TS).toISOString(),
  });
}

const cursorRefusalRecoveryProjection: WorkflowFixtureProjection = {
  ...USAGE_LIMIT_RECOVERY_FIXTURE,
  scenarioId: scenarioId('workflow-recovery-cursor-refusal'),
  config: { implementer: CURSOR_REFUSAL_SEAT },
  get events() {
    const issue = cursorRefusalRecoveryIssue();
    return [
      ...haltedBriefStart(haltedResumeState(issue), CURSOR_REFUSAL_SEAT),
      ...publishedEvents(FIXED_TS + 100, (bus) =>
        publishError({
          bus,
          phase: issue.phase,
          message: runnerHaltRow(
            issue,
            getRunnerCatalogDisplayName(CURSOR_REFUSAL_SEAT),
            CURSOR_MODEL_REFUSAL,
          ),
        }),
      ),
    ];
  },
  get resumeState() {
    return haltedResumeState(cursorRefusalRecoveryIssue());
  },
};

const OPENCODE_ROUTE_SEAT = {
  kind: 'cli',
  tool: 'opencode',
  model: 'ollama-cloud/deepseek-v4.1-flash',
} as const;
const NO_ROUTE_WORDS = 'provider.no-route: Model unavailable: ollama-cloud/deepseek-v4.1-flash';

type ModelRefusalRouteAuth = NonNullable<SeatSwapContext['routeAuth']>;

/** A BUILD model refusal through the builder the halt uses, read against a route credential state. */
function modelRefusalRecoveryIssue(routeAuth: ModelRefusalRouteAuth): RecoveryIssue {
  return buildMissingModelRecoveryIssue({
    id: `rec_visual_model_${routeAuth.kind}`,
    task: HALTED_TASK,
    phase: 'implementing',
    runner: OPENCODE_ROUTE_SEAT,
    toolMessage: NO_ROUTE_WORDS,
    attempts: 1,
    selectedImplementerProfile: 'default',
    seatSwap: {
      seat: 'build',
      currentTool: 'opencode',
      currentModel: OPENCODE_ROUTE_SEAT.model,
      detectedTools: [
        { tool: 'opencode', ready: true },
        { tool: 'claude-code', ready: true },
      ],
      routeAuth,
    },
    createdAt: new Date(FIXED_TS).toISOString(),
  });
}

function modelRefusalProjection(
  id: string,
  routeAuth: ModelRefusalRouteAuth,
): WorkflowFixtureProjection {
  return {
    ...USAGE_LIMIT_RECOVERY_FIXTURE,
    scenarioId: scenarioId(id),
    config: { implementer: OPENCODE_ROUTE_SEAT },
    get events() {
      const issue = modelRefusalRecoveryIssue(routeAuth);
      return [
        ...haltedBriefStart(haltedResumeState(issue), OPENCODE_ROUTE_SEAT),
        ...publishedEvents(FIXED_TS + 100, (bus) =>
          publishError({
            bus,
            phase: issue.phase,
            message: runnerDefectRow(
              issue,
              getRunnerCatalogDisplayName(OPENCODE_ROUTE_SEAT),
              NO_ROUTE_WORDS,
            ),
          }),
        ),
      ];
    },
    get resumeState() {
      return haltedResumeState(modelRefusalRecoveryIssue(routeAuth));
    },
  };
}

const ROUTE_SIGNED_OUT_AUTH: ModelRefusalRouteAuth = {
  kind: 'needs-sign-in',
  tool: 'opencode',
  provider: 'ollama-cloud',
};
const MODEL_NOT_LISTED_AUTH: ModelRefusalRouteAuth = { kind: 'configured', source: 'api' };
const MODEL_REFUSED_AUTH: ModelRefusalRouteAuth = { kind: 'unknown', reason: 'exit-failure' };

/** A REVIEW model refusal on a signed-in route, on a machine whose only tool is the seat's own. */
function reviewModelRefusalRecoveryIssue(): RecoveryIssue {
  const err = error('runner-call-failed', 'Planner review call failed', {
    role: 'review',
    status: 'failed',
    error: { code: 'missing-model', message: NO_ROUTE_WORDS },
  });
  return buildPlannerCallFailedRecoveryIssue({
    id: 'rec_visual_review_model_not_listed',
    diagnosis: diagnosePlannerCallFailure({
      seat: 'review',
      err,
      label: 'Final review failed',
      runner: OPENCODE_ROUTE_SEAT,
    }),
    seat: 'review',
    phase: 'final-review',
    runner: OPENCODE_ROUTE_SEAT,
    seatSwap: {
      seat: 'review',
      currentTool: 'opencode',
      currentModel: OPENCODE_ROUTE_SEAT.model,
      detectedTools: [{ tool: 'opencode', ready: true }],
      routeAuth: MODEL_NOT_LISTED_AUTH,
    },
    createdAt: new Date(FIXED_TS).toISOString(),
  });
}

const reviewModelRefusalProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-review-model-not-listed'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  config: { reviewer: OPENCODE_ROUTE_SEAT },
  get events() {
    const issue = reviewModelRefusalRecoveryIssue();
    return publishedEvents(FIXED_TS + 100, (bus) =>
      publishError({
        bus,
        phase: issue.phase,
        message: runnerDefectRow(
          issue,
          getRunnerCatalogDisplayName(OPENCODE_ROUTE_SEAT),
          NO_ROUTE_WORDS,
        ),
      }),
    );
  },
  get resumeState() {
    return makeImplState([{ ...HALTED_TASK, status: 'done' }], {
      feature: WORKFLOW_FEATURE,
      startedAt: RESUMED_RUN_STARTED_AT,
      phase: 'final-review',
      pendingRecovery: reviewModelRefusalRecoveryIssue(),
    });
  },
};

const stopSheetRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-stop-sheet-recovery'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  get events() {
    return usageLimitRecoveryProjection.events;
  },
  get resumeState() {
    return haltedResumeState(usageLimitRecoveryIssue());
  },
};

const FIXTURE_TYPECHECK_ERROR =
  "src/features/workflow/display/activity.ts(42,18): error TS2339: Property 'stop' does not exist on type 'Projection'.";

/**
 * Each attempt fails on one typecheck error. The planner's consult answers after each one, and
 * the last guided attempt changes nothing and says why.
 */
const retryExhaustedRecoveryIssue = buildRetryExhaustedRecoveryIssue({
  id: 'rec_visual_retry_exhausted',
  task: HALTED_TASK,
  phase: 'escalating',
  validationSummary: FIXTURE_TYPECHECK_ERROR,
  attempts: 5,
  allowRetryOverride: true,
  selectedImplementerProfile: 'default',
  handBack:
    'activity.ts reads projection.stop, but Projection has no stop field. I did not know its type, so I changed nothing.',
  createdAt: new Date(FIXED_TS).toISOString(),
});

const unansweredQuestionRecoveryIssue = buildRetryExhaustedRecoveryIssue({
  id: 'rec_visual_unanswered_question',
  task: HALTED_TASK,
  phase: 'escalating',
  question:
    'Projection has no stop field. Should activity.ts read the stop from the run record instead, or should Projection gain a stop field?',
  validationSummary: FIXTURE_TYPECHECK_ERROR,
  attempts: 3,
  allowRetryOverride: true,
  selectedImplementerProfile: 'default',
  createdAt: new Date(FIXED_TS).toISOString(),
});

/** The planner asked the user which field to read, gave no default, and nobody answered. */
const unansweredQuestionRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-unanswered-question'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  events: haltedBriefStart(haltedResumeState(unansweredQuestionRecoveryIssue), AGY_BUILD_SEAT),
  config: AGY_CREW,
  resumeState: haltedResumeState(unansweredQuestionRecoveryIssue),
};

/** A question long enough to wrap past the summary a short panel keeps. */
const LONG_QUESTION =
  'Projection has no stop field. The run record holds the stop, but three other screens read Projection, the tests pin its shape, and the brief names only activity.ts. Should activity.ts read the stop from the run record, or should Projection gain a stop field and all three screens move with it in this brief?';

const LONG_PLANNER_REASON = `The type test needs a decision on what alpha exports. ${'word '.repeat(70)}alpha-reason-end`;

const longQuestionRecoveryIssue = buildRetryExhaustedRecoveryIssue({
  id: 'rec_visual_long_question',
  task: HALTED_TASK,
  phase: 'escalating',
  question: LONG_QUESTION,
  validationSummary: FIXTURE_TYPECHECK_ERROR,
  attempts: 3,
  allowRetryOverride: true,
  selectedImplementerProfile: 'default',
  createdAt: new Date(FIXED_TS).toISOString(),
});

const longQuestionRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-long-question'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  events: haltedBriefStart(haltedResumeState(longQuestionRecoveryIssue), AGY_BUILD_SEAT),
  config: AGY_CREW,
  resumeState: haltedResumeState(longQuestionRecoveryIssue),
};

const OPEN_QUOTE_ERROR = `cannot find module ./foo and the build stopped ${'with more words here '.repeat(4).trimEnd()}`;

const maskedQuestionRecoveryIssue = buildRetryExhaustedRecoveryIssue({
  id: 'rec_visual_masked_question',
  task: HALTED_TASK,
  phase: 'escalating',
  question:
    'Deploy needs Authorization: Bearer abcDEF123456789012345 on every call. Should activity.ts read it from the environment, or wait for the owner?',
  validationSummary: FIXTURE_TYPECHECK_ERROR,
  attempts: 3,
  allowRetryOverride: true,
  selectedImplementerProfile: 'default',
  createdAt: new Date(FIXED_TS).toISOString(),
});

/** A question that quotes a header whose value must stay masked when the question wraps. */
const maskedQuestionRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-masked-question'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  events: haltedBriefStart(haltedResumeState(maskedQuestionRecoveryIssue), AGY_BUILD_SEAT),
  config: AGY_CREW,
  resumeState: haltedResumeState(maskedQuestionRecoveryIssue),
};

const openQuoteQuestionRecoveryIssue = buildRetryExhaustedRecoveryIssue({
  id: 'rec_visual_open_quote',
  task: HALTED_TASK,
  phase: 'escalating',
  question:
    'The docs say password: "x for the build. Should activity.ts read it from the environment?',
  validationSummary: OPEN_QUOTE_ERROR,
  attempts: 3,
  allowRetryOverride: true,
  selectedImplementerProfile: 'default',
  createdAt: new Date(FIXED_TS).toISOString(),
});

/** A question with an open quote above a long error. */
const openQuoteQuestionRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-open-quote'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  events: haltedBriefStart(haltedResumeState(openQuoteQuestionRecoveryIssue), AGY_BUILD_SEAT),
  config: AGY_CREW,
  resumeState: haltedResumeState(openQuoteQuestionRecoveryIssue),
};

const openQuoteTitleRecoveryIssue = buildRetryExhaustedRecoveryIssue({
  id: 'rec_visual_open_quote_title',
  task: { ...HALTED_TASK, title: 'Rotate password: "x and the token store' },
  phase: 'escalating',
  question: 'Should activity.ts read the new value from the environment?',
  validationSummary: OPEN_QUOTE_ERROR,
  attempts: 3,
  allowRetryOverride: true,
  selectedImplementerProfile: 'default',
  createdAt: new Date(FIXED_TS).toISOString(),
});

/** A task title with an open quote above the question. */
const openQuoteTitleRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-open-quote-title'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  events: haltedBriefStart(haltedResumeState(openQuoteTitleRecoveryIssue), AGY_BUILD_SEAT),
  config: AGY_CREW,
  resumeState: haltedResumeState(openQuoteTitleRecoveryIssue),
};

const cannotRecoveryIssue = buildRetryExhaustedRecoveryIssue({
  id: 'rec_visual_cannot',
  task: HALTED_TASK,
  phase: 'escalating',
  cannot:
    'Projection is generated from the run record schema, and the brief may not change that schema, so no edit of activity.ts can add the stop field.',
  cannotNext: 'skip-brief',
  validationSummary: FIXTURE_TYPECHECK_ERROR,
  attempts: 3,
  allowRetryOverride: true,
  selectedImplementerProfile: 'default',
  createdAt: new Date(FIXED_TS).toISOString(),
});

/** The planner answered that the brief cannot be done, and why. */
const cannotRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-cannot'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  events: haltedBriefStart(haltedResumeState(cannotRecoveryIssue), AGY_BUILD_SEAT),
  config: AGY_CREW,
  resumeState: haltedResumeState(cannotRecoveryIssue),
};

const retryExhaustedRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_RECOVERY_RETRY_EXHAUSTED_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  events: haltedBriefStart(haltedResumeState(retryExhaustedRecoveryIssue), AGY_BUILD_SEAT),
  config: AGY_CREW,
  resumeState: haltedResumeState(retryExhaustedRecoveryIssue),
};

/**
 * The halt of a run in the checkout, opened after its project folder moved. The screen's own
 * recovery driver refuses Skip task and names the folder the run started in.
 */
const movedProjectSkipProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-moved-project-skip'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  events: haltedBriefStart(haltedResumeState(retryExhaustedRecoveryIssue), BASE_IMPLEMENTER),
  config: { workflow: { isolation: 'none' } },
  resumeState: {
    ...haltedResumeState(retryExhaustedRecoveryIssue),
    workspace: {
      kind: 'checkout',
      path: MOVED_PROJECT_STARTED_IN,
      base: { snapshotId: 'baseline', head: null },
    },
  },
};

/** The brief after a skipped one waits on it: its halt offers Skip task and End run, no correction. */
const DEPENDENT_TASK = makeTask({
  id: WORKFLOW_FIXTURE_TASK_ID_2,
  title: 'Register the bounded fixture projection',
  suggestedFiles: [WORKFLOW_FIXTURE_SECOND_FILE],
  dependsOn: [WORKFLOW_FIXTURE_TASK_ID],
});
const SKIPPED_DEPENDENCY: Task = { ...HALTED_TASK, status: 'skipped' };

const steerRefusedRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-steer-refused'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  events: [],
  resumeState: makeHaltedState(
    makeImplState([SKIPPED_DEPENDENCY, DEPENDENT_TASK], {
      feature: WORKFLOW_FEATURE,
      startedAt: RESUMED_RUN_STARTED_AT,
      currentTaskIndex: 1,
    }),
    buildDependencyBlockedRecoveryIssue({
      id: 'rec_visual_dependency_blocked_open',
      task: DEPENDENT_TASK,
      blockedByTasks: [SKIPPED_DEPENDENCY],
      createdAt: new Date(FIXED_TS).toISOString(),
    }),
  ),
};

const commandImageRefusedProjection: WorkflowFixtureProjection = {
  ...implementationProjection,
  scenarioId: scenarioId('workflow-command-image-refused'),
};

/** A halt with four actions, the longest menu a short terminal has to fit. */
const shortRecoveryProjection: WorkflowFixtureProjection = {
  ...retryExhaustedRecoveryProjection,
  scenarioId: scenarioId('workflow-recovery-short'),
  resumeState: haltedResumeState(
    buildRetryExhaustedRecoveryIssue({
      id: 'rec_visual_short',
      task: HALTED_TASK,
      phase: 'escalating',
      validationSummary: FIXTURE_TYPECHECK_ERROR,
      attempts: 5,
      allowRetryOverride: true,
      question: 'Which field holds the stop?',
      selectedImplementerProfile: 'default',
      createdAt: new Date(FIXED_TS).toISOString(),
    }),
  ),
};

/** The retry-exhausted halt on a brief whose files are many and long. */
const MANY_FILES_TASK = makeTask({
  id: WORKFLOW_FIXTURE_TASK_ID,
  title: WORKFLOW_FIXTURE_TEXT.implementationTask,
  status: 'in_progress',
  suggestedFiles: [
    'src/features/workflow/display/activity.ts',
    'src/features/workflow/display/projection/stop-projection.ts',
    'src/features/workflow/display/projection/stop-projection.test.ts',
    'src/features/workflow/conversation-rows/row-format/activity-row.ts',
    'src/features/workflow/conversation-rows/row-format/activity-row.test.ts',
  ],
});

const manyFilesRecoveryIssue = buildRetryExhaustedRecoveryIssue({
  id: 'rec_visual_many_files',
  task: MANY_FILES_TASK,
  phase: 'escalating',
  validationSummary: FIXTURE_TYPECHECK_ERROR,
  attempts: 5,
  allowRetryOverride: true,
  selectedImplementerProfile: 'default',
  handBack:
    'activity.ts reads projection.stop, but Projection has no stop field. I did not know its type, so I changed nothing.',
  createdAt: new Date(FIXED_TS).toISOString(),
});

const manyFilesRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-many-files'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  events: haltedBriefStart(
    haltedResumeState(manyFilesRecoveryIssue, MANY_FILES_TASK),
    AGY_BUILD_SEAT,
  ),
  config: AGY_CREW,
  resumeState: haltedResumeState(manyFilesRecoveryIssue, MANY_FILES_TASK),
};

const reviewFailedRecoveryIssue = buildReviewFailedRecoveryIssue({
  id: 'rec_visual_review_failed',
  blocking: 4,
  phase: 'complete',
  acceptAsIs: true,
  createdAt: new Date(FIXED_TS).toISOString(),
});

/** The final review still failed once its repair cycles ran out; every brief had landed. */
const reviewFailedRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_RECOVERY_REVIEW_FAILED_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  events: [],
  config: AGY_CREW,
  resumeState: makeImplState([{ ...HALTED_TASK, status: 'done' }], {
    feature: WORKFLOW_FEATURE,
    startedAt: RESUMED_RUN_STARTED_AT,
    phase: 'complete',
    reviewStatus: 'failed',
    workspace: {
      kind: 'checkout',
      path: VISUAL_FIXTURE_PROJECT_DIR,
      base: { snapshotId: 'visual-base', head: null },
    },
    pendingRecovery: reviewFailedRecoveryIssue,
  }),
};

const reviewFixQuestionProjection: WorkflowFixtureProjection = {
  ...reviewFailedRecoveryProjection,
  scenarioId: scenarioId('workflow-review-fix-question'),
  resumeState: makeImplState([{ ...HALTED_TASK, status: 'done' }], {
    phase: 'complete',
    feature: WORKFLOW_FEATURE,
    reviewStatus: 'failed',
    workspace: {
      kind: 'worktree',
      path: VISUAL_FIXTURE_PROJECT_DIR,
      base: { snapshotId: 'visual-base', head: null },
    },
    fixCycles: { used: 3, briefed: 3, notes: [] },
    pendingRecovery: buildReviewFailedRecoveryIssue({
      blocking: 1,
      phase: 'complete',
      acceptAsIs: true,
      fixRound: {
        spent: 3,
        work: { fixTasks: [{ ...makeTaskSpec(), findingIds: ['F4'] }], ask: null, rejected: [] },
      },
      details: [
        'Patch: 2 files, +8 −3',
        'F4: Retry drops the original error.',
        'C1 (fail): Keep the original error.',
      ],
      createdAt: new Date(FIXED_TS).toISOString(),
    }),
  }),
};

const contextWindowRecoveryProjection: WorkflowFixtureProjection = {
  ...reviewFailedRecoveryProjection,
  scenarioId: scenarioId('workflow-recovery-context-window'),
  config: {
    ...AGY_CREW,
    reviewer: {
      kind: 'api',
      provider: 'ollama',
      model: 'qwen3-coder-30b',
      apiBase: 'http://127.0.0.1:11434/v1',
      contextLength: 32_768,
    },
  },
  resumeState: makeImplState([{ ...HALTED_TASK, status: 'done' }], {
    feature: WORKFLOW_FEATURE,
    startedAt: RESUMED_RUN_STARTED_AT,
    phase: 'final-review',
    pendingRecovery: buildReviewFailedRecoveryIssue({
      id: 'rec_visual_context_window',
      phase: 'final-review',
      createdAt: new Date(FIXED_TS).toISOString(),
      failure: {
        kind: 'insufficient-context',
        diagnostic: {
          code: 'insufficient-context',
          seat: 'review',
          cause: 'input-budget',
          missingSections: [],
          requiredTokens: 412_096,
          availableTokens: 32_768,
        },
      },
    }),
  }),
};

/** The same halt after REVIEW moved to None: no seat reviews again, so the row reads Continue. */
const reviewFailedReviewNoneProjection: WorkflowFixtureProjection = {
  ...reviewFailedRecoveryProjection,
  scenarioId: scenarioId('workflow-recovery-review-failed-review-none'),
  config: { reviewer: 'none' },
};

/** The same halt answered with Review again and a note: the reviewer judges again with the note. */
const reviewFixAgainProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-review-fix-again'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  get events(): EngineEvent[] {
    return [
      ...everyBriefPassed(),
      ...publishedEvents(FIXED_TS + 1_000, (bus) => {
        const issue = reviewFailedRecoveryIssue;
        const halt = { bus, phase: 'complete', issue, action: 'revise' } as const;
        publishError({ bus, phase: issue.phase, message: issue.message });
        publishRecoveryPrompted(
          { bus, phase: issue.phase },
          { projectDir: VISUAL_FIXTURE_PROJECT_DIR, sessionId: VISUAL_WORKFLOW_SESSION_ID },
          issue,
          {
            kind: 'review',
            cycle: 0,
          },
        );
        publishRecoveryActionSelected(halt);
        bus.publish({
          type: 'user_message',
          ts: FIXED_TS,
          phase: 'complete',
          text: 'Keep the cache key stable across restarts and deploys · F2 is right.',
        });
        publishRecoveryResolved({ ...halt, phase: 'final-review', outcome: 'continued' });
      }),
    ];
  },
};

/** The final review left six criteria unverified, as in a real run: nothing for the planner to fix. */
const reviewUnverifiedRecoveryProjection: WorkflowFixtureProjection = {
  ...reviewFailedRecoveryProjection,
  scenarioId: scenarioId('workflow-recovery-review-unverified'),
  resumeState: makeImplState([{ ...HALTED_TASK, status: 'done' }], {
    feature: WORKFLOW_FEATURE,
    startedAt: RESUMED_RUN_STARTED_AT,
    phase: 'complete',
    reviewStatus: 'failed',
    workspace: {
      kind: 'checkout',
      path: VISUAL_FIXTURE_PROJECT_DIR,
      base: { snapshotId: 'visual-base', head: null },
    },
    pendingRecovery: buildReviewFailedRecoveryIssue({
      id: 'rec_visual_review_unverified',
      unverified: 6,
      cannot: 'No fix brief can verify these criteria: each one needs a person to try the app.',
      details: ['Unverified criteria: C1, C2, C3, C4, C5, C6'],
      phase: 'complete',
      acceptAsIs: true,
      createdAt: new Date(FIXED_TS).toISOString(),
    }),
  }),
};

/**
 * The final review left its two render criteria unverified on a REVIEW seat that cannot see images,
 * and the planner answered that it cannot fix that: the halt points at the review seat.
 */
const reviewNoImagesRecoveryProjection: WorkflowFixtureProjection = {
  ...reviewFailedRecoveryProjection,
  scenarioId: scenarioId('workflow-recovery-review-no-image'),
  config: {
    ...AGY_CREW,
    reviewer: { kind: 'cli', tool: 'antigravity', model: 'gemini-3.8-flash-high' },
  },
  resumeState: makeImplState([{ ...HALTED_TASK, status: 'done' }], {
    feature: WORKFLOW_FEATURE,
    startedAt: RESUMED_RUN_STARTED_AT,
    phase: 'complete',
    reviewStatus: 'failed',
    workspace: {
      kind: 'checkout',
      path: VISUAL_FIXTURE_PROJECT_DIR,
      base: { snapshotId: 'visual-base', head: null },
    },
    pendingRecovery: buildReviewFailedRecoveryIssue({
      id: 'rec_visual_review_no_images',
      blocking: 0,
      unverified: 2,
      reviewSeatNoImages: true,
      cannot: 'No fix brief can make a seat that cannot see images judge the renders.',
      details: ['Unverified criteria: C2, C3'],
      phase: 'complete',
      acceptAsIs: true,
      createdAt: new Date(FIXED_TS).toISOString(),
    }),
  }),
};

const REVIEW_QUESTION = {
  question: 'Should the cache key include the locale, or stay the same for every locale?',
  whyOnlyUserCanAnswer: 'The plan does not say whether cached pages differ by locale.',
};

/** The final review asked a question in a run that could not reach you: it waits for an answer. */
const reviewQuestionRecoveryProjection: WorkflowFixtureProjection = {
  ...reviewFailedRecoveryProjection,
  scenarioId: scenarioId('workflow-recovery-review-question'),
  resumeState: makeImplState([{ ...HALTED_TASK, status: 'done' }], {
    feature: WORKFLOW_FEATURE,
    startedAt: RESUMED_RUN_STARTED_AT,
    phase: 'complete',
    reviewStatus: 'failed',
    workspace: {
      kind: 'checkout',
      path: VISUAL_FIXTURE_PROJECT_DIR,
      base: { snapshotId: 'visual-base', head: null },
    },
    pendingTriage: { inputs: [], question: REVIEW_QUESTION },
    pendingRecovery: buildReviewFailedRecoveryIssue({
      id: 'rec_visual_review_question',
      blocking: 1,
      phase: 'complete',
      question: REVIEW_QUESTION.question,
      acceptAsIs: true,
      createdAt: new Date(FIXED_TS).toISOString(),
    }),
  }),
};

const reviewRedCheckRecoveryIssue = buildReviewFailedRecoveryIssue({
  id: 'rec_visual_review_red_check',
  blocking: 1,
  noProgress: redChecksOf([RED_CHECK_INPUT]).map((check) => check.id),
  cannot: 'The two specs pin the old signup rules; the plan does not say which rule is right.',
  details: redChecksOf([RED_CHECK_INPUT]).map(redCheckLine),
  phase: 'complete',
  acceptAsIs: true,
  scope: 'final',
  createdAt: new Date(FIXED_TS).toISOString(),
});

/**
 * The final review fails on a red reviewer check that the planner cannot fix: the halt names the
 * check and offers Accept as is.
 */
const reviewRedCheckRecoveryProjection: WorkflowFixtureProjection = {
  ...reviewFailedRecoveryProjection,
  scenarioId: scenarioId('workflow-recovery-review-red-check'),
  resumeState: makeImplState([{ ...HALTED_TASK, status: 'done' }], {
    feature: WORKFLOW_FEATURE,
    startedAt: RESUMED_RUN_STARTED_AT,
    phase: 'complete',
    reviewStatus: 'failed',
    workspace: {
      kind: 'checkout',
      path: VISUAL_FIXTURE_PROJECT_DIR,
      base: { snapshotId: 'visual-base', head: null },
    },
    pendingTriage: { inputs: [RED_CHECK_INPUT], plannerConsult: true },
    pendingRecovery: reviewRedCheckRecoveryIssue,
  }),
};

/**
 * A scheduled task review whose fix cycle left the same blockers, and the planner said it cannot
 * fix them: it names its brief, them and the planner's reason.
 */
const taskReviewNoProgressRecoveryProjection: WorkflowFixtureProjection = {
  ...reviewFailedRecoveryProjection,
  scenarioId: scenarioId('workflow-recovery-task-review-no-progress'),
  resumeState: makeImplState(
    [
      { ...HALTED_TASK, status: 'done' },
      makeTask({
        id: WORKFLOW_FIXTURE_FIX_TASK_ID,
        title: WORKFLOW_FIXTURE_TEXT.reviewFixTask,
        suggestedFiles: [WORKFLOW_FIXTURE_SECOND_FILE],
        status: 'done',
      }),
    ],
    {
      feature: WORKFLOW_FEATURE,
      startedAt: RESUMED_RUN_STARTED_AT,
      phase: 'implementing',
      workspace: {
        kind: 'checkout',
        path: VISUAL_FIXTURE_PROJECT_DIR,
        base: { snapshotId: 'visual-base', head: null },
      },
      pendingRecovery: buildReviewFailedRecoveryIssue({
        id: 'rec_visual_task_review_no_progress',
        blocking: 1,
        noProgress: ['F1'],
        fixCycle: 2,
        cannot: LONG_PLANNER_REASON,
        phase: 'implementing',
        scope: 'task',
        afterTaskId: WORKFLOW_FIXTURE_FIX_TASK_ID,
        createdAt: new Date(FIXED_TS).toISOString(),
      }),
    },
  ),
};

function finalReviewHaltState(checks: readonly UnrunnableCheck[]): WorkflowState {
  return makeImplState([{ ...HALTED_TASK, status: 'done' }], {
    feature: WORKFLOW_FEATURE,
    startedAt: RESUMED_RUN_STARTED_AT,
    phase: 'final-review',
    workspace: {
      kind: 'checkout',
      path: VISUAL_FIXTURE_PROJECT_DIR,
      base: { snapshotId: 'visual-base', head: null },
    },
    pendingRecovery: buildRequiredChecksUnrunnableRecoveryIssue({
      id: 'rec_visual_checks_unrunnable',
      phase: 'final-review',
      checks,
      createdAt: new Date(FIXED_TS).toISOString(),
    }),
  });
}

/** A check of the final review runs a test script that calls a program not installed. */
const checksMissingProgramRecoveryProjection: WorkflowFixtureProjection = {
  ...reviewFailedRecoveryProjection,
  scenarioId: scenarioId('workflow-recovery-checks-missing-program'),
  resumeState: finalReviewHaltState([
    { checkId: 'K1', output: 'sh: mocha: command not found', missingProgram: true },
  ]),
};

/** The final review's required render check cannot run because no render command is set. */
const checksUnrunnableRecoveryProjection: WorkflowFixtureProjection = {
  ...reviewFailedRecoveryProjection,
  scenarioId: scenarioId('workflow-recovery-checks-unrunnable'),
  resumeState: finalReviewHaltState([{ checkId: 'K2', output: 'validation.render is not set' }]),
};

/** The same halt after REVIEW moved to None: a run in place has no Apply stage. */
const reviewNoneInPlaceRecoveryProjection: WorkflowFixtureProjection = {
  ...checksUnrunnableRecoveryProjection,
  scenarioId: scenarioId('workflow-recovery-review-none-in-place'),
  config: { reviewer: 'none' },
};

const applyConflictIssue = buildApplyConflictRecoveryIssue({
  conflicts: [
    { path: 'src/cli.js', kind: 'mode' },
    { path: 'docs/readme.md', kind: 'symlink' },
  ],
  workspacePath: '.splitbrief/worktrees/visual/workspace',
  createdAt: new Date(FIXED_TS).toISOString(),
});

const applyConflictState = makeImplState([{ ...HALTED_TASK, status: 'done' }], {
  feature: WORKFLOW_FEATURE,
  startedAt: RESUMED_RUN_STARTED_AT,
  phase: 'complete',
  reviewStatus: 'passed',
  workspace: {
    kind: 'worktree',
    path: '.splitbrief/worktrees/visual/workspace',
    base: { snapshotId: 'visual-base', head: null },
  },
  pendingRecovery: applyConflictIssue,
});

/**
 * A run continued onto its Apply halt: the review passed, so the rail marks Apply and not the
 * review, as the same run at rest does. It was built on another crew than the one saved today, so
 * the header names the crew that built it while the halt waits.
 */
const applyConflictRecoveryProjection: WorkflowFixtureProjection = {
  ...reviewFailedRecoveryProjection,
  scenarioId: scenarioId('workflow-recovery-apply-conflict'),
  resumeState: applyConflictState,
  continuedFrom: makeRunRecord({
    ref: { projectDir: VISUAL_FIXTURE_PROJECT_DIR, sessionId: VISUAL_WORKFLOW_SESSION_ID },
    feature: WORKFLOW_FEATURE,
    startedAt: RESUMED_RUN_STARTED_AT,
    hydration: { kind: 'loaded', state: applyConflictState },
    status: {
      kind: 'open',
      stop: { kind: 'waiting-for-you', on: { kind: 'halt', issue: applyConflictIssue } },
      resumeAt: { kind: 'apply' },
    },
    summary: makeSummary({
      feature: WORKFLOW_FEATURE,
      plannerTool: 'claude-code',
      plannerModel: 'opus',
      implementerTool: 'claude-code',
      implementerModel: 'haiku',
    }),
  }),
};

// A seat reviewed this run, Apply sent it back to its checks, and REVIEW moved to None at rest: the
// next pass runs no review, so the window before its first event names Apply.
const resumingApplyState = transition(
  makeImplState([{ ...HALTED_TASK, status: 'done' }], {
    feature: WORKFLOW_FEATURE,
    startedAt: RESUMED_RUN_STARTED_AT,
    phase: 'complete',
    reviewStatus: 'passed',
    workspace: {
      kind: 'worktree',
      path: '.splitbrief/worktrees/visual/workspace',
      base: { snapshotId: 'visual-base', head: null },
    },
  }),
  {
    type: 'APPLY_RECHECK_START',
    merged: [{ path: WORKFLOW_FIXTURE_REVIEW_FILE, checkoutHunks: '@@ -5 +5 @@\n-five\n+FIVE\n' }],
  },
);

const resumingApplyReviewNoneProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-resuming-apply-review-none'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  config: { reviewer: 'none' },
  get events(): EngineEvent[] {
    return [
      ...everyBriefPassed(FIXTURE_TASKS_PLANNED.tasks.slice(0, 1), [baseRunPass('implementing')]),
      finalReviewStarted(FIXED_TS + 390, BASE_PLANNER),
      finalReviewCompleted({
        ts: FIXED_TS + 400,
        duration: 12_000,
        verdict: 'pass',
        seat: BASE_PLANNER,
      }),
      { type: 'workflow_complete', ts: FIXED_TS + 450, phase: 'complete', review: 'passed' },
    ];
  },
  eventsAreLastPass: true,
  resumeState: resumingApplyState,
  continuedFrom: makeRunRecord({
    ref: { projectDir: VISUAL_FIXTURE_PROJECT_DIR, sessionId: VISUAL_WORKFLOW_SESSION_ID },
    feature: WORKFLOW_FEATURE,
    startedAt: RESUMED_RUN_STARTED_AT,
    hydration: { kind: 'loaded', state: resumingApplyState },
    status: deriveRunStatus({ state: resumingApplyState, liveness: 'not-alive', reviewNone: true }),
  }),
};

/** The same Apply halt with a sentence typed as the answer: refused, and back in the composer. */
const applyConflictSentenceProjection: WorkflowFixtureProjection = {
  ...applyConflictRecoveryProjection,
  scenarioId: scenarioId('workflow-recovery-apply-conflict-sentence'),
};

const resumedApplyPartialIssue = buildApplyPartialRecoveryIssue({
  backupId: 'visual-apply',
  backupDir: '.splitbrief/apply-backups/visual-apply',
  createdAt: new Date(FIXED_TS).toISOString(),
  written: [WORKFLOW_FIXTURE_REVIEW_FILE],
  files: [WORKFLOW_FIXTURE_REVIEW_FILE, WORKFLOW_FIXTURE_SECOND_FILE],
  failedFile: WORKFLOW_FIXTURE_SECOND_FILE,
  cause: 'EACCES: permission denied',
});

/**
 * A run that passed its review continues into Apply, and Apply stops part way. The run logs its
 * resume in `complete`, then the halt, as a live run logs them; the rail keeps the passed review.
 */
const resumedApplyPartialRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-resumed-apply-partial'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  config: AGY_CREW,
  resumeState: makeImplState([{ ...HALTED_TASK, status: 'done' }], {
    feature: WORKFLOW_FEATURE,
    startedAt: RESUMED_RUN_STARTED_AT,
    phase: 'complete',
    reviewStatus: 'passed',
    workspace: {
      kind: 'worktree',
      path: '.splitbrief/worktrees/visual/workspace',
      base: { snapshotId: 'visual-base', head: null },
    },
  }),
  events: [],
  resumedRun: {
    get events(): EngineEvent[] {
      return publishedEvents(FIXED_TS, (bus) => {
        const phase = 'complete';
        bus.publish({ type: 'workflow_resumed', ts: FIXED_TS, phase });
        publishError({
          bus,
          phase,
          message: resumedApplyPartialIssue.message,
          safety: { category: 'recovery', code: 'apply_partial' },
        });
        publishRecoveryPrompted(
          { bus, phase },
          { projectDir: VISUAL_FIXTURE_PROJECT_DIR, sessionId: VISUAL_WORKFLOW_SESSION_ID },
          resumedApplyPartialIssue,
          { kind: 'apply' },
        );
      });
    },
    halt: resumedApplyPartialIssue,
  },
};

const reviewContextRecoveryProjection: WorkflowFixtureProjection = {
  ...reviewFailedRecoveryProjection,
  scenarioId: scenarioId('workflow-review-context-insufficient'),
  resumeState: makeImplState([{ ...HALTED_TASK, status: 'done' }], {
    feature: WORKFLOW_FEATURE,
    phase: 'final-review',
    pendingRecovery: buildReviewFailedRecoveryIssue({
      id: 'rec_visual_review_context',
      failure: {
        kind: 'insufficient-context',
        diagnostic: {
          code: 'insufficient-context',
          seat: 'review',
          cause: 'input-budget',
          missingSections: [],
        },
      },
      createdAt: new Date(FIXED_TS).toISOString(),
    }),
  }),
};

const reviewCallFailedRecoveryProjection: WorkflowFixtureProjection = {
  ...reviewFailedRecoveryProjection,
  scenarioId: scenarioId('workflow-review-call-failed'),
  resumeState: makeImplState([{ ...HALTED_TASK, status: 'done' }], {
    feature: WORKFLOW_FEATURE,
    phase: 'final-review',
    pendingRecovery: buildReviewFailedRecoveryIssue({
      id: 'rec_visual_review_call_failed',
      failure: { kind: 'call-failed', code: 'timeout', message: 'Review call timed out.' },
      createdAt: new Date(FIXED_TS).toISOString(),
    }),
  }),
};

/** A scheduled task review whose call failed: the halt names the brief's review, not the final one. */
const taskReviewCallFailedRecoveryProjection: WorkflowFixtureProjection = {
  ...reviewFailedRecoveryProjection,
  scenarioId: scenarioId('workflow-task-review-call-failed'),
  resumeState: makeImplState([{ ...HALTED_TASK, status: 'done' }], {
    feature: WORKFLOW_FEATURE,
    phase: 'implementing',
    pendingRecovery: buildReviewFailedRecoveryIssue({
      id: 'rec_visual_task_review_call_failed',
      phase: 'implementing',
      scope: 'task',
      afterTaskId: WORKFLOW_FIXTURE_TASK_ID,
      failure: {
        kind: 'call-failed',
        code: 'exit-1',
        message: `Review ${WORKFLOW_FIXTURE_TASK_ID} failed: node exited with code 1: reviewer crashed`,
      },
      createdAt: new Date(FIXED_TS).toISOString(),
    }),
  }),
};

/**
 * The halt `buildLeftIsolationRecoveryIssue` writes when agy wrote outside the workspace from its
 * worktree: the evidence rides in the message, and another ready tool is on offer for the seat.
 */
const leftIsolationRecoveryIssue: RecoveryIssue = buildLeftIsolationRecoveryIssue({
  id: 'rec_visual_left_isolation',
  task: HALTED_TASK,
  runner: AGY_BUILD_SEAT,
  toolMessage: LEFT_ISOLATION_WRITE,
  attempts: 1,
  selectedImplementerProfile: 'default',
  seatSwap: {
    seat: 'build',
    currentTool: 'antigravity',
    detectedTools: [{ tool: 'codex', ready: true }],
  },
  createdAt: new Date(FIXED_TS).toISOString(),
});

const leftIsolationInPlaceRecoveryIssue = buildLeftIsolationRecoveryIssue({
  id: 'rec_visual_left_isolation_in_place',
  task: HALTED_TASK,
  runner: AGY_BUILD_SEAT,
  toolMessage: LEFT_ISOLATION_WRITE,
  attempts: 1,
  inPlace: { revertedDir: `.splitbrief/sessions/${VISUAL_WORKFLOW_SESSION_ID}/reverted` },
  seatSwap: {
    seat: 'build',
    currentTool: 'antigravity',
    detectedTools: [{ tool: 'codex', ready: true }],
  },
  createdAt: new Date(FIXED_TS).toISOString(),
});

const leftIsolationRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_RECOVERY_LEFT_ISOLATION_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  events: haltedBriefStart(haltedResumeState(leftIsolationRecoveryIssue), AGY_BUILD_SEAT),
  config: AGY_CREW,
  resumeState: haltedResumeState(leftIsolationRecoveryIssue),
};

const leftIsolationInPlaceRecoveryProjection: WorkflowFixtureProjection = {
  ...leftIsolationRecoveryProjection,
  scenarioId: scenarioId('workflow-recovery-left-isolation-in-place'),
  config: { ...AGY_CREW, workflow: { isolation: 'none' } },
  resumeState: haltedResumeState(leftIsolationInPlaceRecoveryIssue),
};

/**
 * The halt `buildCheckoutChangedRecoveryIssue` writes when another session created a branch while
 * agy ran: the words name the repository, never the tool, because the audit cannot tell who made
 * the change.
 */
const checkoutChangedRecoveryIssue = buildCheckoutChangedRecoveryIssue({
  id: 'rec_visual_checkout_changed',
  task: HALTED_TASK,
  runner: AGY_BUILD_SEAT,
  toolMessage: 'branch fix/implementer-never-runs-gates',
  attempts: 1,
  createdAt: new Date(FIXED_TS).toISOString(),
});

const checkoutChangedRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_RECOVERY_CHECKOUT_CHANGED_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  events: haltedBriefStart(haltedResumeState(checkoutChangedRecoveryIssue), AGY_BUILD_SEAT),
  config: AGY_CREW,
  // A halt that names only a branch is stale on a run with no workspace, so the run keeps its
  // worktree, as the real run that raised it did.
  resumeState: {
    ...haltedResumeState(checkoutChangedRecoveryIssue),
    workspace: {
      kind: 'worktree',
      path: `.splitbrief/worktrees/${VISUAL_WORKFLOW_SESSION_ID}`,
      base: { snapshotId: 'visual-base', head: null },
    },
  },
};

/** The halt the local ladder raises when agy timed out on the brief's first two attempts. */
const repeatedTimeoutRecoveryIssue = buildRepeatedTimeoutRecoveryIssue({
  id: 'rec_visual_repeated_timeout',
  task: HALTED_TASK,
  runner: AGY_BUILD_SEAT,
  toolMessage: timedOutMessage(getRunnerCatalogDisplayName(AGY_BUILD_SEAT), 900_000),
  attempts: 2,
  createdAt: new Date(FIXED_TS).toISOString(),
});

const repeatedTimeoutRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-repeated-timeout'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  events: haltedBriefStart(haltedResumeState(repeatedTimeoutRecoveryIssue), AGY_BUILD_SEAT),
  config: AGY_CREW,
  resumeState: haltedResumeState(repeatedTimeoutRecoveryIssue),
};

const agyName = getRunnerCatalogDisplayName(AGY_BUILD_SEAT);

/** agy changed during the run, an update still in progress, and its new check found no tool. */
const runnerCheckFailedRecoveryIssue = buildRunnerCheckFailedRecoveryIssue({
  id: 'rec_visual_runner_check_failed',
  task: HALTED_TASK,
  runner: AGY_BUILD_SEAT,
  toolMessage: `${agyName} is not installed. Install ${agyName}, then run \`splitbrief doctor\` again.`,
  attempts: 1,
  createdAt: new Date(FIXED_TS).toISOString(),
});

const runnerCheckFailedRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-runner-check-failed'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  events: haltedBriefStart(haltedResumeState(runnerCheckFailedRecoveryIssue), AGY_BUILD_SEAT),
  config: AGY_CREW,
  resumeState: haltedResumeState(runnerCheckFailedRecoveryIssue),
};

/** agy passed its new check, then changed again before the call started. */
const runnerCheckFailedDriftRecoveryIssue = buildRunnerCheckFailedRecoveryIssue({
  id: 'rec_visual_runner_check_failed_drift',
  task: HALTED_TASK,
  runner: AGY_BUILD_SEAT,
  toolMessage: `${executableChangedMessage(agyName)} Wait until the ${agyName} update is complete.`,
  attempts: 1,
  createdAt: new Date(FIXED_TS).toISOString(),
});

const runnerCheckFailedDriftRecoveryProjection: WorkflowFixtureProjection = {
  ...runnerCheckFailedRecoveryProjection,
  scenarioId: scenarioId('workflow-recovery-runner-check-failed-drift'),
  resumeState: haltedResumeState(runnerCheckFailedDriftRecoveryIssue),
};

/** The step a halt on the fixture brief resumes at. */
const briefStep: StepRef = { kind: 'brief', taskId: WORKFLOW_FIXTURE_TASK_ID, attempt: 0 };

const retriedBriefStart: EngineEventOf<'task_started'> = {
  type: 'task_started',
  ts: FIXED_TS,
  phase: 'implementing',
  taskId: WORKFLOW_FIXTURE_TASK_ID,
  title: WORKFLOW_FIXTURE_TEXT.implementationTask,
  index: 0,
  total: 3,
  file: WORKFLOW_FIXTURE_REVIEW_FILE,
  action: 'modify',
  tool: 'ollama',
  model: FIXED_RUNNER_MODEL,
};

/** The checkout halt, the Try again the person chose, and the reset and retry it made. */
function checkoutHaltRetried(bus: EventBus, prompted: boolean): void {
  const issue = checkoutChangedRecoveryIssue;
  const phase = 'implementing';
  const recovery = { bus, phase, issue, action: 'retry-same-worker' } as const;
  bus.publish(retriedBriefStart);
  publishError({ bus, phase, message: issue.message });
  if (prompted)
    publishRecoveryPrompted(
      { bus, phase },
      { projectDir: VISUAL_FIXTURE_PROJECT_DIR, sessionId: VISUAL_WORKFLOW_SESSION_ID },
      issue,
      briefStep,
    );
  publishRecoveryActionSelected(recovery);
  bus.publish({ type: 'task_reset', ts: FIXED_TS, phase, taskId: WORKFLOW_FIXTURE_TASK_ID });
  publishRecoveryResolved({
    ...recovery,
    outcome: 'retry-current-task',
    implementerProfile: 'default',
  });
  bus.publish(retriedBriefStart);
}

// The brief is on its second attempt: the halt, the Try again and the reset read as one error and
// one Recovery row above the retry.
const resolvedRetryRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-resolved-retry'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  get events(): EngineEvent[] {
    return [
      FIXTURE_TASKS_PLANNED,
      ...publishedEvents(FIXED_TS + 100, (bus) => checkoutHaltRetried(bus, true)),
    ];
  },
};

function allSkippedRecoveryRoute(
  id: string,
  events: readonly EngineEvent[],
  run: Pick<WorkflowState, 'phase' | 'workspace'> = { phase: 'implementing' },
): FixtureAtRestRoute {
  const tasks = events.flatMap((event) =>
    event.type === 'task_skipped'
      ? [makeTask({ id: event.taskId, title: event.title, status: 'skipped' })]
      : [],
  );
  return stoppedFixtureRoute(
    id,
    makeWorkflowState({
      ...run,
      feature: WORKFLOW_FEATURE,
      tasks,
      currentTaskIndex: tasks.length,
      closed: { as: 'ended', at: new Date(FIXED_TS).toISOString() },
    }),
    events,
    makeSummary({
      feature: WORKFLOW_FEATURE,
      totalTasks: tasks.length,
      completedByLocal: 0,
      skipped: tasks.length,
      changedFiles: [],
      plannerTool: BASE_PLANNER.tool,
      plannerModel: BASE_PLANNER.model,
      implementerTool: BASE_IMPLEMENTER.provider,
      implementerModel: BASE_IMPLEMENTER.model,
    }),
  );
}

const RESOLVED_SKIP_ID = scenarioId('workflow-recovery-resolved-skip');
const RESOLVED_SKIP_REF = {
  projectDir: VISUAL_FIXTURE_PROJECT_DIR,
  sessionId: `visual-${RESOLVED_SKIP_ID}`,
};
const RESTORED_SKIP_FILE = 'src/alpha.mjs';
const KEPT_SKIP_FILE = 'src/alpha-note.txt';
const RESOLVED_SKIP_BACKUP = join(
  revertedDir(RESOLVED_SKIP_REF),
  new Date(FIXED_TS + 100).toISOString().replace(/[:.]/g, '-'),
);
const RESOLVED_SKIP_RESTORE_WARNING = `Restored 1 change of the failing brief to its start: ${RESTORED_SKIP_FILE}. ${replacedFilesSavedIn(RESOLVED_SKIP_BACKUP)}. ${keptCheckoutPathsMessage([KEPT_SKIP_FILE])}`;

// Skip ends the run. The Recovery row precedes the restore warning and the close notice.
const resolvedSkipRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: RESOLVED_SKIP_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  config: { workflow: { isolation: 'none' } },
  get atRest() {
    return allSkippedRecoveryRoute(this.scenarioId, this.events, {
      phase: 'escalating',
      workspace: {
        kind: 'checkout',
        path: VISUAL_FIXTURE_PROJECT_DIR,
        base: { snapshotId: 'baseline', head: null },
      },
    });
  },
  get events(): EngineEvent[] {
    const suggestedFiles: Task['suggestedFiles'] = [RESTORED_SKIP_FILE, KEPT_SKIP_FILE];
    const brief = {
      ...retriedBriefStart,
      title: 'Add the alpha value',
      total: 1,
      action: 'create' as const,
      file: RESTORED_SKIP_FILE,
      files: suggestedFiles,
    };
    const issue = buildPlannerCallFailedRecoveryIssue({
      id: 'rec_visual_skip_consult_failed',
      diagnosis: {
        failure: 'call-failed',
        message: `${consultFailureLabel(brief.taskId)}: The planner process crashed.`,
      },
      task: { ...HALTED_TASK, title: brief.title, suggestedFiles: brief.files },
      phase: 'escalating',
      runner: BASE_PLANNER,
      details: consultHaltDetails(brief.taskId),
      createdAt: new Date(FIXED_TS).toISOString(),
    });
    return [
      {
        ...FIXTURE_TASKS_PLANNED,
        total: 1,
        tasks: [
          {
            id: brief.taskId,
            title: brief.title,
            index: 0,
            file: brief.file,
            action: brief.action,
          },
        ],
      },
      ...publishedEvents(FIXED_TS + 100, (bus) => {
        const { phase } = issue;
        const recovery = { bus, phase, issue, action: 'skip-current-task' } as const;
        bus.publish(brief);
        publishError({ bus, phase, message: issue.message });
        publishRecoveryPrompted({ bus, phase }, RESOLVED_SKIP_REF, issue, briefStep);
        publishRecoveryActionSelected(recovery);
        bus.publish({
          type: 'task_skipped',
          ts: FIXED_TS,
          phase,
          taskId: brief.taskId,
          title: brief.title,
          reason: issue.message,
        });
        publishRecoveryResolved({ ...recovery, outcome: 'skipped-current-task' });
        publishWarning({ bus, phase, message: RESOLVED_SKIP_RESTORE_WARNING });
        publishInfo({ bus, phase, message: ALL_BRIEFS_SKIPPED_NOTICE });
      }),
    ];
  },
};

// The person skipped the first brief, then took Skip task on the dependency halt of the second,
// which never started: the halt, the choice and its outcome read as one Recovery row under the
// second brief's skipped row.
const resolvedDependencySkipRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-resolved-dependency-skip'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  get atRest() {
    return allSkippedRecoveryRoute(this.scenarioId, this.events);
  },
  get events(): EngineEvent[] {
    const tasks = FIXTURE_TASKS_PLANNED.tasks.slice(0, 2);
    const [first, second] = tasks;
    if (first === undefined || second === undefined) throw new Error('Two fixture briefs expected');
    const brief = { ...retriedBriefStart, total: 2 };
    return [
      { ...FIXTURE_TASKS_PLANNED, total: 2, tasks },
      ...publishedEvents(FIXED_TS + 100, (bus) => {
        const phase = 'implementing';
        const checkout = checkoutChangedRecoveryIssue;
        const skipFirst = { bus, phase, issue: checkout, action: 'skip-current-task' } as const;
        bus.publish(brief);
        publishError({ bus, phase, message: checkout.message });
        publishRecoveryPrompted(
          { bus, phase },
          { projectDir: VISUAL_FIXTURE_PROJECT_DIR, sessionId: VISUAL_WORKFLOW_SESSION_ID },
          checkout,
          briefStep,
        );
        publishRecoveryActionSelected(skipFirst);
        bus.publish({
          type: 'task_skipped',
          ts: FIXED_TS,
          phase,
          taskId: first.id,
          title: first.title,
          reason: checkout.message,
        });
        publishRecoveryResolved({ ...skipFirst, outcome: 'skipped-current-task' });
        bus.publish({ type: 'workflow_resumed', ts: FIXED_TS, phase });
        const blocked = buildDependencyBlockedRecoveryIssue({
          id: 'rec_visual_dependency_blocked',
          task: makeTask({
            id: second.id,
            title: second.title,
            suggestedFiles: [second.file],
            dependsOn: [first.id],
          }),
          blockedByTasks: [{ ...HALTED_TASK, status: 'skipped' }],
          createdAt: new Date(FIXED_TS).toISOString(),
        });
        const skipSecond = { bus, phase, issue: blocked, action: 'skip-current-task' } as const;
        publishRecoveryPrompted(
          { bus, phase },
          { projectDir: VISUAL_FIXTURE_PROJECT_DIR, sessionId: VISUAL_WORKFLOW_SESSION_ID },
          blocked,
          {
            kind: 'brief',
            taskId: second.id,
            attempt: 0,
          },
        );
        publishRecoveryActionSelected(skipSecond);
        bus.publish({
          type: 'task_skipped',
          ts: FIXED_TS,
          phase,
          taskId: second.id,
          title: second.title,
          reason: blocked.message,
        });
        publishRecoveryResolved({ ...skipSecond, outcome: 'skipped-current-task' });
        publishInfo({ bus, phase, message: ALL_BRIEFS_SKIPPED_NOTICE });
      }),
    ];
  },
};

/**
 * Apply stopped part way and the person chose Re-run Apply. Apply settles the halt after the run
 * resumes, as a real run logs it; the transcript reads one Recovery row and no resume row.
 */
const resolvedApplyRetryRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-resolved-apply-retry'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  get events(): EngineEvent[] {
    const issue = buildApplyPartialRecoveryIssue({
      backupId: 'visual-apply',
      backupDir: '.splitbrief/apply-backups/visual-apply',
      createdAt: new Date(FIXED_TS).toISOString(),
      written: [WORKFLOW_FIXTURE_REVIEW_FILE],
      files: [WORKFLOW_FIXTURE_REVIEW_FILE, WORKFLOW_FIXTURE_SECOND_FILE],
      failedFile: WORKFLOW_FIXTURE_SECOND_FILE,
      cause: 'EACCES: permission denied',
    });
    return [
      ...everyBriefPassed(),
      finalReviewStarted(FIXED_TS + 1_000, BASE_PLANNER),
      finalReviewCompleted({
        ts: FIXED_TS + 8_000,
        duration: 7_000,
        verdict: 'pass',
        seat: BASE_PLANNER,
      }),
      { type: 'workflow_complete', ts: FIXED_TS + 8_000, phase: 'complete', review: 'passed' },
      ...publishedEvents(FIXED_TS + 9_000, (bus) => {
        const phase = 'complete';
        const recovery = { bus, phase, issue, action: 'retry-same-worker' } as const;
        publishError({
          bus,
          phase,
          message: issue.message,
          safety: { category: 'recovery', code: 'apply_partial' },
        });
        publishRecoveryPrompted(
          { bus, phase },
          { projectDir: VISUAL_FIXTURE_PROJECT_DIR, sessionId: VISUAL_WORKFLOW_SESSION_ID },
          issue,
          {
            kind: 'apply',
          },
        );
        publishRecoveryActionSelected(recovery);
        bus.publish({ type: 'workflow_resumed', ts: FIXED_TS, phase, inProcess: true });
        bus.publish({
          type: 'workflow_config',
          ts: FIXED_TS,
          phase,
          plannerTool: 'claude-code',
          implementerTool: 'ollama',
          implementerModel: FIXED_RUNNER_MODEL,
        });
        publishRecoveryResolved({ ...recovery, outcome: 'continued' });
      }),
    ];
  },
};

// The same Re-run Apply while it writes. The registry holds this process's Apply open.
const liveApplyingProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-live-applying'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  get events(): EngineEvent[] {
    return [...resolvedApplyRetryRecoveryProjection.events];
  },
};

const liveApplyingHomeQueuedProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-live-applying-home-queued'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  get events(): EngineEvent[] {
    return [...resolvedApplyRetryRecoveryProjection.events];
  },
};

// The retried brief passed and the next one runs: the halt belongs to the brief it stopped, so it
// stays in that brief's retained body beneath its completed heading.
const implementationAfterRetryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-implementation-after-retry'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  get events(): EngineEvent[] {
    return publishedEvents(FIXED_TS + 100, (bus) => {
      checkoutHaltRetried(bus, false);
      bus.publish(fixtureBriefPassed(FIXTURE_PLANNED_BRIEFS[0], FIXED_TS));
      bus.publish({
        ...retriedBriefStart,
        taskId: WORKFLOW_FIXTURE_TASK_ID_2,
        title: FIXTURE_PLANNED_BRIEFS[1].title,
        index: 1,
        file: WORKFLOW_FIXTURE_SECOND_FILE,
      });
    });
  },
};

/**
 * A plan packet the seat was never given: the halt the engine persists carries the cause, the
 * sections and the figures, and the panel shows only the first two. The run is still in planning,
 * so there is no brief to replay and the retry re-issues the seat's own step.
 */
const apiContextRecoveryIssue: RecoveryIssue = {
  id: 'rec_visual_api_context',
  reason: 'planner-call-failed',
  seat: 'plan',
  phase: 'planning',
  status: 'awaiting-user',
  files: [],
  affectedTaskIds: [],
  message: 'The planning seat was not given the context this call needs.',
  details: [
    "Missing: the brief's check results, the scope report",
    'Pick a plan seat with a larger context in /crew plan, then choose Try again.',
  ],
  facts: {
    apiContextCode: 'insufficient-context',
    apiContextSeat: 'plan',
    apiContextCause: 'missing-required',
    apiContextModel: 'qwen3-coder-30b',
    apiContextMissingSectionsJson: '["evidence.json","drift-report.json"]',
  },
  availableActions: ['retry-same-worker', 'end-run'],
  recommendedAction: 'retry-same-worker',
  createdAt: new Date(FIXED_TS).toISOString(),
};

const apiContextRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_API_CONTEXT_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  events: [],
  resumeState: makeWorkflowState({
    feature: WORKFLOW_FEATURE,
    startedAt: RESUMED_RUN_STARTED_AT,
    phase: 'planning',
    pendingRecovery: apiContextRecoveryIssue,
  }),
};

/** Quota diagnostics that name the fixture's reset time. */
const CLAUDE_LIMIT_WORDS = "You've hit your session limit · resets 5pm";
const CODEX_LIMIT_WORDS = "You've hit your usage limit. Try again at Jul 13th, 2026 5:00 PM.";

/** The seat the owner plans on; with no reviewer of its own, REVIEW follows it. */
const CODEX_PLAN_SEAT = { kind: 'cli', tool: 'codex', model: 'gpt-5-codex' } as const;
const CODEX_PLAN_CREW: VisualConfigOverrides = { planner: CODEX_PLAN_SEAT };

/** A planner-tier call that failed with the tool's words, as `requireCompletedCall` throws it. */
function plannerCallFailed(role: 'planner' | 'review' | 'escalation', words: string): unknown {
  return error('runner-call-failed', `Planner ${role} call failed`, {
    role,
    status: 'failed',
    error: { code: 'turn-failed', message: words },
  });
}

/** What the last readiness pass remembered for the halted seat: every tool here ready. */
function plannerSeatSwap(
  seat: 'plan' | 'review',
  currentTool: string,
  tools: readonly string[],
): SeatSwapContext {
  return { seat, currentTool, detectedTools: tools.map((tool) => ({ tool, ready: true })) };
}

/**
 * The plan seat out of quota mid-plan: the halt is about the seat, not a brief, and offers the
 * seat's other ready tools. Every surface that names the move names PLAN, never the build seat.
 */
function planSeatRecoveryIssue(): RecoveryIssue {
  const planner = visualConfig().planner;
  return buildPlannerCallFailedRecoveryIssue({
    id: 'rec_visual_plan_usage_limit',
    diagnosis: diagnosePlannerCallFailure({
      seat: 'plan',
      err: plannerCallFailed('planner', CLAUDE_LIMIT_WORDS),
      label: 'Planning failed',
      runner: planner,
    }),
    phase: 'planning',
    runner: { ...planner, fallback: SEAT_FALLBACK },
    seatSwap: plannerSeatSwap('plan', 'claude-code', ['claude-code', 'codex', 'opencode']),
    createdAt: new Date(FIXED_TS).toISOString(),
  });
}

/**
 * The inherited review out of quota on PLAN's tool: its switch gives REVIEW a separate seat.
 */
function reviewSeatRecoveryIssue(): RecoveryIssue {
  return buildPlannerCallFailedRecoveryIssue({
    id: 'rec_visual_review_usage_limit',
    diagnosis: diagnosePlannerCallFailure({
      seat: 'review',
      err: plannerCallFailed('review', CODEX_LIMIT_WORDS),
      label: 'Final review failed',
      runner: CODEX_PLAN_SEAT,
    }),
    seat: 'review',
    phase: 'final-review',
    runner: { ...CODEX_PLAN_SEAT, fallback: SEAT_FALLBACK },
    details: reviewSeatDetails(true),
    seatSwap: plannerSeatSwap('review', 'codex', ['codex', 'claude-code', 'opencode']),
    createdAt: new Date(FIXED_TS).toISOString(),
  });
}

/**
 * The planner out of quota on a brief's consult: the halt is the plan seat's, and it names the
 * brief, so taking the swap runs that consult again on the files the brief kept.
 */
function planConsultHaltIssue(): RecoveryIssue {
  const err = plannerCallFailed('escalation', CODEX_LIMIT_WORDS);
  return buildPlannerCallFailedRecoveryIssue({
    id: 'rec_visual_hint_usage_limit',
    diagnosis: diagnosePlannerCallFailure({
      seat: 'plan',
      err,
      label: consultFailureLabel(WORKFLOW_FIXTURE_TASK_ID),
      runner: CODEX_PLAN_SEAT,
    }),
    task: HALTED_TASK,
    phase: 'escalating',
    runner: CODEX_PLAN_SEAT,
    details: consultHaltDetails(WORKFLOW_FIXTURE_TASK_ID),
    seatSwap: plannerSeatSwap('plan', 'codex', ['codex', 'claude-code', 'opencode']),
    createdAt: new Date(FIXED_TS).toISOString(),
  });
}

/** A PLAN seat that ran out on Codex, and the only other tool it could move to. */
function planSwappedRecoveryIssue(): RecoveryIssue {
  return buildPlannerCallFailedRecoveryIssue({
    id: 'rec_visual_plan_swapped',
    diagnosis: diagnosePlannerCallFailure({
      seat: 'plan',
      err: plannerCallFailed('planner', CODEX_LIMIT_WORDS),
      label: 'Planning failed',
      runner: CODEX_PLAN_SEAT,
    }),
    phase: 'planning',
    runner: CODEX_PLAN_SEAT,
    seatSwap: plannerSeatSwap('plan', 'codex', ['codex', 'claude-code']),
    createdAt: new Date(FIXED_TS).toISOString(),
  });
}

/** The error row the engine publishes before it raises the halt. */
function haltErrorEvents(issue: RecoveryIssue, message = issue.message): EngineEvent[] {
  return publishedEvents(FIXED_TS + 100, (bus) =>
    publishError({ bus, phase: issue.phase, message, resetAt: issue.resetAt }),
  );
}

const signInRecoveryProjections = haltDiagnostics.map(
  ({ id, words }): WorkflowFixtureProjection => {
    const planner = { kind: 'shell', command: 'provider' } as const;
    const issue = buildSeatDownIssue({
      seat: 'plan',
      runner: planner,
      classification: { class: 'account', cause: 'auth' },
      words,
      phase: 'planning',
      createdAt: RESUMED_RUN_STARTED_AT,
    });
    return {
      scenarioId: scenarioId(`workflow-recovery-sign-in-${id}`),
      feature: WORKFLOW_FEATURE,
      inputMode: 'question',
      sidebarVisible: false,
      config: { planner },
      events: haltErrorEvents(
        issue,
        runnerHaltRow(issue, getRunnerCatalogDisplayName(planner), words),
      ),
      resumeState: makeWorkflowState({
        feature: WORKFLOW_FEATURE,
        startedAt: RESUMED_RUN_STARTED_AT,
        phase: 'planning',
        pendingRecovery: issue,
      }),
    };
  },
);

const planSeatRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_RECOVERY_PLAN_SEAT_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: true,
  get events() {
    return haltErrorEvents(planSeatRecoveryIssue());
  },
  get resumeState() {
    return makeWorkflowState({
      feature: WORKFLOW_FEATURE,
      startedAt: RESUMED_RUN_STARTED_AT,
      phase: 'planning',
      pendingRecovery: planSeatRecoveryIssue(),
    });
  },
};

/** The plan seat's call ran past the seat's `timeout`: the halt names the tool and the deadline. */
function planTimeoutRecoveryIssue(): RecoveryIssue {
  const planner = visualConfig().planner;
  const words = timedOutMessage(getRunnerCatalogDisplayName(planner), 4_000);
  return buildPlannerCallFailedRecoveryIssue({
    id: 'rec_visual_plan_timeout',
    diagnosis: diagnosePlannerCallFailure({
      seat: 'plan',
      err: error('runner-call-failed', `Claude runner call timeout: ${words}`, {
        status: 'timeout',
        error: { code: 'timeout', message: words },
      }),
      label: 'Planning failed',
      runner: planner,
    }),
    phase: 'planning',
    runner: planner,
    seatSwap: plannerSeatSwap('plan', 'claude-code', ['claude-code', 'codex', 'opencode']),
    createdAt: new Date(FIXED_TS).toISOString(),
  });
}

const planTimeoutRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-plan-timeout'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  get events() {
    return haltErrorEvents(planTimeoutRecoveryIssue());
  },
  get resumeState() {
    return makeWorkflowState({
      feature: WORKFLOW_FEATURE,
      startedAt: RESUMED_RUN_STARTED_AT,
      phase: 'planning',
      pendingRecovery: planTimeoutRecoveryIssue(),
    });
  },
};

const claudePlannerMutationProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-claude-planner-mutation'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  get events() {
    return haltErrorEvents(claudePlannerMutationIssue());
  },
  get resumeState() {
    return makeWorkflowState({
      feature: WORKFLOW_FEATURE,
      startedAt: RESUMED_RUN_STARTED_AT,
      phase: 'planning',
      pendingRecovery: claudePlannerMutationIssue(),
    });
  },
};

function claudePlannerMutationIssue(): RecoveryIssue {
  const runner = visualConfig().planner;
  return buildPlannerCallFailedRecoveryIssue({
    id: 'rec_visual_claude_planner_mutation',
    diagnosis: diagnosePlannerCallFailure({
      seat: 'plan',
      err: planningMutationError.unexpectedMutations(['init.txt']),
      label: 'Planning failed',
      runner,
    }),
    phase: 'planning',
    runner,
    seatSwap: plannerSeatSwap('plan', 'claude-code', ['claude-code', 'codex']),
    createdAt: new Date(FIXED_TS).toISOString(),
  });
}

/** A plan that failed its checks, went back once with the errors, and failed them again. */
function planChecksRecoveryIssue(): RecoveryIssue {
  return buildPlanSessionHaltRecoveryIssue({
    id: 'rec_visual_plan_checks',
    reason: 'plan-checks-failed',
    phase: 'planning',
    message: 'The plan failed its checks again after one repair.',
    details: ['Criterion C2 is served by no task.', 'Tasks T002 and T003 depend on each other.'],
    createdAt: new Date(FIXED_TS).toISOString(),
  });
}

/** A planner that still asked questions after its two rounds: the third round is the halt's details. */
function planQuestionsRecoveryIssue(): RecoveryIssue {
  return buildPlanSessionHaltRecoveryIssue({
    id: 'rec_visual_plan_questions',
    reason: 'plan-questions-exhausted',
    phase: 'planning',
    message: `The planner asked a third round of questions; a session takes ${MAX_QUESTION_ROUNDS}.`,
    details: ['Which store keeps the greeting?', 'Should the CLI print a trailing newline?'],
    createdAt: new Date(FIXED_TS).toISOString(),
  });
}

const planQuestionsRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_RECOVERY_PLAN_QUESTIONS_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  events: [
    { type: 'workflow_started', ts: FIXED_TS, phase: 'planning', feature: WORKFLOW_FEATURE },
    {
      type: 'planner_text',
      ts: FIXED_TS + 100,
      phase: 'planning',
      role: 'planner',
      content: 'plain',
      messageStart: true,
      text: 'Questions before the plan · round 2 of 2',
    },
  ],
  get resumeState() {
    return makeWorkflowState({
      feature: WORKFLOW_FEATURE,
      startedAt: RESUMED_RUN_STARTED_AT,
      phase: 'planning',
      pendingRecovery: planQuestionsRecoveryIssue(),
    });
  },
};

// The same halt with a long third round while a plan correction of the user waits: the panel
// lists each question where it has the rows, and the line of the correction stays.
function planQuestionsLongRecoveryIssue(): RecoveryIssue {
  return buildPlanSessionHaltRecoveryIssue({
    id: 'rec_visual_plan_questions_long',
    reason: 'plan-questions-exhausted',
    phase: 'planning',
    message: `The planner asked a third round of questions; a session takes ${MAX_QUESTION_ROUNDS}.`,
    details: [
      'Which store keeps the greeting?',
      'Should the CLI print a trailing newline?',
      'Which locale is the default?',
      'Does an empty name get an error or a default greeting?',
      'Should the greeting end with a full stop?',
      'Which exit code does a refused name give?',
      'Does the module export a default or a named function?',
      'Should the help text show an example?',
      'Your plan correction goes again with this step.',
    ],
    createdAt: new Date(FIXED_TS).toISOString(),
  });
}

const planQuestionsLongRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-plan-questions-long'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  get events() {
    return planQuestionsRecoveryProjection.events;
  },
  get resumeState() {
    return makeWorkflowState({
      feature: WORKFLOW_FEATURE,
      startedAt: RESUMED_RUN_STARTED_AT,
      phase: 'planning',
      pendingRecovery: planQuestionsLongRecoveryIssue(),
    });
  },
};

const planChecksRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_RECOVERY_PLAN_CHECKS_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  events: [
    { type: 'workflow_started', ts: FIXED_TS, phase: 'planning', feature: WORKFLOW_FEATURE },
  ],
  get resumeState() {
    return makeWorkflowState({
      feature: WORKFLOW_FEATURE,
      startedAt: RESUMED_RUN_STARTED_AT,
      phase: 'planning',
      pendingRecovery: planChecksRecoveryIssue(),
    });
  },
};

const reviewSeatRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_RECOVERY_REVIEW_SEAT_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  get events() {
    return haltErrorEvents(reviewSeatRecoveryIssue());
  },
  config: CODEX_PLAN_CREW,
  get resumeState() {
    return makeImplState([{ ...HALTED_TASK, status: 'done' }], {
      feature: WORKFLOW_FEATURE,
      startedAt: RESUMED_RUN_STARTED_AT,
      phase: 'final-review',
      pendingRecovery: reviewSeatRecoveryIssue(),
    });
  },
};

const codexName = getRunnerCatalogDisplayName(CODEX_PLAN_SEAT);

/** Codex on the plan seat changed during planning, and its new check found an untested version. */
function planRunnerCheckFailedRecoveryIssue(): RecoveryIssue {
  const tested = CLI_TOOL_CATALOG.codex.compatibility.testedVersion;
  return buildPlannerCallFailedRecoveryIssue({
    id: 'rec_visual_plan_runner_check_failed',
    diagnosis: diagnosePlannerCallFailure({
      seat: 'plan',
      err: cliToolCheckError.failed('codex', {
        message: `${codexName} version is not compatible.`,
        fix: `Install the tested ${codexName} version (${tested}), then run \`splitbrief doctor\` again.`,
        cause: 'incompatible-version',
      }),
      label: 'Planning failed',
      runner: CODEX_PLAN_SEAT,
    }),
    phase: 'planning',
    runner: CODEX_PLAN_SEAT,
    seatSwap: plannerSeatSwap('plan', 'codex', ['codex', 'claude-code', 'opencode']),
    createdAt: new Date(FIXED_TS).toISOString(),
  });
}

const planRunnerCheckFailedRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-plan-runner-check-failed'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  get events() {
    return haltErrorEvents(planRunnerCheckFailedRecoveryIssue());
  },
  config: CODEX_PLAN_CREW,
  get resumeState() {
    return makeWorkflowState({
      feature: WORKFLOW_FEATURE,
      startedAt: RESUMED_RUN_STARTED_AT,
      phase: 'planning',
      pendingRecovery: planRunnerCheckFailedRecoveryIssue(),
    });
  },
};

/** Codex on the review seat passed its new check, then changed again before the review call. */
function reviewRunnerCheckFailedDriftRecoveryIssue(): RecoveryIssue {
  return buildPlannerCallFailedRecoveryIssue({
    id: 'rec_visual_review_runner_check_failed_drift',
    diagnosis: diagnosePlannerCallFailure({
      seat: 'review',
      err: cliToolCheckError.failed('codex', {
        message: executableChangedMessage(codexName),
        fix: `Wait until the ${codexName} update is complete.`,
      }),
      label: 'Final review failed',
      runner: CODEX_PLAN_SEAT,
    }),
    seat: 'review',
    phase: 'final-review',
    runner: CODEX_PLAN_SEAT,
    details: reviewSeatDetails(true),
    seatSwap: plannerSeatSwap('review', 'codex', ['codex', 'claude-code', 'opencode']),
    createdAt: new Date(FIXED_TS).toISOString(),
  });
}

const reviewRunnerCheckFailedDriftRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-review-runner-check-failed-drift'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  get events() {
    return haltErrorEvents(reviewRunnerCheckFailedDriftRecoveryIssue());
  },
  config: CODEX_PLAN_CREW,
  get resumeState() {
    return makeImplState([{ ...HALTED_TASK, status: 'done' }], {
      feature: WORKFLOW_FEATURE,
      startedAt: RESUMED_RUN_STARTED_AT,
      phase: 'final-review',
      pendingRecovery: reviewRunnerCheckFailedDriftRecoveryIssue(),
    });
  },
};

const hintSeatRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_RECOVERY_HINT_SEAT_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  get events() {
    const issue = planConsultHaltIssue();
    return [
      ...haltedBriefStart(haltedResumeState(issue), BASE_IMPLEMENTER),
      ...haltErrorEvents(issue),
    ];
  },
  config: CODEX_PLAN_CREW,
  get resumeState() {
    return haltedResumeState(planConsultHaltIssue());
  },
};

/**
 * Claude Code on PLAN refused a brief's consult as too long, as it does live: its own words name
 * no figures. A retry sends the same prompt, so the halt offers the other tools, Skip and End run.
 */
function planInputTooLargeDiagnosis() {
  return diagnosePlannerCallFailure({
    seat: 'plan',
    err: error('runner-call-failed', 'Claude runner call failed: Prompt is too long', {
      status: 'failed',
      error: { code: 'input-too-large', message: 'Prompt is too long' },
    }),
    label: consultFailureLabel(WORKFLOW_FIXTURE_TASK_ID),
    runner: visualConfig().planner,
  });
}

function planInputTooLargeRecoveryIssue(): RecoveryIssue {
  return buildPlannerCallFailedRecoveryIssue({
    id: 'rec_visual_plan_input_too_large',
    diagnosis: planInputTooLargeDiagnosis(),
    task: HALTED_TASK,
    phase: 'escalating',
    runner: visualConfig().planner,
    details: consultHaltDetails(WORKFLOW_FIXTURE_TASK_ID),
    seatSwap: plannerSeatSwap('plan', 'claude-code', ['claude-code', 'codex', 'opencode']),
    createdAt: new Date(FIXED_TS).toISOString(),
  });
}

const planInputTooLargeRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-plan-input-too-large'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  get events() {
    const issue = planInputTooLargeRecoveryIssue();
    return [
      ...haltedBriefStart(haltedResumeState(issue), BASE_IMPLEMENTER),
      ...publishedEvents(FIXED_TS + 100, (bus) =>
        publishError({
          bus,
          phase: issue.phase,
          message: plannerHaltRow(issue, planInputTooLargeDiagnosis()),
        }),
      ),
    ];
  },
  get resumeState() {
    return haltedResumeState(planInputTooLargeRecoveryIssue());
  },
};

function planOutputLimitDiagnosis() {
  return diagnosePlannerCallFailure({
    seat: 'plan',
    err: error(
      'runner-call-failed',
      'Codex runner call failed: Incomplete response returned, reason: max_output_tokens',
      {
        status: 'failed',
        error: {
          code: 'output-token-limit',
          message: 'Incomplete response returned, reason: max_output_tokens',
        },
      },
    ),
    label: 'Planning failed',
    runner: CODEX_PLAN_SEAT,
  });
}

function planOutputLimitRecoveryIssue(): RecoveryIssue {
  return buildPlannerCallFailedRecoveryIssue({
    id: 'rec_visual_plan_output_limit',
    diagnosis: planOutputLimitDiagnosis(),
    phase: 'planning',
    runner: CODEX_PLAN_SEAT,
    seatSwap: plannerSeatSwap('plan', 'codex', ['codex', 'claude-code']),
    createdAt: new Date(FIXED_TS).toISOString(),
  });
}

const planOutputLimitRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-plan-output-limit'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  get events() {
    const issue = planOutputLimitRecoveryIssue();
    return publishedEvents(FIXED_TS + 100, (bus) =>
      publishError({
        bus,
        phase: issue.phase,
        message: plannerHaltRow(issue, planOutputLimitDiagnosis()),
      }),
    );
  },
  config: CODEX_PLAN_CREW,
  get resumeState() {
    return haltedResumeState(planOutputLimitRecoveryIssue());
  },
};

// The same halt while a plan correction of the user waits: its last detail says that the
// correction goes again with the next step.
function planCorrectionAgainRecoveryIssue(): RecoveryIssue {
  const issue = planOutputLimitRecoveryIssue();
  return {
    ...issue,
    id: 'rec_visual_plan_correction_again',
    details: [...issue.details, 'Your plan correction goes again with this step.'],
  };
}

const planCorrectionAgainRecoveryProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-plan-correction-again'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: false,
  get events() {
    return planOutputLimitRecoveryProjection.events;
  },
  config: CODEX_PLAN_CREW,
  get resumeState() {
    return haltedResumeState(planCorrectionAgainRecoveryIssue());
  },
};

const BALANCE_SWITCH_FALLBACK = { ...SEAT_FALLBACK, variant: 'high' } as const;
const BALANCE_SWITCH_CONFIG = configWithSwitchedSeat(
  visualConfig({ implementer: { ...OPENCODE_BALANCE_SEAT, fallback: BALANCE_SWITCH_FALLBACK } }),
  'build',
  BALANCE_SWITCH_FALLBACK,
  undefined,
  true,
);
if (BALANCE_SWITCH_CONFIG === null) throw new Error('Invalid automatic balance-switch fixture');
const BALANCE_SWITCH_RUNNER = BALANCE_SWITCH_CONFIG.implementer;
const BALANCE_SWITCH_MODEL_NAME = 'DeepSeek V4.1 Flash';
const balanceSwitchIdentities = formatSeatChangeIdentities(
  { seat: OPENCODE_BALANCE_SEAT, displayName: BALANCE_SWITCH_MODEL_NAME },
  { seat: BALANCE_SWITCH_RUNNER, displayName: BALANCE_SWITCH_MODEL_NAME },
);

function fallbackRecoveryProjection(
  input: Readonly<{
    scenarioId: ScenarioId;
    config: Config;
    seatSwap: SeatSwapContext;
    seatSwitches?: SeatSwitchRecord[] | undefined;
  }>,
): WorkflowFixtureProjection {
  const issue = () =>
    usageLimitRecoveryIssue({
      runner: input.config.implementer,
      seatSwap: input.seatSwap,
      seatSwitches: input.seatSwitches,
    });
  return {
    ...USAGE_LIMIT_RECOVERY_FIXTURE,
    scenarioId: input.scenarioId,
    config: { implementer: input.config.implementer },
    get events() {
      const halt = issue();
      return [
        ...haltedBriefStart(haltedResumeState(halt), input.config.implementer),
        ...haltErrorEvents(halt),
      ];
    },
    get resumeState() {
      return { ...haltedResumeState(issue()), seatSwitches: input.seatSwitches };
    },
  };
}

const noFallbackRecoveryProjection = fallbackRecoveryProjection({
  scenarioId: scenarioId('workflow-recovery-no-fallback'),
  config: visualConfig(),
  seatSwap: {
    seat: 'build',
    currentTool: '',
    detectedTools: [{ tool: 'codex', ready: true }],
  },
});

const fallbackUsedRecoveryProjection = fallbackRecoveryProjection({
  scenarioId: scenarioId('workflow-recovery-fallback-used'),
  config: BALANCE_SWITCH_CONFIG,
  seatSwap: {
    seat: 'build',
    currentTool: BALANCE_SWITCH_FALLBACK.tool,
    currentModel: BALANCE_SWITCH_FALLBACK.model,
    fallback: BALANCE_SWITCH_RUNNER.fallback,
    detectedTools: [{ ...OPENCODE_BALANCE_SEAT, ready: true }],
  },
  seatSwitches: [
    {
      seat: 'build',
      from: balanceSwitchIdentities.from,
      to: balanceSwitchIdentities.to,
      cause: 'runner-usage-limit',
      auto: true,
      configRevision: 'visual-config-revision',
      ts: RESUMED_RUN_STARTED_AT,
    },
  ],
});

const fallbackNotInstalledRecoveryProjection = fallbackRecoveryProjection({
  scenarioId: scenarioId('workflow-recovery-fallback-not-installed'),
  config: visualConfig({ implementer: { ...BASE_IMPLEMENTER, fallback: SEAT_FALLBACK } }),
  seatSwap: {
    seat: 'build',
    currentTool: '',
    fallback: SEAT_FALLBACK,
    fallbackBlockedReason: fallbackBlockedReason(
      SEAT_FALLBACK,
      cliDetectionFor('unavailable', SEAT_FALLBACK.tool),
      undefined,
    ),
    detectedTools: [{ tool: 'codex', ready: true }],
  },
});

const balanceSeatSwitchProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-seat-switched-balance'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  config: { implementer: BALANCE_SWITCH_RUNNER },
  cliModels: [
    {
      connection: { tool: 'opencode', contextKey: 'build-opencode-visual' },
      outcome: {
        kind: 'success',
        value: [OPENCODE_BALANCE_SEAT, BALANCE_SWITCH_FALLBACK].map((seat) => ({
          id: seat.model,
          displayName: BALANCE_SWITCH_MODEL_NAME,
        })),
      },
    },
  ],
  get events(): EngineEvent[] {
    const issue = balanceSpentRecoveryIssue();
    const start = {
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      title: 'Add wordCount to src/text.js',
      index: 0,
      total: 1,
      lineageAttempt: 1,
      file: 'src/text.js',
      files: ['src/text.js', 'test/text.test.js'],
      action: 'modify',
      tool: OPENCODE_BALANCE_SEAT.tool,
      backendKind: 'cli',
      implementerProfile: 'default',
    } as const;
    return publishedEvents(FIXED_TS, (bus) => {
      const ctx = { bus, phase: 'implementing' } as const;
      let sequence = 0;
      const onCallEvent = (event: RunnerCallEvent): void => {
        for (const projected of projectRunnerCallEvents(event, {
          rootDir: VISUAL_FIXTURE_PROJECT_DIR,
          phase: ctx.phase,
          sequence: sequence++,
        }))
          bus.publish(projected);
      };
      bus.publish({
        type: 'workflow_started',
        ts: FIXED_TS,
        phase: ctx.phase,
        feature: WORKFLOW_FEATURE,
      });
      publishTaskStart(ctx, {
        ...start,
        files: [...start.files],
        model: OPENCODE_BALANCE_SEAT.model,
        axes: seatAxisWords(OPENCODE_BALANCE_SEAT),
      });
      const failedCall = createRunnerCallRecorder({
        context: {
          ...createImplementerCallContext({
            config: visualConfig({ implementer: OPENCODE_BALANCE_SEAT }),
            attempt: 0,
            taskId: start.taskId,
          }),
          callId: 'visual-opencode-balance-failed',
        },
        startedAt: FIXED_TS + 2,
        onEvent: onCallEvent,
      });
      const words = `${BALANCE_WORDS} (request_id: c69db249-284a-4420-af40-a355af445569)`;
      failedCall.warning({
        warning: {
          code: 'opencode-error',
          severity: 'warning',
          source: 'provider',
          surface: 'activity',
          message: words,
        },
        ts: FIXED_TS + 3,
      });
      failedCall.finishFailed({
        status: 'failed',
        error: {
          code: 'opencode-error',
          message: words,
          status: 402,
          providerType: 'provider.quota',
        },
        endedAt: FIXED_TS + 4,
      });
      bus.publish({
        type: 'implementer_generate_failed',
        ts: FIXED_TS + 5,
        phase: ctx.phase,
        taskId: start.taskId,
        model: OPENCODE_BALANCE_SEAT.model,
        error: words,
      });
      publishError({ ...ctx, message: formatRecoveryHeadline(issue) });
      publishRecoveryPrompted(
        ctx,
        { projectDir: VISUAL_FIXTURE_PROJECT_DIR, sessionId: VISUAL_WORKFLOW_SESSION_ID },
        issue,
        {
          kind: 'brief',
          taskId: start.taskId,
          attempt: 0,
        },
      );
      publishRecoveryActionSelected({ ...ctx, issue, action: 'switch-seat' });
      publishSeatSwitched(ctx, {
        seat: 'build',
        from: { tool: OPENCODE_BALANCE_SEAT.tool, model: OPENCODE_BALANCE_SEAT.model },
        to: BALANCE_SWITCH_FALLBACK,
        cause: issue.reason,
        accountCause: 'balance',
        headline: formatRecoveryHeadline(issue),
        auto: true,
        configRevision: 'visual-config-revision',
      });
      publishRecoveryResolved({
        ...ctx,
        issue,
        action: 'switch-seat',
        outcome: 'retry-current-task',
        implementerProfile: 'default',
      });
      publishTaskStart(ctx, {
        ...start,
        files: [...start.files],
        model: BALANCE_SWITCH_FALLBACK.model,
        axes: seatAxisWords(BALANCE_SWITCH_RUNNER),
      });
      const restartedCall = createRunnerCallRecorder({
        context: {
          ...createImplementerCallContext({
            config: visualConfig({ implementer: BALANCE_SWITCH_RUNNER }),
            attempt: 0,
            taskId: start.taskId,
          }),
          callId: 'visual-opencode-balance-restarted',
        },
        startedAt: FIXED_TS + 12,
        onEvent: onCallEvent,
      });
      restartedCall.toolUseDelta({
        toolUseId: 'visual-endpoint-read',
        name: 'read',
        inputDelta: JSON.stringify({ path: start.file }),
        stage: 'started',
        ts: FIXED_TS + 13,
      });
      bus.publish({
        type: 'planner_text',
        ts: FIXED_TS + 14,
        phase: ctx.phase,
        role: 'implementer',
        content: 'markdown',
        text: 'Added wordCount and its tests.\n\n{"status":"done","filesChanged":["src/text.js","test/text.test.js"],"touchedNotSuggested":[],"notes":null,"decisions":[]}',
      });
      restartedCall.finishCompleted({ endedAt: FIXED_TS + 15 });
      bus.publish({
        type: 'implementer_generate_done',
        ts: FIXED_TS + 16,
        phase: ctx.phase,
        taskId: start.taskId,
        file: start.file,
        files: [...start.files],
        duration: 15409,
      });
      bus.publish({
        type: 'task_completed',
        ts: FIXED_TS + 17,
        phase: ctx.phase,
        taskId: start.taskId,
        title: start.title,
        method: 'local',
        retries: 0,
        duration: 15822,
        tool: 'opencode',
        model: BALANCE_SWITCH_FALLBACK.model,
        implementerProfile: 'default',
      });
    });
  },
};

const seatSwitchedProjection: WorkflowFixtureProjection = {
  ...balanceSeatSwitchProjection,
  scenarioId: scenarioId('workflow-seat-switched'),
  get events() {
    return [...balanceSeatSwitchProjection.events, finalReviewStarted(FIXED_TS + 18, BASE_PLANNER)];
  },
};

/**
 * agy stopped on its quota in the consult of a brief, and PLAN moved at once to its declared
 * fallback: the call and the halt as the run recorded them, folded into one Recovery row.
 */
const consultQuotaFallbackProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-consult-quota-fallback'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  config: {
    planner: { kind: 'cli', tool: 'claude-code', model: 'claude-opus-5-5', effort: 'high' },
  },
  get events(): EngineEvent[] {
    const task = taskId(AGY_QUOTA_TASK_ID);
    return [
      { type: 'workflow_started', ts: FIXED_TS, phase: 'implementing', feature: WORKFLOW_FEATURE },
      {
        type: 'task_started',
        ts: FIXED_TS + 100,
        phase: 'implementing',
        taskId: task,
        title: 'Show the stop reason in the workflow header',
        action: 'modify',
        index: 0,
        total: 1,
        file: AGY_QUOTA_FILE,
      },
      ...publishedEvents(FIXED_TS + 1_000, (bus) => {
        let sequence = 0;
        const consult = createRunnerCallRecorder({
          context: {
            callId: 'visual-agy-consult-quota',
            role: 'planner',
            backendKind: 'cli',
            runnerName: 'antigravity',
            model: AGY_QUOTA_MODEL,
            attempt: 1,
          },
          startedAt: FIXED_TS + 1_000,
          onEvent: (event) => {
            for (const projected of projectRunnerCallEvents(event, {
              rootDir: VISUAL_FIXTURE_PROJECT_DIR,
              phase: 'escalating',
              taskId: task,
              sequence: sequence++,
            }))
              bus.publish(projected);
          },
        });
        consult.finishFailed({
          status: 'failed',
          error: { code: 'antigravity-result-failed', message: AGY_QUOTA_WORDS },
          endedAt: FIXED_TS + 4_000,
        });
      }),
      ...haltAndSwitch(FIXED_TS + 5_000),
    ];
  },
};

const manualSeatSwitchedProjection: WorkflowFixtureProjection = {
  ...seatSwitchedProjection,
  scenarioId: scenarioId('workflow-seat-switched-manual'),
  events: seatSwitchedProjection.events.map((event) =>
    event.type === 'seat_switched' ? { ...event, auto: false } : event,
  ),
};

const crewChangedSeatProjection: WorkflowFixtureProjection = {
  ...seatSwitchedProjection,
  scenarioId: scenarioId('workflow-seat-crew-changed'),
  events: seatSwitchedProjection.events.flatMap((event): EngineEvent[] => {
    if (
      event.type === 'error' ||
      event.type === 'implementer_generate_failed' ||
      event.type.startsWith('recovery_') ||
      ('callId' in event && event.callId === 'visual-opencode-balance-failed')
    )
      return [];
    if (event.type !== 'seat_switched') return [event];
    return [
      {
        type: 'turn_interrupted',
        ts: event.ts,
        phase: event.phase,
        source: 'user',
        at: 'boundary',
        step: { kind: 'brief', taskId: WORKFLOW_FIXTURE_TASK_ID, attempt: 0 },
        cause: 'seat-change',
      },
      {
        type: 'seat_switched',
        ts: event.ts,
        phase: event.phase,
        seat: 'build',
        from: 'OpenCode CLI · DeepSeek V4.1 Flash · via deepseek',
        to: 'OpenCode CLI · DeepSeek V4.1 Flash · via opencode-go · high',
        cause: 'crew-changed',
        auto: false,
        configRevision: event.configRevision,
      },
      { type: 'workflow_resumed', ts: event.ts, phase: event.phase, cause: 'seat-change' },
    ];
  }),
};

// The BUILD and REVIEW seats moved in the crew, REVIEW to a tool that cannot see images while the
// plan has a render check: the two crew change rows, then the one neutral note the run publishes.
const NO_IMAGE_REVIEW_SEAT_CREW: VisualConfigOverrides = {
  ...crewChangedSeatProjection.config,
  reviewer: NO_IMAGE_REVIEW_RUNNER,
};
const NO_IMAGE_REVIEW_SEAT_NOTE = reviewSeatRunNote(
  [{ id: 'K1', kind: 'render' }],
  visualConfig(NO_IMAGE_REVIEW_SEAT_CREW),
  NULL_CACHE,
);

const reviewSeatNoImageProjection: WorkflowFixtureProjection = {
  ...crewChangedSeatProjection,
  scenarioId: scenarioId('workflow-seat-review-no-image'),
  config: NO_IMAGE_REVIEW_SEAT_CREW,
  events: crewChangedSeatProjection.events.flatMap((event): EngineEvent[] => {
    if (event.type !== 'review_started') return [event];
    const { ts, phase } = event;
    return [
      {
        type: 'seat_switched',
        ts,
        phase,
        seat: 'review',
        from: 'Claude Code CLI · Claude Sonnet 4',
        to: getRunnerCatalogDisplayName(NO_IMAGE_REVIEW_RUNNER),
        cause: 'crew-changed',
        auto: false,
        configRevision: 'visual-config-revision',
      },
      ...(NO_IMAGE_REVIEW_SEAT_NOTE === undefined
        ? []
        : [{ type: 'info' as const, ts, phase, message: NO_IMAGE_REVIEW_SEAT_NOTE }]),
      finalReviewStarted(ts, { tool: getRunnerDisplayName(NO_IMAGE_REVIEW_RUNNER) }),
    ];
  }),
};

const SPENT_B2_REPLAY_LOG = `
{"ts":"2026-10-11T13:56:40.377Z","kind":"event","type":"tasks_planned","phase":"implementing","data":{"tasks":[{"id":"T001","title":"Add wordCount to src/text.js","index":0,"file":"src/text.js","action":"modify"},{"id":"T002","title":"Add optional suffix to truncate in src/preview.js","index":1,"file":"src/preview.js","action":"modify"}],"total":2}}
{"ts":"2026-10-11T13:56:40.429Z","kind":"event","type":"task_started","taskId":"T001","phase":"implementing","data":{"title":"Add wordCount to src/text.js","index":0,"total":2,"lineageAttempt":1,"attemptAllowance":8,"file":"src/text.js","files":["src/text.js","test/text.test.js"],"action":"modify","tool":"opencode","model":"deepseek/deepseek-flash","axes":[],"backendKind":"cli","implementerProfile":"default","contextFit":"fits","estimatedTokens":1573,"untruncatedEstimatedTokens":1573,"contextLength":1000000,"currentCodeTruncated":false,"currentCodeContextMode":"none","routingReason":"Selected profile default (fits, estimated 1573/1000000 tokens)"}}
{"ts":"2026-10-11T13:56:40.662Z","kind":"event","type":"implementer_generate_running","taskId":"T001","phase":"implementing","data":{"file":"src/text.js","lineageAttempt":1,"attemptAllowance":8}}
{"ts":"2026-10-11T13:56:40.961Z","kind":"event","type":"runner_call_started","taskId":"T001","phase":"implementing","data":{"callId":"implementer-1","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"deepseek/deepseek-flash","axes":[],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727000961,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":415}}
{"ts":"2026-10-11T13:56:43.321Z","kind":"event","type":"steerable_call","taskId":"T001","phase":"implementing","data":{"seat":"build"}}
{"ts":"2026-10-11T13:56:43.323Z","kind":"event","type":"runner_call_session_id","taskId":"T001","phase":"implementing","data":{"callId":"implementer-1","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"deepseek/deepseek-flash","axes":[],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727000961,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":416,"nativeSessionId":"ses_ed4bf9e1dffehEzin1mygGWRGs"}}
{"ts":"2026-10-11T13:56:43.353Z","kind":"event","type":"runner_call_warning","taskId":"T001","phase":"implementing","data":{"callId":"implementer-1","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"deepseek/deepseek-flash","axes":[],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727000961,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":417,"warning":{"code":"opencode-error","severity":"warning","source":"provider","surface":"activity","fingerprint":"rw:763c296f02a6f316bfc6ef84","message":"provider.quota: Insufficient Balance (request_id: c69db249-284a-4420-af40-a355af445569)"}}}
{"ts":"2026-10-11T13:56:43.353Z","kind":"event","type":"runner_call_activity","taskId":"T001","phase":"implementing","data":{"callId":"implementer-1","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"deepseek/deepseek-flash","axes":[],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727000961,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":417,"activityId":"implementer-1:warning:rw:763c296f02a6f316bfc6ef84","stage":"warning","kind":"warning","label":"warning opencode-error","redacted":false,"rawAvailable":false,"expandId":"implementer-1:warning:rw:763c296f02a6f316bfc6ef84","diagnosticPartial":"provider.quota: Insufficient Balance (request_id: c69db249-284a-4420-af40-a355af445569)"}}
{"ts":"2026-10-11T13:56:43.363Z","kind":"event","type":"steerable_call","phase":"implementing","data":{}}
{"ts":"2026-10-11T13:56:43.410Z","kind":"event","type":"runner_call_error","taskId":"T001","phase":"implementing","data":{"callId":"implementer-1","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"deepseek/deepseek-flash","axes":[],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727000961,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":418,"status":"failed","error":{"code":"opencode-error","message":"provider.quota: Insufficient Balance (request_id: c69db249-284a-4420-af40-a355af445569)","status":402,"providerType":"provider.quota"},"partial":true,"rawTail":"provider.quota: Insufficient Balance (request_id: c69db249-284a-4420-af40-a355af445569)","startedAt":1791727000961,"endedAt":1791727003410,"durationMs":2449,"usage":null,"nativeSessionId":"ses_ed4bf9e1dffehEzin1mygGWRGs"}}
{"ts":"2026-10-11T13:56:43.410Z","kind":"event","type":"runner_call_activity","taskId":"T001","phase":"implementing","data":{"callId":"implementer-1","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"deepseek/deepseek-flash","axes":[],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727000961,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":418,"activityId":"implementer-1:terminal","stage":"failed","kind":"error","label":"failed opencode-error","redacted":false,"rawAvailable":true,"expandId":"implementer-1:terminal","diagnosticPartial":"provider.quota: Insufficient Balance (request_id: c69db249-284a-4420-af40-a355af445569)"}}
{"ts":"2026-10-11T13:56:43.462Z","kind":"event","type":"implementer_generate_failed","taskId":"T001","phase":"implementing","data":{"model":"deepseek/deepseek-flash","error":"provider.quota: Insufficient Balance (request_id: c69db249-284a-4420-af40-a355af445569)"}}
{"ts":"2026-10-11T13:56:43.480Z","kind":"event","type":"error","phase":"implementing","data":{"message":"Balance spent on OpenCode CLI. Add credit or change the BUILD tool, then continue. (runner reported: provider.quota: Insufficient Balance (request_id: c69db249-284a-4420-af40-a355af445569))"}}
{"ts":"2026-10-11T13:56:43.524Z","kind":"event","type":"recovery_prompted","taskId":"T001","phase":"implementing","data":{"issueId":"rec_20261011135643_runner_usage_limit_implementing_T001","reason":"runner-usage-limit","files":["src/text.js"],"affectedTaskIds":["T001"],"availableActions":["retry-same-worker","switch-seat","skip-current-task","end-run"],"recommendedAction":"switch-seat","headline":"Balance spent on OpenCode CLI","headlineSpans":[{"text":"Balance spent on OpenCode CLI"}],"resumeCommand":"splitbrief continue 2026-10-11-word-counts-and-marked-previews --action switch-seat:opencode:opencode-go/deepseek-v4.1-flash@high"}}
{"ts":"2026-10-11T13:56:47.504Z","kind":"event","type":"recovery_action_selected","phase":"implementing","data":{"issueId":"rec_20261011135643_runner_usage_limit_implementing_T001","reason":"runner-usage-limit","action":"switch-seat","seat":"build"}}
{"ts":"2026-10-11T13:56:47.552Z","kind":"event","type":"seat_switched","phase":"implementing","data":{"seat":"build","from":{"tool":"opencode","model":"deepseek/deepseek-flash"},"to":{"tool":"opencode","model":"opencode-go/deepseek-v4.1-flash","variant":"high"},"cause":"runner-usage-limit","accountCause":"balance","headline":"Balance spent on OpenCode CLI","auto":true,"configRevision":"643fca0d8c759fc0e3b5b4957fe3e290aaa87a3e309ec98100fa7cfca9db4aa7"}}
{"ts":"2026-10-11T13:56:47.552Z","kind":"event","type":"recovery_resolved","phase":"implementing","data":{"issueId":"rec_20261011135643_runner_usage_limit_implementing_T001","reason":"runner-usage-limit","action":"switch-seat","seat":"build","outcome":"retry-current-task","implementerProfile":"default"}}
{"ts":"2026-10-11T13:56:47.599Z","kind":"event","type":"workflow_resumed","phase":"implementing","data":{}}
{"ts":"2026-10-11T13:56:47.600Z","kind":"event","type":"workflow_config","phase":"implementing","data":{"plannerTool":"claude-code","plannerModel":"claude-opus-5-5","implementerTool":"opencode","implementerModel":"opencode-go/deepseek-v4.1-flash","reviewerTool":"codex","reviewerModel":"gpt-6.1-sol"}}
{"ts":"2026-10-11T13:56:47.806Z","kind":"event","type":"tasks_planned","phase":"implementing","data":{"tasks":[{"id":"T001","title":"Add wordCount to src/text.js","index":0,"file":"src/text.js","action":"modify"},{"id":"T002","title":"Add optional suffix to truncate in src/preview.js","index":1,"file":"src/preview.js","action":"modify"}],"total":2}}
{"ts":"2026-10-11T13:56:47.835Z","kind":"event","type":"task_started","taskId":"T001","phase":"implementing","data":{"title":"Add wordCount to src/text.js","index":0,"total":2,"lineageAttempt":1,"attemptAllowance":8,"file":"src/text.js","files":["src/text.js","test/text.test.js"],"action":"modify","tool":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"backendKind":"cli","implementerProfile":"default","contextFit":"fits","estimatedTokens":1573,"untruncatedEstimatedTokens":1573,"contextLength":1000000,"currentCodeTruncated":false,"currentCodeContextMode":"none","routingReason":"Selected profile default (fits, estimated 1573/1000000 tokens)"}}
{"ts":"2026-10-11T13:56:48.022Z","kind":"event","type":"implementer_generate_running","taskId":"T001","phase":"implementing","data":{"file":"src/text.js","lineageAttempt":1,"attemptAllowance":8}}
{"ts":"2026-10-11T13:56:48.291Z","kind":"event","type":"runner_call_started","taskId":"T001","phase":"implementing","data":{"callId":"implementer-2","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727008291,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":419}}
{"ts":"2026-10-11T13:56:53.386Z","kind":"event","type":"steerable_call","taskId":"T001","phase":"implementing","data":{"seat":"build"}}
{"ts":"2026-10-11T13:56:53.387Z","kind":"event","type":"runner_call_session_id","taskId":"T001","phase":"implementing","data":{"callId":"implementer-2","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727008291,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":420,"nativeSessionId":"ses_ed4bf81f5ffeJnkbVh4fsKPGKi"}}
{"ts":"2026-10-11T13:56:54.095Z","kind":"event","type":"runner_call_tool_use","taskId":"T001","phase":"implementing","data":{"callId":"implementer-2","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727008291,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":421,"stage":"done","toolUse":{"id":"call_00_ite0q1t16woz95buk0ph9o02","name":"read","input":{"path":"/Users/alice/.local/state/splitbrief/trees/8ffd6ae95841/2026-10-11-word-counts-and-marked-previews/src/text.js"},"output":"Read file /Users/alice/.local/state/splitbrief/trees/8ffd6ae95841/2026-10-11-word-counts-and-marked-previews/src/text.js, lines 1-6\\n1: export function compactWhitespace(value) {\\n2:   if (typeof value !== 'string') {\\n3:     throw new TypeError('value must be a string');\\n4:   }\\n5:   return value.trim().replace(/\\\\s+/g, ' ');\\n6: }"}}}
{"ts":"2026-10-11T13:56:54.095Z","kind":"event","type":"runner_call_activity","taskId":"T001","phase":"implementing","data":{"callId":"implementer-2","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727008291,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":421,"activityId":"implementer-2:tool:call_00_ite0q1t16woz95buk0ph9o02","stage":"completed","kind":"read","label":"reading src/text.js","target":"src/text.js","redacted":false,"rawAvailable":false,"expandId":"implementer-2:tool:call_00_ite0q1t16woz95buk0ph9o02"}}
{"ts":"2026-10-11T13:56:54.128Z","kind":"event","type":"runner_call_tool_use","taskId":"T001","phase":"implementing","data":{"callId":"implementer-2","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727008291,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":422,"stage":"done","toolUse":{"id":"call_01_hivt3g7zu711ale5u0b4uk9d","name":"read","input":{"path":"/Users/alice/.local/state/splitbrief/trees/8ffd6ae95841/2026-10-11-word-counts-and-marked-previews/test/text.test.js"},"output":"Read file /Users/alice/.local/state/splitbrief/trees/8ffd6ae95841/2026-10-11-word-counts-and-marked-previews/test/text.test.js, lines 1-22\\n1: import test from 'node:test';\\n2: import assert from 'node:assert/strict';\\n3: import { compactWhitespace } from '../src/text.js';\\n4: \\n5: test('compacts spaces, tabs, and newlines', () => {\\n6:   assert.equal(compactWhitespace('  Hello\\\\t world\\\\n again  '), 'Hello world again');\\n7: });\\n8: \\n9: test('keeps letter case and punctuation', () => {\\n10:   assert.equal(compactWhitespace('Hello, World!'), 'Hello, World!');\\n11: });\\n12: \\n13: test('empty and whitespace-only strings become empty', () => {\\n14:   assert.equal(compactWhitespace(''), '');\\n15:   assert.equal(compactWhitespace(' \\\\t\\\\n '), '');\\n16: });\\n17: \\n18: test('rejects non-string text', () => {\\n19:   for (const value of [null, undefined, 7, {}, []]) {\\n20:     assert.throws(() => compactWhitespace(value), TypeError);\\n21:   }\\n22: });"}}}
{"ts":"2026-10-11T13:56:54.128Z","kind":"event","type":"runner_call_activity","taskId":"T001","phase":"implementing","data":{"callId":"implementer-2","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727008291,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":422,"activityId":"implementer-2:tool:call_01_hivt3g7zu711ale5u0b4uk9d","stage":"completed","kind":"read","label":"reading test/text.test.js","target":"test/text.test.js","redacted":false,"rawAvailable":false,"expandId":"implementer-2:tool:call_01_hivt3g7zu711ale5u0b4uk9d"}}
{"ts":"2026-10-11T13:57:00.288Z","kind":"event","type":"runner_call_tool_use","taskId":"T001","phase":"implementing","data":{"callId":"implementer-2","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727008291,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":424,"stage":"done","toolUse":{"id":"call_00_dwh9e2pefls02duk3ut249vx","name":"edit","input":{"path":"/Users/alice/.local/state/splitbrief/trees/8ffd6ae95841/2026-10-11-word-counts-and-marked-previews/src/text.js","oldString":"export function compactWhitespace(value) {\\n  if (typeof value !== 'string') {\\n    throw new TypeError('value must be a string');\\n  }\\n  return value.trim().replace(/\\\\s+/g, ' ');\\n}","newString":"export function compactWhitespace(value) {\\n  if (typeof value !== 'string') {\\n    throw new TypeError('value must be a string');\\n  }\\n  return value.trim().replace(/\\\\s+/g, ' ');\\n}\\n\\nexport function wordCount(value) {\\n  if (typeof value !== 'string') {\\n    throw new TypeError('value must be a string');\\n  }\\n  return (value.match(/\\\\S+/g) ?? []).length;\\n}"},"output":"Edited src/text.js (1 replacement)"}}}
{"ts":"2026-10-11T13:57:00.288Z","kind":"event","type":"runner_call_activity","taskId":"T001","phase":"implementing","data":{"callId":"implementer-2","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727008291,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":424,"activityId":"implementer-2:tool:call_00_dwh9e2pefls02duk3ut249vx","stage":"completed","kind":"write","label":"editing src/text.js","target":"src/text.js","redacted":false,"rawAvailable":false,"expandId":"implementer-2:tool:call_00_dwh9e2pefls02duk3ut249vx"}}
{"ts":"2026-10-11T13:57:00.316Z","kind":"event","type":"runner_call_tool_use","taskId":"T001","phase":"implementing","data":{"callId":"implementer-2","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727008291,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":425,"stage":"done","toolUse":{"id":"call_01_lp0z70gkmvxw222l1zqfskl4","name":"edit","input":{"path":"/Users/alice/.local/state/splitbrief/trees/8ffd6ae95841/2026-10-11-word-counts-and-marked-previews/test/text.test.js","oldString":"import { compactWhitespace } from '../src/text.js';","newString":"import { compactWhitespace, wordCount } from '../src/text.js';"},"output":"Edited test/text.test.js (1 replacement)"}}}
{"ts":"2026-10-11T13:57:00.316Z","kind":"event","type":"runner_call_activity","taskId":"T001","phase":"implementing","data":{"callId":"implementer-2","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727008291,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":425,"activityId":"implementer-2:tool:call_01_lp0z70gkmvxw222l1zqfskl4","stage":"completed","kind":"write","label":"editing test/text.test.js","target":"test/text.test.js","redacted":false,"rawAvailable":false,"expandId":"implementer-2:tool:call_01_lp0z70gkmvxw222l1zqfskl4"}}
{"ts":"2026-10-11T13:57:00.318Z","kind":"event","type":"runner_call_tool_use","taskId":"T001","phase":"implementing","data":{"callId":"implementer-2","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727008291,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":426,"stage":"done","toolUse":{"id":"call_02_t16s4ijhtveiv4kz5okdgyfq","name":"edit","input":{"path":"/Users/alice/.local/state/splitbrief/trees/8ffd6ae95841/2026-10-11-word-counts-and-marked-previews/test/text.test.js","oldString":"test('rejects non-string text', () => {\\n  for (const value of [null, undefined, 7, {}, []]) {\\n    assert.throws(() => compactWhitespace(value), TypeError);\\n  }\\n});","newString":"test('rejects non-string text', () => {\\n  for (const value of [null, undefined, 7, {}, []]) {\\n    assert.throws(() => compactWhitespace(value), TypeError);\\n  }\\n});\\n\\ntest('counts nonempty whitespace-separated words', () => {\\n  assert.equal(wordCount('  one\\\\ttwo\\\\nthree  '), 3);\\n});\\n\\ntest('keeps punctuation inside a word', () => {\\n  assert.equal(wordCount('hello,world'), 1);\\n});\\n\\ntest('empty and whitespace-only strings count zero words', () => {\\n  assert.equal(wordCount(''), 0);\\n  assert.equal(wordCount(' \\\\t\\\\n '), 0);\\n});\\n\\ntest('wordCount rejects non-string input', () => {\\n  assert.throws(() => wordCount(null), TypeError);\\n  assert.throws(() => wordCount(42), TypeError);\\n  assert.throws(() => wordCount(undefined), TypeError);\\n});"},"output":"Edited test/text.test.js (1 replacement)"}}}
{"ts":"2026-10-11T13:57:00.318Z","kind":"event","type":"runner_call_activity","taskId":"T001","phase":"implementing","data":{"callId":"implementer-2","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727008291,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":426,"activityId":"implementer-2:tool:call_02_t16s4ijhtveiv4kz5okdgyfq","stage":"completed","kind":"write","label":"editing test/text.test.js","target":"test/text.test.js","redacted":false,"rawAvailable":false,"expandId":"implementer-2:tool:call_02_t16s4ijhtveiv4kz5okdgyfq"}}
{"ts":"2026-10-11T13:57:03.287Z","kind":"event","type":"planner_text","phase":"implementing","data":{"text":"Added \`wordCount(value)\` as a named export in \`src/text.js\`, matching \`compactWhitespace\`'s validation style, and extended \`test/text.test.js\` with the required cases.\\n\\n{\\"status\\":\\"done\\",\\"filesChanged\\":[\\"src/text.js\\",\\"test/text.test.js\\"],\\"touchedNotSuggested\\":[],\\"notes\\":null,\\"decisions\\":[]}","role":"implementer","content":"markdown"}}
{"ts":"2026-10-11T13:57:03.312Z","kind":"event","type":"steerable_call","phase":"implementing","data":{}}
{"ts":"2026-10-11T13:57:03.355Z","kind":"event","type":"runner_call_completed","taskId":"T001","phase":"implementing","data":{"callId":"implementer-2","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727008291,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":430,"status":"completed","error":null,"partial":false,"startedAt":1791727008291,"endedAt":1791727023355,"durationMs":15064,"usage":{"inputTokens":40151,"outputTokens":862,"cacheReadTokens":42240,"cacheCreateTokens":0,"reasoningTokens":45},"nativeSessionId":"ses_ed4bf81f5ffeJnkbVh4fsKPGKi"}}
{"ts":"2026-10-11T13:57:03.432Z","kind":"event","type":"implementer_generate_done","taskId":"T001","phase":"implementing","data":{"file":"src/text.js","duration":15409}}
{"ts":"2026-10-11T13:57:03.672Z","kind":"event","type":"task_completed","taskId":"T001","phase":"implementing","data":{"title":"Add wordCount to src/text.js","method":"local","retries":0,"duration":15822,"tool":"opencode","model":"opencode-go/deepseek-v4.1-flash","implementerProfile":"default"}}
{"ts":"2026-10-11T13:57:03.781Z","kind":"event","type":"task_tokens","taskId":"T001","phase":"implementing","data":{"method":"local","implementerTokens":41013,"escalationTokens":0,"implementerCacheReadTokens":42240,"implementerCacheCreateTokens":0,"implementerInputTokens":40151,"implementerOutputTokens":862,"implementerReasoningTokens":45,"retryCount":0,"tool":"opencode","model":"opencode-go/deepseek-v4.1-flash","implementerProfile":"default","contextFit":"fits","estimatedTokens":1573,"untruncatedEstimatedTokens":1573,"contextLength":1000000,"currentCodeTruncated":false,"currentCodeContextMode":"none","routingReason":"Selected profile default (fits, estimated 1573/1000000 tokens)"}}
{"ts":"2026-10-11T13:57:03.917Z","kind":"event","type":"task_started","taskId":"T002","phase":"implementing","data":{"title":"Add optional suffix to truncate in src/preview.js","index":1,"total":2,"lineageAttempt":1,"attemptAllowance":8,"file":"src/preview.js","files":["src/preview.js","test/preview.test.js"],"action":"modify","tool":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"backendKind":"cli","implementerProfile":"default","contextFit":"fits","estimatedTokens":1872,"untruncatedEstimatedTokens":1872,"contextLength":1000000,"currentCodeTruncated":false,"currentCodeContextMode":"none","routingReason":"Selected profile default (fits, estimated 1872/1000000 tokens)"}}
{"ts":"2026-10-11T13:57:04.088Z","kind":"event","type":"implementer_generate_running","taskId":"T002","phase":"implementing","data":{"file":"src/preview.js","lineageAttempt":1,"attemptAllowance":8}}
{"ts":"2026-10-11T13:57:04.337Z","kind":"event","type":"runner_call_started","taskId":"T002","phase":"implementing","data":{"callId":"implementer-3","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727024337,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":431}}
{"ts":"2026-10-11T13:57:08.836Z","kind":"event","type":"steerable_call","taskId":"T002","phase":"implementing","data":{"seat":"build"}}
{"ts":"2026-10-11T13:57:08.837Z","kind":"event","type":"runner_call_session_id","taskId":"T002","phase":"implementing","data":{"callId":"implementer-3","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727024337,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":432,"nativeSessionId":"ses_ed4bf433bffe6j7ebzmv48B3vx"}}
{"ts":"2026-10-11T13:57:09.403Z","kind":"event","type":"runner_call_tool_use","taskId":"T002","phase":"implementing","data":{"callId":"implementer-3","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727024337,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":433,"stage":"done","toolUse":{"id":"call_01_kt2eae9el2zmaorf0yhv806o","name":"read","input":{"path":"/Users/alice/.local/state/splitbrief/trees/8ffd6ae95841/2026-10-11-word-counts-and-marked-previews/test/preview.test.js"},"output":"Read file /Users/alice/.local/state/splitbrief/trees/8ffd6ae95841/2026-10-11-word-counts-and-marked-previews/test/preview.test.js, lines 1-24\\n1: import test from 'node:test';\\n2: import assert from 'node:assert/strict';\\n3: import { truncate } from '../src/preview.js';\\n4: \\n5: test('cuts a long preview at the requested length', () => {\\n6:   assert.equal(truncate('abcdef', 3), 'abc');\\n7:   assert.equal(truncate('abcdef', 1), 'a');\\n8: });\\n9: \\n10: test('keeps short, exact-length, and empty previews', () => {\\n11:   assert.equal(truncate('ab', 3), 'ab');\\n12:   assert.equal(truncate('abc', 3), 'abc');\\n13:   assert.equal(truncate('', 3), '');\\n14: });\\n15: \\n16: test('rejects non-string previews', () => {\\n17:   assert.throws(() => truncate(null, 3), TypeError);\\n18: });\\n19: \\n20: test('rejects invalid maximum lengths', () => {\\n21:   for (const length of [0, -1, 1.5, '3', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {\\n22:     assert.throws(() => truncate('abc', length), RangeError);\\n23:   }\\n24: });"}}}
{"ts":"2026-10-11T13:57:09.403Z","kind":"event","type":"runner_call_activity","taskId":"T002","phase":"implementing","data":{"callId":"implementer-3","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727024337,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":433,"activityId":"implementer-3:tool:call_01_kt2eae9el2zmaorf0yhv806o","stage":"completed","kind":"read","label":"reading test/preview.test.js","target":"test/preview.test.js","redacted":false,"rawAvailable":false,"expandId":"implementer-3:tool:call_01_kt2eae9el2zmaorf0yhv806o"}}
{"ts":"2026-10-11T13:57:09.431Z","kind":"event","type":"runner_call_tool_use","taskId":"T002","phase":"implementing","data":{"callId":"implementer-3","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727024337,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":434,"stage":"done","toolUse":{"id":"call_00_9rcxaynqzhmwd3bwvry296vy","name":"read","input":{"path":"/Users/alice/.local/state/splitbrief/trees/8ffd6ae95841/2026-10-11-word-counts-and-marked-previews/src/preview.js"},"output":"Read file /Users/alice/.local/state/splitbrief/trees/8ffd6ae95841/2026-10-11-word-counts-and-marked-previews/src/preview.js, lines 1-9\\n1: export function truncate(value, maxLength) {\\n2:   if (typeof value !== 'string') {\\n3:     throw new TypeError('value must be a string');\\n4:   }\\n5:   if (!Number.isSafeInteger(maxLength) || maxLength < 1) {\\n6:     throw new RangeError('maxLength must be a positive safe integer');\\n7:   }\\n8:   return value.slice(0, maxLength);\\n9: }"}}}
{"ts":"2026-10-11T13:57:09.431Z","kind":"event","type":"runner_call_activity","taskId":"T002","phase":"implementing","data":{"callId":"implementer-3","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727024337,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":434,"activityId":"implementer-3:tool:call_00_9rcxaynqzhmwd3bwvry296vy","stage":"completed","kind":"read","label":"reading src/preview.js","target":"src/preview.js","redacted":false,"rawAvailable":false,"expandId":"implementer-3:tool:call_00_9rcxaynqzhmwd3bwvry296vy"}}
{"ts":"2026-10-11T13:57:15.811Z","kind":"event","type":"runner_call_tool_use","taskId":"T002","phase":"implementing","data":{"callId":"implementer-3","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727024337,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":436,"stage":"done","toolUse":{"id":"call_00_2wge1tf6goxk0aq1jks95wlj","name":"edit","input":{"path":"/Users/alice/.local/state/splitbrief/trees/8ffd6ae95841/2026-10-11-word-counts-and-marked-previews/src/preview.js","oldString":"export function truncate(value, maxLength) {\\n  if (typeof value !== 'string') {\\n    throw new TypeError('value must be a string');\\n  }\\n  if (!Number.isSafeInteger(maxLength) || maxLength < 1) {\\n    throw new RangeError('maxLength must be a positive safe integer');\\n  }\\n  return value.slice(0, maxLength);\\n}","newString":"export function truncate(value, maxLength, suffix = '') {\\n  if (typeof value !== 'string') {\\n    throw new TypeError('value must be a string');\\n  }\\n  if (!Number.isSafeInteger(maxLength) || maxLength < 1) {\\n    throw new RangeError('maxLength must be a positive safe integer');\\n  }\\n  if (typeof suffix !== 'string') {\\n    throw new TypeError('suffix must be a string');\\n  }\\n  if (suffix.length > maxLength) {\\n    throw new RangeError('suffix must not be longer than maxLength');\\n  }\\n  if (value.length <= maxLength) {\\n    return value;\\n  }\\n  return value.slice(0, maxLength - suffix.length) + suffix;\\n}"},"output":"Edited src/preview.js (1 replacement)"}}}
{"ts":"2026-10-11T13:57:15.811Z","kind":"event","type":"runner_call_activity","taskId":"T002","phase":"implementing","data":{"callId":"implementer-3","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727024337,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":436,"activityId":"implementer-3:tool:call_00_2wge1tf6goxk0aq1jks95wlj","stage":"completed","kind":"write","label":"editing src/preview.js","target":"src/preview.js","redacted":false,"rawAvailable":false,"expandId":"implementer-3:tool:call_00_2wge1tf6goxk0aq1jks95wlj"}}
{"ts":"2026-10-11T13:57:15.841Z","kind":"event","type":"runner_call_tool_use","taskId":"T002","phase":"implementing","data":{"callId":"implementer-3","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727024337,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":437,"stage":"done","toolUse":{"id":"call_01_czqqhx6led5sg96jyox9o1zy","name":"edit","input":{"path":"/Users/alice/.local/state/splitbrief/trees/8ffd6ae95841/2026-10-11-word-counts-and-marked-previews/test/preview.test.js","oldString":"test('rejects non-string previews', () => {\\n  assert.throws(() => truncate(null, 3), TypeError);\\n});\\n\\ntest('rejects invalid maximum lengths', () => {\\n  for (const length of [0, -1, 1.5, '3', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {\\n    assert.throws(() => truncate('abc', length), RangeError);\\n  }\\n});","newString":"test('marks cut previews with a suffix', () => {\\n  assert.equal(truncate('abcdef', 4, '..'), 'ab..');\\n  assert.equal(truncate('abcdef', 3, '...'), '...');\\n  assert.equal(truncate('abcdef', 3), 'abc');\\n});\\n\\ntest('keeps short, exact-length, and empty previews with a suffix', () => {\\n  assert.equal(truncate('ab', 4, '..'), 'ab');\\n  assert.equal(truncate('abcd', 4, '..'), 'abcd');\\n  assert.equal(truncate('', 4, '..'), '');\\n});\\n\\ntest('rejects non-string previews', () => {\\n  assert.throws(() => truncate(null, 3), TypeError);\\n  assert.throws(() => truncate(null, 3, '..'), TypeError);\\n});\\n\\ntest('rejects invalid maximum lengths', () => {\\n  for (const length of [0, -1, 1.5, '3', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {\\n    assert.throws(() => truncate('abc', length), RangeError);\\n    assert.throws(() => truncate('abc', length, '..'), RangeError);\\n  }\\n});\\n\\ntest('rejects non-string suffixes', () => {\\n  assert.throws(() => truncate('a', 4, null), TypeError);\\n  assert.throws(() => truncate('a', 4, 42), TypeError);\\n});\\n\\ntest('rejects suffixes longer than the maximum length', () => {\\n  assert.throws(() => truncate('a', 2, '...'), RangeError);\\n});"},"output":"Edited test/preview.test.js (1 replacement)"}}}
{"ts":"2026-10-11T13:57:15.841Z","kind":"event","type":"runner_call_activity","taskId":"T002","phase":"implementing","data":{"callId":"implementer-3","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727024337,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":437,"activityId":"implementer-3:tool:call_01_czqqhx6led5sg96jyox9o1zy","stage":"completed","kind":"write","label":"editing test/preview.test.js","target":"test/preview.test.js","redacted":false,"rawAvailable":false,"expandId":"implementer-3:tool:call_01_czqqhx6led5sg96jyox9o1zy"}}
{"ts":"2026-10-11T13:57:18.858Z","kind":"event","type":"planner_text","phase":"implementing","data":{"text":"I updated \`truncate\` with the optional \`suffix\` parameter and added the requested node:test cases.\\n\\n{\\"status\\":\\"done\\",\\"filesChanged\\":[\\"src/preview.js\\",\\"test/preview.test.js\\"],\\"touchedNotSuggested\\":[],\\"notes\\":null,\\"decisions\\":[]}","role":"implementer","content":"markdown"}}
{"ts":"2026-10-11T13:57:18.936Z","kind":"event","type":"steerable_call","phase":"implementing","data":{}}
{"ts":"2026-10-11T13:57:19.008Z","kind":"event","type":"runner_call_completed","taskId":"T002","phase":"implementing","data":{"callId":"implementer-3","role":"implementer","backendKind":"cli","runnerName":"opencode","model":"opencode-go/deepseek-v4.1-flash","axes":["high"],"attempt":0,"invocationIdentity":{"version":1,"capturedAt":1791727024337,"runner":{"kind":"cli","id":"opencode"},"billing":{"posture":"unknown","basis":"unknown"}},"usageBoundary":"aggregate","sequence":442,"status":"completed","error":null,"partial":false,"startedAt":1791727024337,"endedAt":1791727039008,"durationMs":14671,"usage":{"inputTokens":6869,"outputTokens":1105,"cacheReadTokens":118912,"cacheCreateTokens":0,"reasoningTokens":13},"nativeSessionId":"ses_ed4bf433bffe6j7ebzmv48B3vx"}}
{"ts":"2026-10-11T13:57:19.106Z","kind":"event","type":"implementer_generate_done","taskId":"T002","phase":"implementing","data":{"file":"src/preview.js","duration":15018}}
{"ts":"2026-10-11T13:57:19.316Z","kind":"event","type":"task_completed","taskId":"T002","phase":"implementing","data":{"title":"Add optional suffix to truncate in src/preview.js","method":"local","retries":0,"duration":15385,"tool":"opencode","model":"opencode-go/deepseek-v4.1-flash","implementerProfile":"default"}}
`;

const spentB2ReplayEvents = SPENT_B2_REPLAY_LOG.trim()
  .split('\n')
  .map((line) => {
    const event = engineEventFromLogEntry(SessionLogEventEntrySchema.parse(JSON.parse(line)));
    if (event === null) throw new Error('Invalid recorded spent-b2 event');
    return event;
  });

const spentB2ReplayProjection: WorkflowFixtureProjection = {
  ...balanceSeatSwitchProjection,
  scenarioId: scenarioId('workflow-spent-b2-replay'),
  feature: 'Word counts and marked previews',
  events: spentB2ReplayEvents,
  config: {
    planner: { kind: 'cli', tool: 'claude-code', model: 'claude-opus-5-5', effort: 'high' },
    implementer: BALANCE_SWITCH_RUNNER,
    reviewer: { kind: 'cli', tool: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
  },
  atRest: {
    record: makeRunRecord({
      ref: { projectDir: VISUAL_FIXTURE_PROJECT_DIR, sessionId: 'visual-spent-b2-replay' },
      feature: 'Word counts and marked previews',
      startedAt: '2026-10-11T13:56:40.377Z',
      hydration: {
        kind: 'loaded',
        state: makeImplState(
          [
            makeTask({
              id: 'T001',
              title: 'Add wordCount to src/text.js',
              action: 'modify',
              suggestedFiles: ['src/text.js', 'test/text.test.js'],
              status: 'done',
            }),
            makeTask({
              id: 'T002',
              title: 'Add optional suffix to truncate in src/preview.js',
              action: 'modify',
              suggestedFiles: ['src/preview.js', 'test/preview.test.js'],
              status: 'done',
            }),
          ],
          {
            feature: 'Word counts and marked previews',
            startedAt: '2026-10-11T13:56:40.377Z',
            currentTaskIndex: 2,
            interruptedStep: {
              step: { kind: 'review', cycle: 0 },
              source: 'user',
              cut: 'boundary',
              at: '2026-10-11T13:57:19.316Z',
            },
            plannerTool: 'claude-code',
            plannerModel: 'claude-opus-5-5',
            implementerTool: 'opencode',
            implementerModel: 'opencode-go/deepseek-v4.1-flash',
            reviewerTool: 'codex',
            reviewerModel: 'gpt-6.1-sol',
          },
        ),
      },
      status: {
        kind: 'open',
        stop: { kind: 'stopped', on: { kind: 'paused', at: 'boundary' } },
        resumeAt: { kind: 'review', cycle: 0 },
      },
    }),
    log: spentB2ReplayEvents,
  },
};

/**
 * A plan seat that ran out on Codex and was moved onto Claude Code, the planner this fixture's
 * config names — so the header, which reads the seat of record, shows the seat after the swap.
 */
const planSeatSwappedProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_RECOVERY_PLAN_SWAPPED_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  get events(): EngineEvent[] {
    const issue = planSwappedRecoveryIssue();
    const halt = { phase: issue.phase, issue, action: 'switch-seat' } as const;
    return [
      { type: 'workflow_started', ts: FIXED_TS, phase: 'planning', feature: WORKFLOW_FEATURE },
      ...publishedEvents(FIXED_TS + 100, (bus) => {
        publishError({ bus, phase: issue.phase, message: issue.message, resetAt: issue.resetAt });
        publishRecoveryPrompted(
          { bus, phase: issue.phase },
          { projectDir: VISUAL_FIXTURE_PROJECT_DIR, sessionId: VISUAL_WORKFLOW_SESSION_ID },
          issue,
          {
            kind: 'planner',
            call: 'plan',
          },
        );
        publishRecoveryActionSelected({ bus, ...halt });
        publishRecoveryResolved({ bus, ...halt, outcome: 'continued' });
      }),
      {
        type: 'planner_status',
        ts: FIXED_TS + 500,
        phase: 'planning',
        status: 'running',
        tool: 'claude-code',
        model: 'claude-sonnet-4',
      },
    ];
  },
};

/** The seat the defect was seen on: Claude Code's Opus alias at max effort, planning. */
const CLAUDE_PLAN_SEAT = {
  kind: 'cli',
  tool: 'claude-code',
  model: 'opus',
  effort: 'max',
} as const;

/** One call of the Claude runner, named as it names itself: by its command, with the alias it ran. */
function claudePlanActivity(
  sequence: number,
  activity: Pick<EngineEventOf<'runner_call_activity'>, 'stage' | 'kind' | 'label'> & {
    readonly target?: string;
  },
): EngineEvent {
  return {
    type: 'runner_call_activity',
    ts: FIXED_TS + 100 + sequence * 10,
    phase: 'planning',
    callId: 'visual-claude-call',
    role: 'planner',
    backendKind: 'cli',
    runnerName: 'claude',
    model: CLAUDE_PLAN_SEAT.model,
    axes: seatAxisWords(CLAUDE_PLAN_SEAT),
    sequence,
    activityId: `visual-claude-call:${sequence}`,
    redacted: false,
    ...activity,
  };
}

/**
 * The planner's activity batch beside the rail and the sidebar that name the same seat, so the
 * three are read on one frame. The warning is there because a batch that carries one is the
 * widest header the transcript paints.
 */
const planActivityProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_PLAN_ACTIVITY_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  config: { planner: CLAUDE_PLAN_SEAT },
  events: [
    { type: 'workflow_started', ts: FIXED_TS, phase: 'planning', feature: WORKFLOW_FEATURE },
    {
      type: 'planner_status',
      ts: FIXED_TS + 50,
      phase: 'planning',
      status: 'running',
      tool: 'claude-code',
      model: 'opus',
      call: 'plan',
    },
    claudePlanActivity(1, {
      stage: 'completed',
      kind: 'read',
      label: 'reading CLAUDE.md',
      target: 'CLAUDE.md',
    }),
    claudePlanActivity(2, {
      stage: 'completed',
      kind: 'search',
      label: 'searching formatSeatIdentity',
      target: 'formatSeatIdentity',
    }),
    claudePlanActivity(3, {
      stage: 'warning',
      kind: 'warning',
      label: 'warning stderr: hook output truncated',
    }),
    claudePlanActivity(4, {
      stage: 'completed',
      kind: 'read',
      label: 'reading src/core/crew/identity.ts',
      target: 'src/core/crew/identity.ts',
    }),
    claudePlanActivity(5, {
      stage: 'started',
      kind: 'command',
      label: 'running command',
    }),
  ],
};

/** One call of a Claude Code build seat: a direct writer that narrates between its tool calls. */
const CLAUDE_BUILD_CALL = {
  phase: 'implementing',
  taskId: WORKFLOW_FIXTURE_TASK_ID,
  callId: 'visual-claude-build',
  role: 'implementer',
  backendKind: 'cli',
  runnerName: 'claude-code',
  model: CLAUDE_PLAN_SEAT.model,
  axes: seatAxisWords(CLAUDE_PLAN_SEAT),
  attempt: 0,
} as const;

const implementationExtractedCodeProjection: WorkflowFixtureProjection = {
  ...implementationProjection,
  scenarioId: scenarioId('workflow-implementation-extracted-code'),
  sidebarVisible: false,
  events: [
    ...implementationProjection.events.slice(0, 3),
    ...JSON.stringify(
      {
        version: 'file-bundle-v1',
        files: [
          {
            path: WORKFLOW_FIXTURE_REVIEW_FILE,
            content: '# Load config\n__init__(*args)\n<!-- keep -->\n`code`\n- x\n1. value',
          },
        ],
      },
      null,
      2,
    )
      .split('\n')
      .map(
        (line, index): EngineEvent => ({
          type: 'planner_text',
          ts: FIXED_TS + 200 + index,
          phase: 'implementing',
          role: 'implementer',
          content: 'plain',
          text: `${line}\n`,
        }),
      ),
  ],
};

/** Build narration as a real Claude Code call streamed it: each message on its own rows, once. */
const implementationNarrationProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_IMPLEMENTATION_NARRATION_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  config: { implementer: CLAUDE_PLAN_SEAT },
  events: [
    { type: 'workflow_started', ts: FIXED_TS, phase: 'implementing', feature: WORKFLOW_FEATURE },
    FIXTURE_TASKS_PLANNED,
    {
      type: 'task_started',
      ts: FIXED_TS + 100,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      title: WORKFLOW_FIXTURE_TEXT.implementationTask,
      index: 0,
      total: 3,
      file: WORKFLOW_FIXTURE_REVIEW_FILE,
      files: [WORKFLOW_FIXTURE_REVIEW_FILE, WORKFLOW_FIXTURE_SECOND_FILE],
      action: 'modify',
      tool: 'claude-code',
      model: CLAUDE_PLAN_SEAT.model,
      axes: seatAxisWords(CLAUDE_PLAN_SEAT),
    },
    {
      type: 'implementer_generate_running',
      ts: FIXED_TS + 150,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      file: WORKFLOW_FIXTURE_REVIEW_FILE,
    },
    { type: 'runner_call_started', ts: FIXED_TS + 160, ...CLAUDE_BUILD_CALL, sequence: 0 },
    {
      type: 'planner_text',
      ts: FIXED_TS + 200,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      text: "Using the brief's steps directly. I start with orientation: the fixture size, the two comment sites, and the git state.",
    },
    {
      type: 'runner_call_activity',
      ts: FIXED_TS + 300,
      ...CLAUDE_BUILD_CALL,
      sequence: 1,
      activityId: 'visual-claude-build:1',
      stage: 'completed',
      kind: 'read',
      label: `reading ${WORKFLOW_FIXTURE_SECOND_FILE}`,
      target: WORKFLOW_FIXTURE_SECOND_FILE,
      redacted: false,
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 400,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      text: 'I check the `fixture` in [src/registry.ts](file:///tmp/src/registry.ts) before I edit it.',
    },
  ],
};

const COPILOT_BUILD_SEAT = { kind: 'cli', tool: 'copilot', model: undefined } as const;
const COPILOT_BUILD_IDENTITY = {
  backendKind: COPILOT_BUILD_SEAT.kind,
  model: COPILOT_BUILD_SEAT.model,
  axes: seatAxisWords(COPILOT_BUILD_SEAT),
};

const nativeBuildFinalTextProjection: WorkflowFixtureProjection = {
  ...implementationNarrationProjection,
  scenarioId: scenarioId('workflow-native-build-final-text'),
  config: { implementer: COPILOT_BUILD_SEAT },
  events: [
    ...implementationNarrationProjection.events
      .slice(0, 4)
      .map(
        (event): EngineEvent =>
          event.type === 'task_started'
            ? { ...event, ...COPILOT_BUILD_IDENTITY, tool: COPILOT_BUILD_SEAT.tool }
            : event,
      ),
    {
      type: 'runner_call_started',
      ts: FIXED_TS + 160,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      callId: 'visual-copilot-build',
      role: 'implementer',
      runnerName: COPILOT_BUILD_SEAT.tool,
      ...COPILOT_BUILD_IDENTITY,
      attempt: 0,
      sequence: 0,
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 200,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      text: 'The greeting now keeps its final newline.',
    },
  ],
};

const implementationSubagentTextProjection: WorkflowFixtureProjection = {
  ...implementationNarrationProjection,
  scenarioId: WORKFLOW_IMPLEMENTATION_SUBAGENT_TEXT_ID,
  events: [
    { type: 'workflow_started', ts: FIXED_TS, phase: 'implementing', feature: WORKFLOW_FEATURE },
    { ...FIXTURE_TASKS_PLANNED, total: 1, tasks: FIXTURE_TASKS_PLANNED.tasks.slice(0, 1) },
    {
      type: 'task_started',
      ts: FIXED_TS + 100,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      title: WORKFLOW_FIXTURE_TEXT.implementationTask,
      index: 0,
      total: 1,
      file: WORKFLOW_FIXTURE_REVIEW_FILE,
      files: [WORKFLOW_FIXTURE_REVIEW_FILE, WORKFLOW_FIXTURE_SECOND_FILE],
      action: 'modify',
      tool: 'claude-code',
      model: CLAUDE_PLAN_SEAT.model,
      axes: seatAxisWords(CLAUDE_PLAN_SEAT),
    },
    {
      type: 'implementer_generate_running',
      ts: FIXED_TS + 150,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      file: WORKFLOW_FIXTURE_REVIEW_FILE,
    },
    { type: 'runner_call_started', ts: FIXED_TS + 160, ...CLAUDE_BUILD_CALL, sequence: 0 },
    {
      type: 'planner_text',
      ts: FIXED_TS + 200,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      text: 'Checking ',
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 210,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      text: 'test',
    },
    {
      type: 'runner_call_activity',
      ts: FIXED_TS + 220,
      ...CLAUDE_BUILD_CALL,
      sequence: 1,
      activityId: 'visual-claude-build:1',
      stage: 'completed',
      kind: 'task',
      label: 'task Task',
      redacted: false,
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 300,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      continues: true,
      text: 's',
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 310,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      subagentId: 'toolu_a',
      text: 'Found 3.',
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 400,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      text: 'Done.',
    },
  ],
};

// Two sub-agents speak at the same time: `toolu_b` speaks while `toolu_a` holds the end of a word.
const implementationParallelSubagentsProjection: WorkflowFixtureProjection = {
  ...implementationSubagentTextProjection,
  scenarioId: WORKFLOW_IMPLEMENTATION_PARALLEL_SUBAGENTS_ID,
  events: [
    ...implementationSubagentTextProjection.events.slice(0, 5),
    {
      type: 'planner_text',
      ts: FIXED_TS + 200,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      text: 'Checking.',
    },
    {
      type: 'runner_call_activity',
      ts: FIXED_TS + 210,
      ...CLAUDE_BUILD_CALL,
      sequence: 1,
      activityId: 'visual-claude-build:1',
      stage: 'started',
      kind: 'task',
      label: 'task Task',
      redacted: false,
    },
    {
      type: 'runner_call_activity',
      ts: FIXED_TS + 220,
      ...CLAUDE_BUILD_CALL,
      sequence: 2,
      activityId: 'visual-claude-build:2',
      stage: 'started',
      kind: 'task',
      label: 'task Task',
      redacted: false,
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 300,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      subagentId: 'toolu_a',
      text: 'Reading the test',
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 310,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      subagentId: 'toolu_b',
      text: 'Looking at it.',
    },
    {
      type: 'runner_call_activity',
      ts: FIXED_TS + 320,
      ...CLAUDE_BUILD_CALL,
      sequence: 3,
      activityId: 'visual-claude-build:3',
      stage: 'completed',
      kind: 'read',
      label: `reading ${WORKFLOW_FIXTURE_SECOND_FILE}`,
      target: WORKFLOW_FIXTURE_SECOND_FILE,
      redacted: false,
    },
    {
      type: 'runner_call_activity',
      ts: FIXED_TS + 330,
      ...CLAUDE_BUILD_CALL,
      sequence: 4,
      activityId: 'visual-claude-build:2',
      stage: 'completed',
      kind: 'task',
      label: 'task Task',
      redacted: false,
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 340,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      continues: true,
      subagentId: 'toolu_a',
      text: 's',
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 350,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      subagentId: 'toolu_a',
      text: 'Found 3.',
    },
    {
      type: 'runner_call_activity',
      ts: FIXED_TS + 360,
      ...CLAUDE_BUILD_CALL,
      sequence: 5,
      activityId: 'visual-claude-build:1',
      stage: 'completed',
      kind: 'task',
      label: 'task Task',
      redacted: false,
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 400,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      text: 'Done.',
    },
  ],
};

const COMMAND_CODE_BUILD_SEAT = {
  kind: 'cli',
  tool: 'command-code',
  model: 'deepseek/deepseek-v4-flash',
} as const;

// The first three turns of the 1.88.0 stream fixture, the calls inside the run, go through the
// production parser and event projection, so the rows show what the engine makes of them.
function commandCodeBuildFrameEvents(): EngineEvent[] {
  const events: EngineEvent[] = [];
  const rootDir = resolve(VISUAL_FIXTURE_PROJECT_DIR);
  const recorder = createRunnerCallRecorder({
    context: {
      callId: 'visual-command-code-build',
      role: 'implementer',
      backendKind: 'cli',
      runnerName: COMMAND_CODE_BUILD_SEAT.tool,
      model: COMMAND_CODE_BUILD_SEAT.model,
      axes: seatAxisWords(COMMAND_CODE_BUILD_SEAT),
      attempt: 0,
      taskId: WORKFLOW_FIXTURE_TASK_ID,
    },
    onEvent: (event) => {
      events.push(
        ...projectRunnerCallEvents(
          { ...event, ts: FIXED_TS + 300 + events.length },
          { rootDir, phase: 'implementing', sequence: events.length },
        ),
      );
    },
  });
  const lines = readFileSync(
    new URL('../../../fixtures/typed-output/command-code-1.88.0.jsonl', import.meta.url),
    'utf8',
  )
    .replaceAll('<project>', rootDir)
    .split('\n');
  for (const line of lines.slice(
    0,
    lines.findIndex((line) => line.includes('"turnNumber":4')),
  )) {
    for (const event of commandCodeProtocolEvents(line)) recordCliProtocolEvent(recorder, event);
  }
  return events.filter((event) => event.type === 'runner_call_activity');
}

/** A Command Code build call: its rows name the file it read and edited and the command it ran. */
const implementationCommandCodeProjection: WorkflowFixtureProjection = {
  ...implementationNarrationProjection,
  scenarioId: WORKFLOW_IMPLEMENTATION_COMMAND_CODE_ID,
  config: { implementer: COMMAND_CODE_BUILD_SEAT },
  events: [
    ...implementationNarrationProjection.events.slice(0, 2),
    {
      type: 'task_started',
      ts: FIXED_TS + 100,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      title: WORKFLOW_FIXTURE_TEXT.implementationTask,
      index: 0,
      total: 3,
      file: WORKFLOW_FIXTURE_REVIEW_FILE,
      files: [WORKFLOW_FIXTURE_REVIEW_FILE, WORKFLOW_FIXTURE_SECOND_FILE],
      action: 'modify',
      tool: COMMAND_CODE_BUILD_SEAT.tool,
      model: COMMAND_CODE_BUILD_SEAT.model,
      axes: seatAxisWords(COMMAND_CODE_BUILD_SEAT),
    },
    {
      type: 'implementer_generate_running',
      ts: FIXED_TS + 150,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      file: WORKFLOW_FIXTURE_REVIEW_FILE,
    },
    ...commandCodeBuildFrameEvents(),
  ],
};

const implementationAdjacentNarrationProjection: WorkflowFixtureProjection = {
  ...implementationNarrationProjection,
  scenarioId: WORKFLOW_IMPLEMENTATION_ADJACENT_NARRATION_ID,
  events: [
    ...implementationNarrationProjection.events.filter(
      (event) => event.type !== 'runner_call_activity' && event.type !== 'planner_text',
    ),
    {
      type: 'planner_text',
      ts: FIXED_TS + 200,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      text: 'I checked the `fixture` in [src/fixture.ts](file:///Users/x',
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 220,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      text: '/.local/state/splitbrief/trees/42',
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 240,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      text: '/run/src/fixture.ts).',
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 400,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      messageStart: true,
      text: 'The gallery has an uncommitted change.',
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 500,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      messageStart: true,
      text: 'I run the two brief checks now.',
    },
  ],
};

/** In a real run, the build seat fenced its hand-back report in a json code block. */
const implementationFencedHandBackProjection: WorkflowFixtureProjection = {
  ...implementationNarrationProjection,
  scenarioId: WORKFLOW_IMPLEMENTATION_FENCED_HANDBACK_ID,
  events: [
    ...implementationNarrationProjection.events.slice(0, -1),
    {
      type: 'planner_text',
      ts: FIXED_TS + 400,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      text: 'Both sites read the `fixture` in [src/row.ts](file:///tmp/src/row.ts).',
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 410,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      text: [
        '\n',
        '```json',
        '{"status":"done","filesChanged":["src/row.ts"],"touchedNotSuggested":[],"notes":null}',
        '```',
      ].join('\n'),
    },
  ],
};

const UNCLOSED_QUOTE_HAND_BACK = redactSecrets(
  [
    'The test pins that first password: "abc stays masked.',
    JSON.stringify({
      status: 'done',
      filesChanged: ['src/row.ts'],
      touchedNotSuggested: [],
      notes: null,
      decisions: [{ what: 'Kept the row label', why: 'The brief names it' }],
    }),
  ].join('\n'),
);
const UNCLOSED_QUOTE_HAND_BACK_TEXT = `\n\n${UNCLOSED_QUOTE_HAND_BACK}`;

/** The build seat's hand-back prose leaves a quote open after a password key, then reports. */
const implementationHandBackUnclosedQuoteProjection: WorkflowFixtureProjection = {
  ...implementationFencedHandBackProjection,
  scenarioId: WORKFLOW_IMPLEMENTATION_HANDBACK_UNCLOSED_QUOTE_ID,
  events: [
    ...implementationFencedHandBackProjection.events.slice(0, -1),
    {
      type: 'planner_text',
      ts: FIXED_TS + 410,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      text: UNCLOSED_QUOTE_HAND_BACK_TEXT.slice(0, WORKFLOW_FIXTURE_BOUNDS.maxStringLength),
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 410,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      text: UNCLOSED_QUOTE_HAND_BACK_TEXT.slice(WORKFLOW_FIXTURE_BOUNDS.maxStringLength),
    },
  ],
};

const CONTINUOUS_BRIEFS = [
  { id: taskId('T001'), title: 'Report replenishment needs', index: 0, file: 'src/report.js' },
  { id: taskId('T002'), title: 'Receive stock deliveries', index: 1, file: 'src/orders.js' },
  {
    id: taskId('T003'),
    title: 'Test the receiving flow',
    index: 2,
    file: 'test/receiving.test.js',
  },
] as const;

const continuousTranscriptProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-continuous-transcript'),
  feature: 'Restock planning and receiving',
  inputMode: 'normal',
  sidebarVisible: true,
  config: { implementer: CLAUDE_PLAN_SEAT },
  events: [
    {
      type: 'workflow_started',
      ts: FIXED_TS,
      phase: 'planning',
      feature: 'Restock planning and receiving',
    },
    {
      type: 'user_message',
      ts: FIXED_TS + 10,
      phase: 'planning',
      text: 'Add restock planning and receiving.',
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 20,
      phase: 'planning',
      content: 'markdown',
      text: 'Keep stock changes atomic and test missing catalog entries.',
    },
    { type: 'plan_approved', ts: FIXED_TS + 50, phase: 'reviewing-plan' },
    {
      type: 'tasks_planned',
      ts: FIXED_TS + 60,
      phase: 'implementing',
      total: 3,
      tasks: CONTINUOUS_BRIEFS.map((brief) => ({ ...brief, action: 'modify' })),
    },
    {
      ...orphanBriefStarted(CONTINUOUS_BRIEFS[0], FIXED_TS + 100),
      tool: 'claude-code',
      model: CLAUDE_PLAN_SEAT.model,
      axes: ['max'],
    },
    {
      type: 'implementer_generate_running',
      ts: FIXED_TS + 110,
      phase: 'implementing',
      taskId: taskId('T001'),
      file: 'src/report.js',
    },
    ...['README.md', 'src/items.js', 'src/report.js', 'test/report.test.js', 'src/stock.js'].map(
      (target, index): EngineEvent => ({
        type: 'runner_call_activity',
        ts: FIXED_TS + 120 + index,
        ...CLAUDE_BUILD_CALL,
        taskId: taskId('T001'),
        callId: 'visual-continuous-build-1',
        sequence: index + 1,
        activityId: `visual-continuous-build-1:${index + 1}`,
        stage: 'completed',
        kind: 'read',
        label: `reading ${target}`,
        target,
        redacted: false,
      }),
    ),
    ...[
      'Implemented `lowStockItems` and `restockPlan` in',
      ' [src/report.js](file:///Users/x',
      '/.local/state/splitbrief/trees/42',
      '/run/src/report.js)',
      ' and added tests.\n',
      '\n{"status":"done","filesChanged":["src/report.js","test/report.test.js"],"touchedNotSuggested":[],"notes":null,"decisions":[]}\n',
    ].map(
      (text, index): EngineEvent => ({
        type: 'planner_text',
        ts: FIXED_TS + 200 + index,
        phase: 'implementing',
        role: 'implementer',
        content: 'markdown',
        text,
      }),
    ),
    {
      type: 'validate',
      ts: FIXED_TS + 300,
      phase: 'validating-task',
      taskId: taskId('T001'),
      status: 'done',
      passed: true,
      stages: { typecheck: true, lint: true, test: true },
      duration: 1_800,
    },
    {
      type: 'checks_run',
      ts: FIXED_TS + 310,
      phase: 'validating-task',
      taskId: taskId('T001'),
      results: [{ id: 'C1', status: 'pass' }],
    },
    {
      type: 'full_suite',
      ts: FIXED_TS + 315,
      phase: 'implementing',
      moment: 'brief',
      id: 'V1',
      command: 'npm test',
      status: 'done',
      passed: true,
      duration: 1_000,
    },
    {
      type: 'warning',
      ts: FIXED_TS + 320,
      phase: 'implementing',
      message: 'Keep the stock warning in the completed brief.',
    },
    {
      type: 'implementer_generate_done',
      ts: FIXED_TS + 330,
      phase: 'implementing',
      taskId: taskId('T001'),
      file: 'src/report.js',
      files: ['src/report.js', 'test/report.test.js'],
      duration: 3_000,
      diff: '@@ -1 +1 @@\n-export const report = [];\n+export const lowStockItems = [];',
      linesAdded: 1,
      linesRemoved: 1,
    },
    {
      ...fixtureBriefPassed(CONTINUOUS_BRIEFS[0], FIXED_TS + 400),
      tool: 'claude-code',
      model: CLAUDE_PLAN_SEAT.model,
    },
    {
      ...orphanBriefStarted(CONTINUOUS_BRIEFS[1], FIXED_TS + 500),
      tool: 'claude-code',
      model: CLAUDE_PLAN_SEAT.model,
      axes: ['max'],
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 520,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      text: 'Added atomic delivery receipts.',
    },
    {
      ...fixtureBriefPassed(CONTINUOUS_BRIEFS[1], FIXED_TS + 600),
      tool: 'claude-code',
      model: CLAUDE_PLAN_SEAT.model,
    },
    {
      ...orphanBriefStarted(CONTINUOUS_BRIEFS[2], FIXED_TS + 700),
      tool: 'claude-code',
      model: CLAUDE_PLAN_SEAT.model,
      axes: ['max'],
    },
    {
      type: 'implementer_generate_running',
      ts: FIXED_TS + 710,
      phase: 'implementing',
      taskId: taskId('T003'),
      file: 'test/receiving.test.js',
    },
    {
      type: 'runner_call_started',
      ts: FIXED_TS + 715,
      ...CLAUDE_BUILD_CALL,
      taskId: taskId('T003'),
      callId: 'visual-continuous-build-3',
      sequence: 0,
    },
    {
      type: 'runner_call_activity',
      ts: FIXED_TS + 720,
      ...CLAUDE_BUILD_CALL,
      taskId: taskId('T003'),
      callId: 'visual-continuous-build-3',
      sequence: 1,
      activityId: 'visual-continuous-build-3:1',
      stage: 'started',
      kind: 'command',
      label: 'running npm test',
      target: 'npm test',
      redacted: false,
    },
    {
      type: 'planner_text',
      ts: FIXED_TS + 730,
      phase: 'implementing',
      role: 'implementer',
      content: 'markdown',
      text: 'Checking `receiveDelivery` before the receiving flow tests.',
    },
  ],
};

const STOPPED_RUN_EVENTS: readonly EngineEvent[] = [
  {
    type: 'workflow_started',
    ts: FIXED_TS,
    phase: 'implementing',
    feature: WORKFLOW_FEATURE,
  },
  FIXTURE_TASKS_PLANNED,
  {
    type: 'task_started',
    ts: FIXED_TS + 100,
    phase: 'implementing',
    taskId: WORKFLOW_FIXTURE_TASK_ID,
    title: WORKFLOW_FIXTURE_TEXT.implementationTask,
    index: 0,
    total: 3,
    file: WORKFLOW_FIXTURE_REVIEW_FILE,
    files: [WORKFLOW_FIXTURE_REVIEW_FILE, WORKFLOW_FIXTURE_SECOND_FILE],
    action: 'modify',
    tool: 'ollama',
    model: FIXED_RUNNER_MODEL,
  },
];

const pausedMidBriefProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_PAUSED_MID_BRIEF_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  events: [
    ...STOPPED_RUN_EVENTS,
    {
      type: 'turn_interrupted',
      ts: FIXED_TS + 101,
      phase: 'implementing',
      source: 'user',
      at: 'mid-step',
      step: { kind: 'brief', taskId: WORKFLOW_FIXTURE_TASK_ID, attempt: 0 },
    },
  ],
  stop: {
    intent: 'stop-now',
    phase: 'parked',
    parked: {
      kind: 'mid-brief',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      kept: [WORKFLOW_FIXTURE_REVIEW_FILE],
    },
  },
};

/**
 * The same stop with BUILD saved to another tool while the brief ran: the run goes on with the cut
 * call, so the header and the sidebar name the seat the brief runs on, not the saved one.
 */
const pausedCutSeatProjection: WorkflowFixtureProjection = {
  ...pausedMidBriefProjection,
  scenarioId: WORKFLOW_PAUSED_CUT_SEAT_ID,
  sidebarVisible: true,
  config: { implementer: { kind: 'cli', tool: 'codex', model: 'gpt-6-astra' } },
};

const RESUMED_REPORT_TEXT = JSON.stringify({
  status: 'done',
  filesChanged: [WORKFLOW_FIXTURE_SECOND_FILE],
  touchedNotSuggested: [],
  notes: null,
  decisions: [],
});

/**
 * A stop cut the brief after it wrote both its files; the continued call found that work complete
 * and changed nothing more, though the implementer's own report named only one of the two files.
 */
const resumedKeptWorkProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_RESUMED_KEPT_WORK_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  events: [
    ...STOPPED_RUN_EVENTS,
    {
      type: 'turn_interrupted',
      ts: FIXED_TS + 101,
      phase: 'implementing',
      source: 'user',
      at: 'mid-step',
      step: { kind: 'brief', taskId: WORKFLOW_FIXTURE_TASK_ID, attempt: 0 },
    },
    { type: 'workflow_resumed', ts: FIXED_TS + 30_000, phase: 'implementing' },
    {
      type: 'planner_text',
      ts: FIXED_TS + 30_400,
      phase: 'implementing',
      role: 'implementer',
      text: RESUMED_REPORT_TEXT,
    },
    {
      type: 'implementer_generate_done',
      ts: FIXED_TS + 30_500,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      file: WORKFLOW_FIXTURE_REVIEW_FILE,
      files: [],
      duration: 1_200,
      noChange: true,
      kept: [WORKFLOW_FIXTURE_REVIEW_FILE, WORKFLOW_FIXTURE_SECOND_FILE],
    },
    {
      type: 'task_completed',
      ts: FIXED_TS + 31_000,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      title: WORKFLOW_FIXTURE_TEXT.implementationTask,
      method: 'local',
      retries: 0,
      duration: 1_800,
    },
  ],
};

/**
 * A continue put back the park of a brief that the stop cut, as `initializeWorkflow` does before it
 * publishes `workflow_resumed`: one SPLITBRIEF row says so, and the brief goes on from that work.
 */
const resumedCutBriefProjection: WorkflowFixtureProjection = {
  ...resumedKeptWorkProjection,
  scenarioId: scenarioId('workflow-resumed-cut-brief'),
  events: [
    ...resumedKeptWorkProjection.events.flatMap((event): EngineEvent[] =>
      event.type === 'workflow_resumed'
        ? [
            {
              type: 'info',
              ts: event.ts - 1,
              phase: event.phase,
              message: `${WORKFLOW_FIXTURE_TASK_ID} continues where the stop left it.`,
            },
            event,
          ]
        : [event],
    ),
    ...nextFixtureBuild(FIXED_TS + 31_001),
  ],
};

const briefCompletedAtBoundary: EngineEvent = {
  type: 'task_completed',
  ts: FIXED_TS + 600,
  phase: 'implementing',
  taskId: WORKFLOW_FIXTURE_TASK_ID,
  title: WORKFLOW_FIXTURE_TEXT.implementationTask,
  method: 'local',
  retries: 0,
  duration: 500,
};

const pausedBoundaryProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_PAUSED_BOUNDARY_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  events: [
    ...STOPPED_RUN_EVENTS,
    briefCompletedAtBoundary,
    {
      type: 'turn_interrupted',
      ts: FIXED_TS + 601,
      phase: 'implementing',
      source: 'user',
      at: 'boundary',
      step: { kind: 'brief', taskId: WORKFLOW_FIXTURE_TASK_ID_2, attempt: 0 },
    },
  ],
  stop: {
    intent: 'pause-after-brief',
    phase: 'parked',
    parked: { kind: 'boundary', taskId: WORKFLOW_FIXTURE_TASK_ID },
  },
};

const taskReviewBoundaryPark = {
  type: 'turn_interrupted',
  ts: FIXED_TS + 601,
  phase: 'implementing',
  source: 'user',
  at: 'boundary',
  step: { kind: 'review', cycle: 0 },
  cause: 'seat-change',
} as const satisfies EngineEvent;

const pausedBeforeTaskReviewProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-paused-before-task-review'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  config: { workflow: { review: 'task' } },
  events: [...STOPPED_RUN_EVENTS, briefCompletedAtBoundary, taskReviewBoundaryPark],
  get atRest() {
    return stoppedFixtureRoute(
      'paused-before-task-review',
      makeWorkflowState({
        feature: this.feature,
        phase: 'implementing',
        tasks: FIXTURE_TASKS_PLANNED.tasks.map(({ id, title }) =>
          makeTask({ id, title, status: id === WORKFLOW_FIXTURE_TASK_ID ? 'done' : 'pending' }),
        ),
        currentTaskIndex: 1,
        pendingScheduledReview: { afterTaskId: WORKFLOW_FIXTURE_TASK_ID },
        interruptedStep: {
          step: taskReviewBoundaryPark.step,
          source: taskReviewBoundaryPark.source,
          cut: taskReviewBoundaryPark.at,
          at: new Date(taskReviewBoundaryPark.ts).toISOString(),
        },
      }),
      this.events,
    );
  },
};

const completionBoundaryPark = {
  ...taskReviewBoundaryPark,
  step: { kind: 'completion' },
} as const satisfies EngineEvent;

const pausedBeforeCompletionProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-paused-before-completion'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  config: { reviewer: 'none', workflow: { isolation: 'none' } },
  events: [
    ...STOPPED_RUN_EVENTS.map((event) => {
      if (event.type === 'tasks_planned') return { ...event, tasks: event.tasks.slice(0, 1) };
      if (event.type === 'task_started') return { ...event, total: 1 };
      return event;
    }),
    briefCompletedAtBoundary,
    completionBoundaryPark,
  ],
  get atRest() {
    return stoppedFixtureRoute(
      'paused-before-completion',
      makeWorkflowState({
        feature: this.feature,
        phase: 'implementing',
        tasks: [
          makeTask({
            id: WORKFLOW_FIXTURE_TASK_ID,
            title: WORKFLOW_FIXTURE_TEXT.implementationTask,
            status: 'done',
          }),
        ],
        currentTaskIndex: 1,
        reviewerSeat: 'none',
        workspace: {
          kind: 'checkout',
          path: VISUAL_FIXTURE_PROJECT_DIR,
          base: { snapshotId: 'baseline', head: null },
        },
        interruptedStep: {
          step: completionBoundaryPark.step,
          source: completionBoundaryPark.source,
          cut: completionBoundaryPark.at,
          at: new Date(completionBoundaryPark.ts).toISOString(),
        },
      }),
      this.events,
    );
  },
};

const stoppingProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_STOPPING_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  events: STOPPED_RUN_EVENTS,
  stop: { intent: 'stop-now', phase: 'settling' },
};

const stopSteerRefusedProjection: WorkflowFixtureProjection = {
  ...stoppingProjection,
  scenarioId: scenarioId('workflow-stop-steer-refused'),
};

function claudeSystemFrame(subtype: string, fields: Record<string, unknown> = {}) {
  return { type: 'system', subtype, ...fields };
}

function claudeRetryFrame(attempt: number, delayMs: number) {
  return claudeSystemFrame('api_retry', {
    attempt,
    max_retries: 10,
    retry_delay_ms: delayMs,
    error_status: 529,
    error: 'overloaded',
  });
}

function claudeMessageFrames(text: string, toolUse?: Record<string, unknown>) {
  return [
    { type: 'stream_event', event: { type: 'message_start', message: { content: [] } } },
    {
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
    },
    {
      type: 'assistant',
      message: { content: [{ type: 'text', text }, ...(toolUse === undefined ? [] : [toolUse])] },
    },
  ];
}

// A whole Claude Code plan call as the CLI prints it: session hooks, init, status and
// thinking-token estimates around a read, a retry of the next request and the fallback model that
// answered it, the closing message and the terminal result.
const CLAUDE_PLAN_FRAMES = [
  claudeSystemFrame('hook_started', { hook_id: 'hook-1', hook_name: 'SessionStart:startup' }),
  claudeSystemFrame('hook_response', { hook_id: 'hook-1', outcome: 'success', exit_code: 0 }),
  claudeSystemFrame('init', { model: 'claude-sonnet-4' }),
  claudeSystemFrame('status', { status: 'requesting' }),
  claudeSystemFrame('thinking_tokens', { estimated_tokens: 40, estimated_tokens_delta: 40 }),
  ...claudeMessageFrames(WORKFLOW_FIXTURE_TEXT.planningNarration, {
    type: 'tool_use',
    id: 'read-parser',
    name: 'Read',
    input: { file_path: WORKFLOW_FIXTURE_TEXT.planningRead },
  }),
  claudeSystemFrame('status', { status: 'requesting' }),
  claudeRetryFrame(2, 4000),
  claudeSystemFrame('model_fallback', {
    trigger: 'overloaded',
    original_model: 'claude-sonnet-4',
    fallback_model: 'claude-haiku-4-5',
    content: 'Sonnet 4 is overloaded · using Haiku 4.5 for this turn',
  }),
  claudeSystemFrame('thinking_tokens', { estimated_tokens: 80, estimated_tokens_delta: 40 }),
  ...claudeMessageFrames(WORKFLOW_FIXTURE_TEXT.planningReply),
  claudeSystemFrame('task_notification', { task_id: 'task-1', status: 'completed', summary: '' }),
  { type: 'result', result: WORKFLOW_FIXTURE_TEXT.planningReply },
];

// The frames run through the production stream handler and event projection, so the transcript
// shows what the engine makes of them. Only narration and activity paint rows; the rest are dropped.
function claudePlanFrameEvents(): EngineEvent[] {
  const events: EngineEvent[] = [];
  const stamp = (): number => FIXED_TS + 300 + events.length;
  const adapter = claudeCodePlannerAdapter;
  const parse = adapter.createParser?.() ?? adapter.parse;
  const forwardText = createCliTextForwarder((text, opts) => {
    events.push({
      type: 'planner_text',
      ts: stamp(),
      phase: 'planning',
      text,
      content: 'markdown',
      ...(opts?.messageStart === true && { messageStart: true }),
    });
  });
  const recorder = createRunnerCallRecorder({
    context: {
      callId: 'visual-claude-plan-001',
      role: 'planner',
      backendKind: 'cli',
      runnerName: 'claude',
      model: BASE_PLANNER.model,
      axes: seatAxisWords(BASE_PLANNER),
      attempt: 1,
    },
    onEvent: (event) => {
      events.push(
        ...projectRunnerCallEvents(
          { ...event, ts: stamp() },
          { rootDir: VISUAL_FIXTURE_PROJECT_DIR, phase: 'planning', sequence: events.length },
        ),
      );
      if (event.type === 'call_text_delta') forwardText(event);
    },
  });
  for (const frame of CLAUDE_PLAN_FRAMES) {
    for (const event of parse(JSON.stringify({ session_id: 'visual-claude-session', ...frame }))) {
      recordCliProtocolEvent(recorder, event);
    }
  }
  return events.filter(
    (event) => event.type === 'planner_text' || event.type === 'runner_call_activity',
  );
}

const planningClaudeFramesProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_PLANNING_CLAUDE_FRAMES_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  events: [
    {
      type: 'workflow_started',
      ts: FIXED_TS,
      phase: 'planning',
      feature: WORKFLOW_FEATURE,
    },
    {
      type: 'planner_status',
      ts: FIXED_TS + 100,
      phase: 'planning',
      status: 'running',
      tool: 'claude-code',
      model: 'claude-sonnet-4',
      call: 'plan',
    },
    ...claudePlanFrameEvents(),
  ],
};

/**
 * A plan narration whose table cell and indented code line each hold a path that the wrap cuts at
 * 60x18, with the pieces each cut shows. The other cell holds its path whole.
 */
export const CUT_PATHS_TEXT = Object.freeze({
  cut: [
    [
      'src/features/workflow/components/approval-prompt/confirm.ts',
      ['src/features/workflow/components/', 'approval-prompt/confirm.ts'],
    ],
    [
      'src/features/workflow/conversation-rows/markdown-rows/window.test.ts',
      ['src/features/workflow/conversation-rows/markdown-r', 'ows/window.test.ts'],
    ],
  ] as const,
  whole: 'src/app/run.ts',
});

const planningCutPathsProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-planning-cut-paths'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  events: [
    { type: 'workflow_started', ts: FIXED_TS, phase: 'planning', feature: WORKFLOW_FEATURE },
    {
      type: 'planner_status',
      ts: FIXED_TS + 100,
      phase: 'planning',
      status: 'running',
      tool: 'claude-code',
      model: 'claude-sonnet-4',
      call: 'plan',
    },
    ...[
      'The plan changes one file and runs one test.\n\n| File | Reads |\n|---|---|\n',
      `| ${CUT_PATHS_TEXT.cut[0][0]} | ${CUT_PATHS_TEXT.whole} |\n\n`,
      `\`\`\`\nnpx vitest run \\\n    ${CUT_PATHS_TEXT.cut[1][0]}\n\`\`\``,
    ].map(
      (text, index): EngineEvent => ({
        type: 'planner_text',
        ts: FIXED_TS + 200 + index,
        phase: 'planning',
        content: 'markdown',
        text,
      }),
    ),
  ],
};

/** A codex planning call's context, as the CLI planner stamps it on every call event. */
function codexPlanCall(callId: string, attempt: number) {
  return {
    callId,
    role: 'planner',
    backendKind: 'cli',
    runnerName: CODEX_PLAN_SEAT.tool,
    model: CODEX_PLAN_SEAT.model,
    axes: seatAxisWords(CODEX_PLAN_SEAT),
    attempt,
  } as const;
}

/** Call events as the workflow bus receives them: the typed event dropped, its activity kept. */
function planningCallActivity(ts: number, events: readonly RunnerCallEvent[]): EngineEvent[] {
  return events
    .flatMap((event, index) =>
      projectRunnerCallEvents(
        { ...event, ts: ts + index },
        { rootDir: VISUAL_FIXTURE_PROJECT_DIR, phase: 'planning', sequence: index },
      ),
    )
    .filter((event) => event.type === 'runner_call_activity');
}

/**
 * A resumed run whose codex thread is gone, in the events a real run records: the resume fails in
 * the tool's own words, the run asks again with no row of its own (the session log records it), and
 * a fresh thread answers. No recovery menu opens.
 */
const plannerSessionExpiredProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_PLANNER_SESSION_EXPIRED_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: false,
  config: CODEX_PLAN_CREW,
  get events(): EngineEvent[] {
    const expired = codexPlanCall('visual-codex-expired', 1);
    return [
      { type: 'workflow_started', ts: FIXED_TS, phase: 'planning', feature: WORKFLOW_FEATURE },
      {
        type: 'planner_status',
        ts: FIXED_TS + 50,
        phase: 'planning',
        status: 'running',
        tool: CODEX_PLAN_SEAT.tool,
        model: CODEX_PLAN_SEAT.model,
        call: 'plan',
      },
      ...planningCallActivity(FIXED_TS + 100, [
        {
          type: 'call_warning',
          ts: FIXED_TS + 100,
          ...expired,
          warning: {
            code: 'stderr_diagnostic',
            severity: 'warning',
            source: 'stderr',
            surface: 'status',
            channel: 'stderr',
            fingerprint: 'rw:visual-codex-expired',
            message:
              'Error: thread/resume: thread/resume failed: no rollout found for thread id 019a8c3e (code -32600)',
          },
        },
        {
          type: 'call_error',
          ts: FIXED_TS + 101,
          ...expired,
          status: 'failed',
          error: { code: 'non-zero-exit', message: 'CLI exited with code 1' },
          partial: true,
          startedAt: FIXED_TS + 90,
          endedAt: FIXED_TS + 101,
          durationMs: 11,

          nativeSessionId: null,
        },
      ]),
      ...publishedEvents(FIXED_TS + 200, (bus) =>
        publishDebug({
          bus,
          phase: 'planning',
          message:
            'Planner session expired; the call runs again on a fresh session with the conversation so far.',
          safety: { category: 'planner', code: 'planner_session_expired' },
        }),
      ),
      ...planningCallActivity(FIXED_TS + 300, [
        {
          type: 'call_session_id',
          ts: FIXED_TS + 300,
          ...codexPlanCall('visual-codex-fresh', 2),
          nativeSessionId: '019a8c41',
        },
      ]),
      {
        type: 'planner_text',
        ts: FIXED_TS + 400,
        phase: 'planning',
        text: 'Reading the export module before the plan names its files.',
        content: 'markdown',
      },
    ];
  },
};

const PLAN_USAGE_LIMIT_RESET_AT = FIXED_TS + 3 * 86_400_000;

const WORKFLOW_PLAN_USAGE_LIMIT_TEXT = formatUsageLimitWarning({
  step: 75,
  tool: 'Claude Code',
  window: 'seven_day',
  resetsAt: PLAN_USAGE_LIMIT_RESET_AT,
});

const PLAN_USAGE_LIMIT_CALL: readonly RunnerCallEvent[] = [
  {
    type: 'call_warning',
    ts: FIXED_TS + 100,
    callId: 'visual-claude-usage-call',
    role: 'planner',
    backendKind: 'cli',
    runnerName: 'claude',
    model: CLAUDE_PLAN_SEAT.model,
    axes: seatAxisWords(CLAUDE_PLAN_SEAT),
    warning: {
      code: 'claude_rate_limit',
      severity: 'warning',
      source: 'provider',
      surface: 'activity',
      fingerprint: 'rw:visual-claude-usage-seven-day',
      message: WORKFLOW_PLAN_USAGE_LIMIT_TEXT,
      usage: { window: 'seven_day', step: 75, resetsAt: PLAN_USAGE_LIMIT_RESET_AT },
    },
  },
  {
    type: 'call_tool_use_done',
    ts: FIXED_TS + 101,
    callId: 'visual-claude-usage-call',
    role: 'planner',
    backendKind: 'cli',
    runnerName: 'claude',
    model: CLAUDE_PLAN_SEAT.model,
    axes: seatAxisWords(CLAUDE_PLAN_SEAT),
    channel: 'tool',
    toolUse: {
      id: 'visual-claude-usage-read',
      name: 'Read',
      input: { file_path: 'CLAUDE.md' },
    },
  },
];

/** A Claude Code planning call whose seven-day window passes 75 percent: one warning, then the call reads on. */
const planUsageLimitProjection: WorkflowFixtureProjection = {
  scenarioId: WORKFLOW_PLAN_USAGE_LIMIT_ID,
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  config: { planner: CLAUDE_PLAN_SEAT },
  events: [
    { type: 'workflow_started', ts: FIXED_TS, phase: 'planning', feature: WORKFLOW_FEATURE },
    {
      type: 'planner_status',
      ts: FIXED_TS + 50,
      phase: 'planning',
      status: 'running',
      tool: 'claude-code',
      model: 'opus',
      call: 'plan',
    },
    ...PLAN_USAGE_LIMIT_CALL.flatMap((event, index) =>
      projectRunnerCallEvents(
        { ...event, ts: FIXED_TS + 100 + index },
        { rootDir: VISUAL_FIXTURE_PROJECT_DIR, phase: 'planning', sequence: index },
      ),
    ),
  ],
};

// A CLI seat gone quiet mid-brief. OpenCode reports a tool only once the tool lands, so the idle
// watchdog warns at its default and the call runs on. The build block's freshness line is the one
// place that silence is counted; beside it the byline says only that the seat is still working.
const OPENCODE_BUILD_SEAT = {
  kind: 'cli',
  tool: 'opencode',
  model: 'openai/gpt-5.6-luna',
} as const;
const SILENT_CALL = {
  phase: 'implementing',
  taskId: WORKFLOW_FIXTURE_TASK_ID,
  callId: FIXED_CALL_ID,
  role: 'implementer',
  backendKind: 'cli',
  runnerName: OPENCODE_BUILD_SEAT.tool,
  model: OPENCODE_BUILD_SEAT.model,
  axes: seatAxisWords(OPENCODE_BUILD_SEAT),
  attempt: 1,
} as const;
const SILENT_CALL_WARNED_TS = FIXED_TS - 10_000;

const implementationSilentProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-implementation-silent'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  config: { implementer: OPENCODE_BUILD_SEAT },
  events: [
    {
      type: 'workflow_started',
      ts: FIXED_TS - 420_000,
      phase: 'implementing',
      feature: WORKFLOW_FEATURE,
    },
    { ...FIXTURE_TASKS_PLANNED, ts: FIXED_TS - 410_000 },
    {
      type: 'task_started',
      ts: FIXED_TS - 400_000,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      title: WORKFLOW_FIXTURE_TEXT.implementationTask,
      index: 0,
      total: 3,
      file: WORKFLOW_FIXTURE_REVIEW_FILE,
      action: 'modify',
      tool: OPENCODE_BUILD_SEAT.tool,
      model: OPENCODE_BUILD_SEAT.model,
    },
    {
      type: 'runner_call_started',
      ts: SILENT_CALL_WARNED_TS - RUNNER_IDLE_WARN_MS,
      ...SILENT_CALL,
      sequence: 0,
    },
    {
      type: 'runner_call_stalled',
      ts: SILENT_CALL_WARNED_TS,
      ...SILENT_CALL,
      sequence: 1,
      silentMs: RUNNER_IDLE_WARN_MS,
    },
  ],
};

// The same quiet seat, but the stream opened a tool and has not closed it: the test run inside the
// worktree is what the seat is doing, and the build block names it with how long it has run.
const implementationToolRunningProjection: WorkflowFixtureProjection = {
  ...implementationSilentProjection,
  scenarioId: scenarioId('workflow-implementation-tool-running'),
  events: implementationSilentProjection.events.flatMap((event): EngineEvent[] =>
    event.type === 'runner_call_started'
      ? [
          event,
          {
            type: 'runner_call_activity',
            ts: event.ts + 1_000,
            ...SILENT_CALL,
            sequence: 1,
            activityId: `${FIXED_CALL_ID}:tool:bash-1`,
            stage: 'updated',
            kind: 'command',
            label: 'bash',
            target: 'npx vitest run src/features/workflow',
            redacted: false,
          },
        ]
      : [event],
  ),
};

// A Claude Code build call streams a Read and a Task input in deltas. Only the first delta of each
// names the file or the subagent; the later fragments name nothing, and both open rows keep it.
const STREAMED_READ_PATH = resolve(
  VISUAL_FIXTURE_PROJECT_DIR,
  'src/engine/calls/activity-memory.ts',
);
const STREAMED_TOOL_DELTAS = [
  {
    toolUseId: 'visual-streamed-read',
    name: 'Read',
    inputDelta: JSON.stringify({
      file_path: STREAMED_READ_PATH,
    }),
  },
  { toolUseId: 'visual-streamed-task', name: 'Task', inputDelta: '{"subagent_type":"Explore"}' },
  { toolUseId: 'visual-streamed-read', name: null, inputDelta: '{"offset":' },
  { toolUseId: 'visual-streamed-task', name: null, inputDelta: '{"prompt":' },
] as const;
const implementationStreamedTargetsProjection: WorkflowFixtureProjection = {
  ...implementationQueuedProjection,
  scenarioId: scenarioId('workflow-implementation-streamed-targets'),
  events: [
    ...implementationQueuedProjection.events.slice(0, 4),
    ...STREAMED_TOOL_DELTAS.flatMap((delta, index) =>
      projectRunnerCallEvents(
        {
          type: 'call_tool_use_delta',
          ts: FIXED_TS + 300 + index,
          callId: FIXED_CALL_ID,
          role: 'implementer',
          backendKind: 'cli',
          runnerName: 'claude',
          model: BASE_PLANNER.model,
          axes: seatAxisWords(BASE_PLANNER),
          attempt: 1,
          channel: 'tool',
          ...delta,
        },
        {
          rootDir: VISUAL_FIXTURE_PROJECT_DIR,
          phase: 'implementing',
          taskId: taskId('T003'),
          sequence: index + 1,
        },
      ),
    ),
  ],
};

// The same silence on a seat whose stream reports each tool as it starts: nothing is open and no
// hint applies, so the build block states the silence alone.
const CODEX_BUILD_SEAT = { kind: 'cli', tool: 'codex', model: 'gpt-6-astra' } as const;
const implementationSilentBareProjection: WorkflowFixtureProjection = {
  ...implementationSilentProjection,
  scenarioId: scenarioId('workflow-implementation-silent-bare'),
  config: { implementer: CODEX_BUILD_SEAT },
  events: implementationSilentProjection.events.map((event): EngineEvent => {
    if (event.type === 'task_started') {
      return { ...event, tool: CODEX_BUILD_SEAT.tool, model: CODEX_BUILD_SEAT.model };
    }
    if (event.type === 'runner_call_started' || event.type === 'runner_call_stalled') {
      return {
        ...event,
        runnerName: CODEX_BUILD_SEAT.tool,
        model: CODEX_BUILD_SEAT.model,
        axes: seatAxisWords(CODEX_BUILD_SEAT),
      };
    }
    return event;
  }),
};

// The same brief after its seat, with no fallback, hit a usage limit that resets in forty minutes: the
// run waits in this process, and the build block and the byline name the tool and the reset clock.
const liveSeatWaitProjection: WorkflowFixtureProjection = {
  ...implementationSilentBareProjection,
  scenarioId: scenarioId('workflow-live-seat-wait'),
  events: [
    ...implementationSilentBareProjection.events.filter(
      (event) =>
        event.type === 'workflow_started' ||
        event.type === 'tasks_planned' ||
        event.type === 'task_started',
    ),
    {
      type: 'seat_wait_started',
      ts: FIXED_TS,
      phase: 'implementing',
      seat: 'build',
      tool: 'OpenAI Codex CLI',
      resetAt: new Date(FIXED_TS + 40 * 60_000).toISOString(),
      wait: {
        seat: 'build',
        resetAt: new Date(FIXED_TS + 40 * 60_000).toISOString(),
        tool: 'codex',
        kind: 'cli',
      },
    },
  ],
};

// The planning call, on a PLAN seat with no fallback, hit a usage limit that resets in forty
// minutes: the planning session waits in this process for the reset, then asks again.
const PLAN_WAIT_RESET_AT = new Date(FIXED_TS + 40 * 60_000).toISOString();
const planningSeatWaitProjection: WorkflowFixtureProjection = {
  ...planningProjection,
  scenarioId: scenarioId('workflow-planning-seat-wait'),
  events: [
    ...planningProjection.events,
    {
      type: 'seat_wait_started',
      ts: FIXED_TS + 200,
      phase: 'planning',
      seat: 'plan',
      tool: 'Claude Code',
      resetAt: PLAN_WAIT_RESET_AT,
      wait: { seat: 'plan', resetAt: PLAN_WAIT_RESET_AT, tool: 'claude-code', kind: 'cli' },
    },
  ],
};

// The final review call, on a REVIEW seat with no fallback, hit a usage limit that resets in
// forty minutes: the review waits in this process for the reset, then asks again.
const finalReviewSeatWaitProjection: WorkflowFixtureProjection = {
  ...finalReviewProjection,
  scenarioId: scenarioId('workflow-final-review-seat-wait'),
  get events(): EngineEvent[] {
    const resetAt = new Date(FIXED_TS + 40 * 60_000).toISOString();
    return [
      ...finalReviewProjection.events.filter((event) => event.type !== 'runner_call_started'),
      {
        type: 'seat_wait_started',
        ts: FIXED_TS + 520,
        phase: 'final-review',
        seat: 'review',
        tool: 'OpenAI Codex CLI',
        resetAt,
        wait: { seat: 'review', resetAt, tool: 'codex', kind: 'cli' },
      },
    ];
  },
};

// The planning call hit two network or server failures: the second retry waits on the status line.
const planningSeatRetryProjection: WorkflowFixtureProjection = {
  ...planningProjection,
  scenarioId: scenarioId('workflow-planning-seat-retry'),
  events: [
    ...planningProjection.events,
    {
      type: 'seat_retry',
      ts: FIXED_TS + 200,
      phase: 'planning',
      seat: 'plan',
      attempt: 1,
      delayMs: 2_000,
    },
    {
      type: 'seat_retry',
      ts: FIXED_TS + 2_300,
      phase: 'planning',
      seat: 'plan',
      attempt: 2,
      delayMs: 4_000,
    },
  ],
};

// The BUILD call hit two network or server failures: the second retry waits on the status line.
const buildSeatRetryProjection: WorkflowFixtureProjection = {
  ...implementationProjection,
  scenarioId: scenarioId('workflow-build-seat-retry'),
  events: [
    ...implementationProjection.events,
    {
      type: 'implementer_generate_failed',
      ts: FIXED_TS + 400,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      model: FIXED_RUNNER_MODEL,
      error: 'getaddrinfo ENOTFOUND api.example.com',
    },
    {
      type: 'seat_retry',
      ts: FIXED_TS + 410,
      phase: 'implementing',
      seat: 'build',
      attempt: 1,
      delayMs: 2_000,
    },
    {
      type: 'implementer_generate_failed',
      ts: FIXED_TS + 2_500,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      model: FIXED_RUNNER_MODEL,
      error: 'getaddrinfo ENOTFOUND api.example.com',
    },
    {
      type: 'seat_retry',
      ts: FIXED_TS + 2_510,
      phase: 'implementing',
      seat: 'build',
      attempt: 2,
      delayMs: 4_000,
    },
  ],
};

// The final review call trimmed its input and hit two network or server failures: one trim warning row and the second retry on the status line.
const finalReviewSeatRetryProjection: WorkflowFixtureProjection = {
  ...finalReviewProjection,
  scenarioId: scenarioId('workflow-final-review-seat-retry'),
  get events(): EngineEvent[] {
    return [
      ...finalReviewProjection.events,
      {
        type: 'warning',
        ts: FIXED_TS + 530,
        phase: 'final-review',
        message: 'Review input trimmed to fit OpenAI Codex CLI',
      },
      {
        type: 'seat_retry',
        ts: FIXED_TS + 600,
        phase: 'final-review',
        seat: 'review',
        attempt: 1,
        delayMs: 2_000,
      },
      {
        type: 'seat_retry',
        ts: FIXED_TS + 2_700,
        phase: 'final-review',
        seat: 'review',
        attempt: 2,
        delayMs: 4_000,
      },
    ];
  },
};

const implementationShellWrapperProjection: WorkflowFixtureProjection = {
  ...implementationSilentBareProjection,
  scenarioId: scenarioId('workflow-implementation-shell-wrapper'),
  events: implementationSilentBareProjection.events.flatMap((event): EngineEvent[] => {
    if (event.type === 'tasks_planned') {
      return [{ ...event, tasks: event.tasks.slice(0, 1), total: 1 }];
    }
    if (event.type === 'task_started') return [{ ...event, total: 1 }];
    return event.type === 'runner_call_started'
      ? [
          event,
          ...[
            `/bin/zsh -lc "sed -n '1,120p' src/loans/renewals.ts"`,
            `/bin/zsh -lc "rg --files --hidden -g '"'!node_modules'"' -g '"'!.git'"' -g '"'!package-lock.json'"' -g '"'!yarn.lock'"' -g '"'!pnpm-lock.yaml'"'"`,
            `/bin/bash -lc 'echo '"'"'renewal window'"'"''`,
            `bash -lc 'echo unfinished`,
            String.raw`bash -lc $'echo hi\nls'`,
            String.raw`/bin/zsh -lc "rg -n \"overdue\" src/loans"`,
          ].map(
            (target, index): EngineEvent => ({
              ...event,
              type: 'runner_call_activity',
              ts: event.ts + (index + 1) * 1_000,
              sequence: index + 1,
              activityId: `${event.callId}:command:${index + 1}`,
              stage: index === 5 ? 'updated' : 'completed',
              kind: 'command',
              label: 'running ' + target,
              target,
              redacted: false,
            }),
          ),
        ]
      : [event];
  }),
};

const TOOL_DETAIL_EDIT = Array.from({ length: 12 }, (_, index) => `renewal ${index + 1}`).join(
  '\n',
);
const TOOL_DETAIL_SCRIPT = [
  'cat src/loans/renewals.ts',
  "sed -n '960,1048p' src/loans/overdue.ts",
  'cat package.json',
].join('\n');
const TOOL_DETAIL_DESCRIPTION = 'Count the action flags and show the changed files';
const TOOL_DETAIL_COMMAND = 'grep -c action src && git diff --name-only';

function toolActivityProjection(
  name: string,
  buildCalls: (callContext: RunnerCallContext, startedAt: number) => readonly RunnerCallEvent[],
): WorkflowFixtureProjection {
  return {
    ...implementationSilentBareProjection,
    scenarioId: scenarioId(name),
    events: implementationSilentBareProjection.events.flatMap((event): EngineEvent[] => {
      if (event.type === 'tasks_planned') {
        return [{ ...event, tasks: event.tasks.slice(0, 1), total: 1 }];
      }
      if (event.type === 'task_started') return [{ ...event, total: 1 }];
      if (event.type !== 'runner_call_started') return [event];
      const callContext: RunnerCallContext = {
        callId: event.callId,
        role: event.role,
        backendKind: event.backendKind,
        ...(event.runnerName !== undefined && { runnerName: event.runnerName }),
        ...(event.model !== undefined && { model: event.model }),
        ...(event.axes !== undefined && { axes: event.axes }),
        ...(event.attempt !== undefined && { attempt: event.attempt }),
      };
      const calls = buildCalls(callContext, event.ts);
      return [
        event,
        ...calls.map((call, index) => {
          const activity = projectRunnerCallActivity(call, index + 1, VISUAL_FIXTURE_PROJECT_DIR);
          if (activity === null) throw new Error('Missing tool activity fixture');
          return {
            ...event,
            ...activity,
            type: 'runner_call_activity' as const,
            ts: call.ts,
            sequence: index + 1,
          };
        }),
      ];
    }),
  };
}

const implementationToolDetailsCalls = (
  callContext: RunnerCallContext,
  startedAt: number,
): readonly RunnerCallEvent[] => {
  const renewalsPath = resolve(VISUAL_FIXTURE_PROJECT_DIR, 'src/loans/renewals.ts');
  const biomePath = resolve(VISUAL_FIXTURE_PROJECT_DIR, 'biome.json');
  return [
    {
      ...callContext,
      ts: startedAt + 1_000,
      type: 'call_tool_use_done',
      channel: 'tool',
      toolUse: {
        id: 'visual-tool-read-range',
        name: 'Read',
        input: { file_path: renewalsPath, offset: 120, limit: 40 },
      },
    },
    {
      ...callContext,
      ts: startedAt + 2_000,
      type: 'call_tool_use_done',
      channel: 'tool',
      toolUse: {
        id: 'visual-tool-read-open',
        name: 'read',
        input: { path: biomePath, offset: 70 },
      },
    },
    {
      ...callContext,
      ts: startedAt + 3_000,
      type: 'call_tool_use_done',
      channel: 'tool',
      toolUse: {
        id: 'visual-tool-read-window',
        name: 'read',
        input: { path: biomePath, offset: 39, limit: 20 },
      },
    },
    {
      ...callContext,
      ts: startedAt + 4_000,
      type: 'call_tool_use_done',
      channel: 'tool',
      toolUse: {
        id: 'visual-tool-edit-lines',
        name: 'edit',
        input: { path: renewalsPath, streamContent: TOOL_DETAIL_EDIT },
      },
    },
    {
      ...callContext,
      ts: startedAt + 5_000,
      type: 'call_tool_use_done',
      channel: 'tool',
      toolUse: {
        id: 'visual-tool-command-description',
        name: 'Bash',
        input: { command: TOOL_DETAIL_COMMAND, description: TOOL_DETAIL_DESCRIPTION },
      },
    },
    {
      ...callContext,
      ts: startedAt + 6_000,
      type: 'call_tool_use_delta',
      channel: 'tool',
      toolUseId: 'visual-tool-script',
      name: 'command_execution',
      inputDelta: JSON.stringify({ command: `/bin/zsh -lc "${TOOL_DETAIL_SCRIPT}"` }),
    },
  ];
};

const implementationToolDetailsProjection = toolActivityProjection(
  'workflow-implementation-tool-details',
  implementationToolDetailsCalls,
);

const implementationSearchFolderCalls = (
  callContext: RunnerCallContext,
  startedAt: number,
): readonly RunnerCallEvent[] => [
  {
    ...callContext,
    ts: startedAt + 1_000,
    type: 'call_tool_use_done',
    channel: 'tool',
    toolUse: {
      id: 'visual-tool-search-loans',
      name: 'grep',
      input: {
        pattern: 'renewalWindow',
        path: resolve(VISUAL_FIXTURE_PROJECT_DIR, 'src/loans'),
        glob: '*.ts',
      },
    },
  },
  {
    ...callContext,
    ts: startedAt + 2_000,
    type: 'call_tool_use_done',
    channel: 'tool',
    toolUse: {
      id: 'visual-tool-search-rules',
      name: 'grep',
      input: {
        pattern: 'renewalWindow',
        path: resolve(VISUAL_FIXTURE_PROJECT_DIR, 'src/loans/rules'),
      },
    },
  },
  {
    ...callContext,
    ts: startedAt + 3_000,
    type: 'call_tool_use_done',
    channel: 'tool',
    toolUse: {
      id: 'visual-tool-search-root',
      name: 'grep',
      input: { pattern: 'renewalWindow', path: resolve(VISUAL_FIXTURE_PROJECT_DIR) },
    },
  },
];

const implementationSearchFoldersProjection = toolActivityProjection(
  'workflow-implementation-search-folders',
  implementationSearchFolderCalls,
);

const implementationReadPathCalls = (
  callContext: RunnerCallContext,
  startedAt: number,
): readonly RunnerCallEvent[] => {
  const aPath = resolve(VISUAL_FIXTURE_PROJECT_DIR, 'src/a.ts');
  const bPath = resolve(VISUAL_FIXTURE_PROJECT_DIR, 'src/b.ts');
  const cPath = resolve(VISUAL_FIXTURE_PROJECT_DIR, 'src/c.ts');
  return [
    {
      ...callContext,
      ts: startedAt + 1_000,
      type: 'call_tool_use_done',
      channel: 'tool',
      toolUse: {
        id: 'visual-tool-read-path',
        name: 'read_file',
        input: { paths: [aPath] },
      },
    },
    {
      ...callContext,
      ts: startedAt + 2_000,
      type: 'call_tool_use_done',
      channel: 'tool',
      toolUse: {
        id: 'visual-tool-read-paths',
        name: 'read_file',
        input: { paths: [aPath, bPath], offset: 12, limit: 30 },
      },
    },
    {
      ...callContext,
      ts: startedAt + 3_000,
      type: 'call_tool_use_done',
      channel: 'tool',
      toolUse: {
        id: 'visual-tool-read-path-range',
        name: 'read_file',
        input: { paths: [cPath], offset: 40 },
      },
    },
  ];
};

const implementationReadPathsProjection = toolActivityProjection(
  'workflow-implementation-read-paths',
  implementationReadPathCalls,
);

// Every brief passed, and the pre-review full suite is ten minutes into `npm test`. No seat is on a
// call: the suite is the whole of what the run is doing.
const PRE_REVIEW_TEST_STARTED_TS = FIXED_TS + 42_000 - 602_000;
const LAST_BRIEF_PASSED_TS = PRE_REVIEW_TEST_STARTED_TS - 240_000;
const LAST_BRIEF_CALL = {
  phase: 'implementing',
  taskId: WORKFLOW_FIXTURE_TASK_ID_3,
  callId: 'visual-full-suite-last-build',
  role: 'implementer',
  backendKind: 'api',
  runnerName: FIXED_RUNNER_NAME,
  model: FIXED_RUNNER_MODEL,
  axes: seatAxisWords(BASE_IMPLEMENTER),
  attempt: 1,
} as const;

const reviewCheckRunningProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-review-check-running'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  events: [
    {
      type: 'workflow_started',
      ts: PRE_REVIEW_TEST_STARTED_TS - 900_000,
      phase: 'implementing',
      feature: WORKFLOW_FEATURE,
    },
    { ...FIXTURE_TASKS_PLANNED, ts: PRE_REVIEW_TEST_STARTED_TS - 890_000 },
    ...FIXTURE_TASKS_PLANNED.tasks
      .slice(0, 2)
      .flatMap((brief, index) => [
        orphanBriefStarted(brief, PRE_REVIEW_TEST_STARTED_TS - 720_000 + 180_000 * index),
        fixtureBriefPassed(brief, PRE_REVIEW_TEST_STARTED_TS - 600_000 + 180_000 * index),
      ]),
    ...FIXTURE_TASKS_PLANNED.tasks
      .slice(2)
      .map((brief) => orphanBriefStarted(brief, LAST_BRIEF_PASSED_TS - 120_000)),
    {
      type: 'runner_call_started',
      ts: LAST_BRIEF_PASSED_TS - 115_000,
      ...LAST_BRIEF_CALL,
      sequence: 0,
    },
    {
      type: 'runner_call_completed',
      ts: LAST_BRIEF_PASSED_TS - 5_000,
      ...LAST_BRIEF_CALL,
      sequence: 1,
      status: 'completed',
      error: null,
      partial: false,
      startedAt: LAST_BRIEF_PASSED_TS - 115_000,
      endedAt: LAST_BRIEF_PASSED_TS - 5_000,
      durationMs: 110_000,

      nativeSessionId: null,
    },
    fixtureBriefPassed(FIXTURE_PLANNED_BRIEFS[2], LAST_BRIEF_PASSED_TS),
    finalReviewStarted(PRE_REVIEW_TEST_STARTED_TS - 30_000, BASE_PLANNER),
    reviewCheck(PRE_REVIEW_TEST_STARTED_TS - 20_000, REVIEW_CHECK_TYPECHECK, {
      status: 'done',
      passed: true,
      duration: 18_000,
    }),
    reviewCheck(PRE_REVIEW_TEST_STARTED_TS, REVIEW_CHECK_TEST, { status: 'running' }),
  ],
};

const reviewRenderRunningProjection: WorkflowFixtureProjection = {
  ...reviewCheckRunningProjection,
  scenarioId: scenarioId('workflow-review-render-running'),
  events: [
    ...reviewCheckRunningProjection.events.filter((event) => event.type !== 'full_suite'),
    {
      type: 'full_suite',
      ts: FIXED_TS + 14_300,
      phase: 'final-review',
      moment: 'plan',
      id: 'R1',
      scenario: 'workflow-plan-compiled',
      command: 'npm run tui-shots -- --scenario workflow-plan-compiled --output /tmp/render-r1',
      status: 'done',
      passed: true,
      duration: 14_200,
    },
    {
      type: 'full_suite',
      ts: FIXED_TS + 25_500,
      phase: 'final-review',
      moment: 'plan',
      id: 'R2',
      scenario: 'workflow-implementation',
      command: 'npm run tui-shots -- --scenario workflow-implementation --output /tmp/render-r2',
      status: 'done',
      passed: false,
      duration: 11_000,
    },
    {
      type: 'full_suite',
      ts: FIXED_TS + 30_000,
      phase: 'final-review',
      moment: 'plan',
      id: 'R3',
      scenario: 'workflow-review',
      command: 'npm run tui-shots -- --scenario workflow-review --output /tmp/render-r3',
      status: 'running',
    },
  ],
};

const reviewPauseRequestedProjection: WorkflowFixtureProjection = {
  ...reviewCheckRunningProjection,
  scenarioId: scenarioId('workflow-review-pause-requested'),
  stop: { intent: 'pause-after-brief', phase: 'requested' },
};

// A seat saved under the run: the run goes on and the legend names the brief the seat waits for.
const SEAT_CHANGE_STOP: FixtureStopState = { intent: 'none', phase: 'idle', seatChange: true };

/** The seats the base crew's run pass started on, as the run announces them when the pass starts. */
function baseRunPass(
  phase: EngineEventOf<'workflow_config'>['phase'],
): EngineEventOf<'workflow_config'> {
  return {
    type: 'workflow_config',
    ts: FIXED_TS,
    phase,
    plannerTool: BASE_PLANNER.tool,
    plannerModel: BASE_PLANNER.model,
    plannerKind: BASE_PLANNER.kind,
    plannerAxes: [],
    implementerTool: BASE_IMPLEMENTER.provider,
    implementerModel: BASE_IMPLEMENTER.model,
    implementerKind: BASE_IMPLEMENTER.kind,
    implementerAxes: [],
  };
}

// The PLAN seat saved while the plan is made: the chrome keeps naming the seat the run pass
// started on until the seat's change point.
const planningSeatChangeProjection: WorkflowFixtureProjection = {
  ...planningProjection,
  scenarioId: scenarioId('workflow-planning-seat-change'),
  sidebarVisible: true,
  config: { planner: CLAUDE_PLAN_SEAT },
  events: [
    ...planningProjection.events.slice(0, 1),
    baseRunPass('planning'),
    ...planningProjection.events.slice(1),
  ],
  stop: SEAT_CHANGE_STOP,
};

// The PLAN seat saved while the plan card waits: the plan is the run pass's, so the chrome keeps
// naming the seat the pass started on until the plan is approved.
const planCardSeatChangeProjection: WorkflowFixtureProjection = {
  ...planCardProjection,
  scenarioId: scenarioId('workflow-plan-card-seat-change'),
  config: { planner: CLAUDE_PLAN_SEAT },
  events: [...planCardProjection.events, baseRunPass('reviewing-plan')],
  stop: SEAT_CHANGE_STOP,
};

const implementationSeatChangeProjection: WorkflowFixtureProjection = {
  ...implementationProjection,
  scenarioId: scenarioId('workflow-implementation-seat-change'),
  config: { implementer: CLAUDE_PLAN_SEAT },
  stop: SEAT_CHANGE_STOP,
};

const buildBriefCheckSeatChangeProjection: WorkflowFixtureProjection = {
  ...buildBriefCheckProjection,
  scenarioId: scenarioId('workflow-build-brief-check-seat-change'),
  config: { implementer: CLAUDE_PLAN_SEAT },
  stop: SEAT_CHANGE_STOP,
};

const SHELL_BUILD_SEAT = { kind: 'shell', command: './impl.sh', model: 'auto' } as const;

// A custom shell BUILD seat mid-brief: every surface names it by its kind, never by its command.
const implementationShellSeatProjection: WorkflowFixtureProjection = {
  ...implementationProjection,
  scenarioId: scenarioId('workflow-implementation-shell-seat'),
  config: { implementer: SHELL_BUILD_SEAT },
  events: implementationProjection.events.map((event): EngineEvent => {
    if (event.type === 'task_started') {
      return {
        ...event,
        tool: 'shell',
        model: SHELL_BUILD_SEAT.model,
        axes: [],
        backendKind: 'shell',
      };
    }
    if (event.type === 'runner_call_started' || event.type === 'runner_call_activity') {
      return {
        ...event,
        backendKind: 'shell',
        runnerName: SHELL_BUILD_SEAT.command,
        model: SHELL_BUILD_SEAT.model,
        axes: [],
      };
    }
    return event;
  }),
};

const implementationShellSeatResolvedProjection: WorkflowFixtureProjection = {
  ...implementationShellSeatProjection,
  scenarioId: scenarioId('workflow-implementation-shell-seat-resolved'),
  events: implementationShellSeatProjection.events.flatMap((event): EngineEvent[] => {
    if (event.type !== 'runner_call_started') return [event];
    return [
      event,
      {
        type: 'runner_call_session_id',
        ts: event.ts + 10,
        phase: event.phase,
        ...(event.taskId !== undefined && { taskId: event.taskId }),
        callId: event.callId,
        role: event.role,
        backendKind: 'shell',
        runnerName: SHELL_BUILD_SEAT.command,
        model: SHELL_BUILD_SEAT.model,
        axes: [],
        sequence: event.sequence,
        nativeSessionId: 'visual-shell-build-session',
        resolvedModel: 'claude-sonnet-5-5',
      },
    ];
  }),
};

// The BUILD seat saved to Claude Code while its Ollama quota halt waits. The clock stays in the
// halt title; the seat on screen has no limit to wait for, so it carries no reset note.
const usageLimitSeatSavedProjection: WorkflowFixtureProjection = {
  ...USAGE_LIMIT_RECOVERY_FIXTURE,
  scenarioId: scenarioId('workflow-recovery-usage-limit-seat-saved'),
  config: { implementer: CLAUDE_PLAN_SEAT },
  get events() {
    return usageLimitRecoveryProjection.events;
  },
  get resumeState() {
    return haltedResumeState(usageLimitRecoveryIssue());
  },
};

const recoveryEmptyEnterProjection: WorkflowFixtureProjection = {
  ...USAGE_LIMIT_RECOVERY_FIXTURE,
  scenarioId: scenarioId('workflow-recovery-empty-enter'),
  get events() {
    return usageLimitRecoveryProjection.events;
  },
  get resumeState() {
    return haltedResumeState(usageLimitRecoveryIssue());
  },
};

const recoveryTypedWordsProjection: WorkflowFixtureProjection = {
  ...USAGE_LIMIT_RECOVERY_FIXTURE,
  scenarioId: scenarioId('workflow-recovery-typed-words'),
  get events() {
    return usageLimitRecoveryProjection.events;
  },
  get resumeState() {
    return haltedResumeState(usageLimitRecoveryIssue());
  },
};

const finalReviewSeatChangeProjection: WorkflowFixtureProjection = {
  ...finalReviewProjection,
  scenarioId: scenarioId('workflow-final-review-seat-change'),
  sidebarVisible: true,
  config: { reviewer: CLAUDE_PLAN_SEAT },
  stop: SEAT_CHANGE_STOP,
};

const resumedReviewFixSeatProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-resumed-review-fix-seat'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  config: { implementer: CODEX_BUILD_SEAT },
  get events(): EngineEvent[] {
    const brief = {
      ...FIXTURE_PLANNED_BRIEFS[0],
      file: WORKFLOW_FIXTURE_REVIEW_FILE,
      action: 'modify' as const,
    };
    const fix = {
      id: WORKFLOW_FIXTURE_FIX_TASK_ID,
      title: WORKFLOW_FIXTURE_TEXT.reviewFixTask,
      index: 1,
      file: WORKFLOW_FIXTURE_SECOND_FILE,
      action: 'modify' as const,
    };
    const phase = 'implementing';
    const reviewScope = { phase, scope: 'task', afterTaskId: brief.id } as const;
    return [
      { type: 'workflow_started', ts: FIXED_TS, phase, feature: WORKFLOW_FEATURE },
      { ...FIXTURE_TASKS_PLANNED, tasks: [brief], total: 1 },
      { ...orphanBriefStarted(brief, FIXED_TS + 100), total: 1 },
      fixtureBriefPassed(brief, FIXED_TS + 200),
      { type: 'workflow_resumed', ts: FIXED_TS + 300, phase },
      { ...finalReviewStarted(FIXED_TS + 310, BASE_PLANNER), ...reviewScope },
      {
        ...finalReviewCompleted({
          ts: FIXED_TS + 410,
          duration: 100,
          verdict: 'fail',
          seat: BASE_PLANNER,
        }),
        ...reviewScope,
      },
      { ...FIXTURE_TASKS_PLANNED, ts: FIXED_TS + 420, tasks: [brief, fix], total: 2 },
      { type: 'review_fix_started', ts: FIXED_TS + 430, phase, cycle: 1, taskIds: [fix.id] },
      {
        type: 'turn_interrupted',
        ts: FIXED_TS + 440,
        phase,
        source: 'user',
        at: 'boundary',
        step: { kind: 'brief', taskId: fix.id, attempt: 0 },
        cause: 'seat-change',
      },
      {
        type: 'seat_switched',
        ts: FIXED_TS + 450,
        phase,
        seat: 'build',
        from: 'Ollama',
        to: 'OpenAI Codex CLI · GPT-6-Astra',
        cause: 'crew-changed',
        auto: false,
        configRevision: 'visual-resumed-review-fix-seat',
      },
      { type: 'workflow_resumed', ts: FIXED_TS + 460, phase, cause: 'seat-change' },
      {
        ...orphanBriefStarted(fix, FIXED_TS + 470),
        total: 2,
        backendKind: 'cli',
        tool: CODEX_BUILD_SEAT.tool,
        model: CODEX_BUILD_SEAT.model,
      },
      {
        ...fixtureBuildCall(fix.id, FIXED_TS + 471, 'visual-resumed-review-fix'),
        backendKind: 'cli',
        runnerName: CODEX_BUILD_SEAT.tool,
        model: CODEX_BUILD_SEAT.model,
        axes: seatAxisWords(CODEX_BUILD_SEAT),
      },
    ];
  },
};

const reviewCorrectedProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-review-corrected'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  events: [
    { type: 'workflow_started', ts: FIXED_TS, phase: 'planning', feature: WORKFLOW_FEATURE },
    { type: 'plan_approved', ts: FIXED_TS + 50, phase: 'reviewing-plan' },
    { ...FIXTURE_TASKS_PLANNED, ts: FIXED_TS + 60 },
    orphanBriefStarted(FIXTURE_PLANNED_BRIEFS[0], FIXED_TS + 100),
    fixtureBriefPassed(FIXTURE_PLANNED_BRIEFS[0], FIXED_TS + 200),
    {
      type: 'task_skipped',
      ts: FIXED_TS + 300,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID_2,
      title: FIXTURE_PLANNED_BRIEFS[1].title,
      reason: 'already covered',
    },
    orphanBriefStarted(FIXTURE_PLANNED_BRIEFS[2], FIXED_TS + 400),
    fixtureBriefPassed(FIXTURE_PLANNED_BRIEFS[2], FIXED_TS + 500),
    finalReviewStarted(FIXED_TS + 1_000, BASE_PLANNER),
    finalReviewCompleted({
      ts: FIXED_TS + 8_000,
      duration: 7_000,
      verdict: 'fail',
      seat: BASE_PLANNER,
    }),
    { type: 'workflow_complete', ts: FIXED_TS + 8_000, phase: 'final-review', review: 'failed' },
    {
      type: 'user_message',
      ts: FIXED_TS + 9_000,
      phase: 'final-review',
      text: 'The fixture is updated.',
    },
    finalReviewStarted(FIXED_TS + 9_000, BASE_PLANNER),
    finalReviewCompleted({
      ts: FIXED_TS + 14_000,
      duration: 5_000,
      verdict: 'pass',
      seat: BASE_PLANNER,
    }),
    { type: 'workflow_complete', ts: FIXED_TS + 14_000, phase: 'complete', review: 'passed' },
  ],
};

// One command under two plan check ids and a reviewer check runs once; the later rows show when it ran.
const PLAN_TEST_RAN_TS = PRE_REVIEW_TEST_STARTED_TS - 28_000;
const reviewCheckReusedProjection: WorkflowFixtureProjection = {
  ...reviewCheckRunningProjection,
  scenarioId: scenarioId('workflow-review-check-reused'),
  events: reviewCheckRunningProjection.events.flatMap((event): EngineEvent[] => {
    if (event.type === 'full_suite') return [];
    if (event.type !== 'review_started') return [event];
    const reusedAt = new Date(PLAN_TEST_RAN_TS).toISOString();
    return [
      event,
      {
        type: 'full_suite',
        ts: PLAN_TEST_RAN_TS,
        phase: 'final-review',
        status: 'done',
        id: 'K1',
        command: 'npm test',
        moment: 'plan',
        passed: true,
        duration: 112_000,
      },
      {
        type: 'full_suite',
        ts: PLAN_TEST_RAN_TS + 100,
        phase: 'final-review',
        status: 'done',
        id: 'K2',
        command: 'npm test',
        moment: 'plan',
        passed: true,
        reusedAt,
      },
      reviewCheck(PRE_REVIEW_TEST_STARTED_TS - 20_000, REVIEW_CHECK_TYPECHECK, {
        status: 'done',
        passed: true,
        duration: 18_000,
      }),
      {
        type: 'full_suite',
        ts: PRE_REVIEW_TEST_STARTED_TS - 1_000,
        phase: 'final-review',
        status: 'done',
        ...REVIEW_CHECK_TEST,
        moment: 'pre-review',
        passed: true,
        reusedAt,
      },
    ];
  }),
};

const LONG_REVIEW_CHECK_TEST = {
  id: 'V2',
  command: 'npx vitest run src/features/workflow/display/build-progress.test.ts',
} as const;

// The same check ten minutes in, with a command longer than the byline at 80 columns: the label and
// the clock stay whole and the command alone gives way.
const reviewCheckLongCommandProjection: WorkflowFixtureProjection = {
  ...reviewCheckRunningProjection,
  scenarioId: scenarioId('workflow-review-check-long-command'),
  events: reviewCheckRunningProjection.events.map(
    (event): EngineEvent =>
      event.type === 'full_suite' && event.id === LONG_REVIEW_CHECK_TEST.id
        ? { ...event, command: LONG_REVIEW_CHECK_TEST.command }
        : event,
  ),
};

/** One full-suite stage as a session from before reviewer checks wrote it: a stage, no check id. */
function legacySuiteStage(
  ts: number,
  stage: 'typecheck' | 'test',
  command: string,
  result:
    | { status: 'running'; moment?: 'base' }
    | { status: 'done'; moment?: 'base'; passed: boolean; duration: number },
): EngineEvent {
  const { moment = 'pre-review', ...rest } = result;
  return { type: 'full_suite', ts, phase: 'final-review', stage, command, moment, ...rest };
}

// An older session replays its full-suite stages in the words they had: no check id, no plan row.
const reviewLegacySuiteProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-review-legacy-suite'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  events: [
    ...everyBriefPassed(),
    legacySuiteStage(FIXED_TS + 1_000, 'typecheck', 'npx tsc --noEmit', {
      status: 'done',
      passed: true,
      duration: 14_000,
    }),
    legacySuiteStage(FIXED_TS + 1_500, 'test', 'npm test', {
      status: 'done',
      passed: false,
      duration: 21_000,
    }),
    legacySuiteStage(FIXED_TS + 2_000, 'test', 'npm test', { status: 'running', moment: 'base' }),
  ],
};

const RED_GATE_LINT = {
  id: 'V1',
  command: 'npm run lint',
  reason: 'The project lints every source file.',
};
const RED_GATE_TYPECHECK = {
  id: 'V2',
  command: 'npx tsc --noEmit',
  reason: 'The change edits exported types.',
};
const RED_GATE_TEST = {
  id: 'V3',
  command: 'npm test',
  reason: 'The unit tests cover the changed module.',
};

const reviewRedGateProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-review-red-gate'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  config: { reviewer: CODEX_REVIEW_SEAT },
  get events(): EngineEvent[] {
    return [
      { type: 'workflow_started', ts: FIXED_TS, phase: 'implementing', feature: WORKFLOW_FEATURE },
      { ...FIXTURE_TASKS_PLANNED, total: 1, tasks: FIXTURE_TASKS_PLANNED.tasks.slice(0, 1) },
      ...[RED_GATE_LINT, RED_GATE_TYPECHECK, RED_GATE_TEST].map((check, index) =>
        reviewCheck(
          FIXED_TS + 200 + index,
          check,
          { status: 'done', moment: 'base', passed: true, duration: 15_000 },
          'implementing',
        ),
      ),
      fixtureBriefPassed(FIXTURE_PLANNED_BRIEFS[0], FIXED_TS + 300),
      finalReviewStarted(FIXED_TS + 390, CODEX_REVIEW_SEAT),
      reviewCheck(FIXED_TS + 395, RED_GATE_LINT, {
        status: 'refused',
        detail: 'runs the package script lint, and this run changed package.json',
      }),
      reviewCheck(FIXED_TS + 400, RED_GATE_TYPECHECK, {
        status: 'done',
        passed: false,
        duration: 16_000,
        newFailures: 1,
        preExisting: 0,
      }),
      reviewCheck(FIXED_TS + 402, RED_GATE_TEST, { status: 'not-run', detail: 'V2 failed' }),
      ...finalReviewProjection.events.filter((event) => event.type === 'runner_call_started'),
      ...['Reading the typecheck failure and the pending input'].map(
        (label, index): EngineEvent => ({
          type: 'runner_call_activity',
          ts: FIXED_TS + 560 + index * 10,
          phase: 'final-review',
          callId: 'visual-review-call-001',
          role: 'review',
          backendKind: 'cli',
          runnerName: 'codex',
          model: CODEX_REVIEW_SEAT.model,
          axes: seatAxisWords(CODEX_REVIEW_SEAT),
          attempt: 1,
          sequence: index + 1,
          activityId: `visual-review-call-001:read:${index}`,
          stage: 'completed',
          kind: 'read',
          label,
          redacted: false,
          rawAvailable: false,
        }),
      ),
    ];
  },
};

const BASE_RERUN_TYPECHECK = {
  id: 'V1',
  command: 'npx tsc --noEmit',
  reason: 'The change edits exported types.',
};
const BASE_RERUN_TEST = {
  id: 'V2',
  command: 'npm test -- src/legacy.test.ts',
  reason: 'This test file covers the changed module.',
};

const reviewBaseRerunProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-review-base-rerun'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  events: [
    ...everyBriefPassed(undefined, [
      reviewCheck(
        FIXED_TS + 60,
        BASE_RERUN_TYPECHECK,
        { status: 'done', moment: 'base', passed: false, duration: 13_000 },
        'implementing',
      ),
      reviewCheck(
        FIXED_TS + 70,
        BASE_RERUN_TEST,
        { status: 'running', moment: 'base' },
        'implementing',
      ),
    ]),
    finalReviewStarted(FIXED_TS + 900, BASE_PLANNER),
    reviewCheck(FIXED_TS + 1_000, BASE_RERUN_TYPECHECK, {
      status: 'done',
      passed: false,
      duration: 14_000,
      newFailures: 0,
      preExisting: 3,
      preExistingKeys: [
        'src/legacy.ts(3,7): error TS2322: Type number is not assignable to type string.',
        'src/legacy.ts(9,3): error TS2554: Expected 2 arguments, but got 1.',
        'src/report.ts(14,5): error TS2339: Property total does not exist on type Ledger.',
      ],
    }),
    // The workspace run of V2 is red; its row stays running while the review waits for V2 at the
    // run base.
    reviewCheck(FIXED_TS + 1_500, BASE_RERUN_TEST, { status: 'running' }),
    reviewCheck(FIXED_TS + 1_520, BASE_RERUN_TEST, { status: 'running', waitsOnBase: true }),
  ],
};

// Q2 review B3: a red with new and pre-existing failures stops the list; its row says why.
const reviewBaseMixedProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-review-base-mixed'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  events: [
    ...everyBriefPassed(
      FIXTURE_TASKS_PLANNED.tasks.map((brief, index) => ({
        ...brief,
        id: taskId(`T00${index + 1}`),
      })),
      [
        reviewCheck(
          FIXED_TS + 60,
          BASE_RERUN_TYPECHECK,
          { status: 'done', moment: 'base', passed: false, duration: 13_000 },
          'implementing',
        ),
        reviewCheck(
          FIXED_TS + 70,
          BASE_RERUN_TEST,
          { status: 'done', moment: 'base', passed: true, duration: 12_000 },
          'implementing',
        ),
      ],
    ),
    finalReviewStarted(FIXED_TS + 900, BASE_PLANNER),
    reviewCheck(FIXED_TS + 1_000, BASE_RERUN_TYPECHECK, {
      status: 'done',
      passed: false,
      duration: 14_000,
      newFailures: 2,
      preExisting: 1,
      newKeys: [
        'src/a.ts(1,14): error TS2322: Type number is not assignable to type string.',
        'src/b.ts(4,2): error TS2304: Cannot find name total.',
      ],
      preExistingKeys: [
        'src/legacy.ts(3,7): error TS2322: Type number is not assignable to type string.',
      ],
    }),
    reviewCheck(FIXED_TS + 1_300, BASE_RERUN_TEST, { status: 'not-run', detail: 'V1 failed' }),
  ],
};

// Q2 review B2: the fix brief runs the red V2 again under its own row and clock.
const FIX_CHECK_SIBLING_ID = taskId('T905');

/** The review behind the fix-check scenarios gives a shared failure to a second fix brief too. */
function withFixCheckSibling(event: EngineEvent): EngineEvent {
  if (event.type === 'review_fix_started') {
    return { ...event, taskIds: [...event.taskIds, FIX_CHECK_SIBLING_ID] };
  }
  if (event.type === 'tasks_planned') {
    return {
      ...event,
      total: 5,
      tasks: [
        ...event.tasks,
        {
          id: FIX_CHECK_SIBLING_ID,
          title: 'Fix the checkout total test',
          index: 4,
          file: 'src/checkout/total.test.ts',
          action: 'modify',
        },
      ],
    };
  }
  return event.type === 'task_started' ? { ...event, total: 5 } : event;
}

const fixCheckRunningProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-fix-check-running'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  get events(): EngineEvent[] {
    const fixBuild = reviewFixProjection.events
      .slice(everyBriefPassed().length)
      .filter((event) => event.type !== 'review_started' && event.type !== 'review_completed');
    return [
      ...everyBriefPassed(undefined, [
        reviewCheck(
          FIXED_TS + 60,
          REVIEW_CHECK_TYPECHECK,
          { status: 'done', moment: 'base', passed: true, duration: 17_000 },
          'implementing',
        ),
        reviewCheck(
          FIXED_TS + 70,
          REVIEW_CHECK_TEST,
          { status: 'done', moment: 'base', passed: true, duration: 20_000 },
          'implementing',
        ),
      ]),
      finalReviewStarted(FIXED_TS + 350, BASE_PLANNER),
      reviewCheck(FIXED_TS + 360, REVIEW_CHECK_TYPECHECK, {
        status: 'done',
        passed: true,
        duration: 18_000,
      }),
      reviewCheck(FIXED_TS + 370, REVIEW_CHECK_TEST, {
        status: 'done',
        passed: false,
        duration: 21_000,
        newFailures: 1,
        preExisting: 0,
      }),
      finalReviewCompleted({
        ts: FIXED_TS + 400,
        duration: 50,
        verdict: 'fail',
        seat: BASE_PLANNER,
      }),
      ...fixBuild,
      reviewCheck(
        FIXED_TS + 2_000,
        REVIEW_CHECK_TEST,
        { status: 'running', moment: 'brief' },
        'implementing',
      ),
    ];
  },
};

const fixCheckStoppedContinuedProjection: WorkflowFixtureProjection = {
  ...fixCheckRunningProjection,
  scenarioId: scenarioId('workflow-fix-check-stopped-continued'),
  events: [
    ...fixCheckRunningProjection.events,
    {
      type: 'turn_interrupted',
      ts: FIXED_TS + 3_000,
      phase: 'implementing',
      source: 'user',
      step: { kind: 'brief', taskId: WORKFLOW_FIXTURE_FIX_TASK_ID, attempt: 0 },
    },
    { type: 'workflow_resumed', ts: FIXED_TS + 30_000, phase: 'implementing' },
    {
      type: 'task_retry',
      ts: FIXED_TS + 30_000,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_FIX_TASK_ID,
      lineageAttempt: 2,
      attempt: 1,
      maxRetries: 1,
      error: 'Continue after Stop',
    },
    {
      type: 'runner_call_started',
      ts: FIXED_TS + 30_000,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_FIX_TASK_ID,
      callId: 'visual-fix-continued',
      role: 'implementer',
      backendKind: 'api',
      sequence: 0,
      runnerName: FIXED_RUNNER_NAME,
      model: FIXED_RUNNER_MODEL,
      axes: seatAxisWords(BASE_IMPLEMENTER),
      attempt: 2,
    },
  ],
};

// Live run 2026-10-09: a fix brief's check says which of its own failures remain. A failure an
// unfinished sibling fix brief also carries is left to it, and the other failures of the same red
// command belong to other fix briefs or the next review.
const FIX_CHECK_REMAINING = 'a.ts:1: error';
const FIX_CHECK_SHARED = 'src/checkout/total.test.ts::returns the total';
const FIX_CHECK_RETRY_TEXT = checkFailureText(
  {
    checkId: 'V2',
    status: 'fail',
    failure: { keys: [FIX_CHECK_REMAINING, FIX_CHECK_SHARED, 'b.ts:1', 'c.ts:1'] },
    output: '',
  },
  {
    carried: {
      failureKeys: [FIX_CHECK_REMAINING, FIX_CHECK_SHARED],
      sharedWith: new Map([[FIX_CHECK_SHARED, [FIX_CHECK_SIBLING_ID]]]),
      exempt: false,
    },
  },
);
const fixCheckDoneProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-fix-check-done'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  get events(): EngineEvent[] {
    return [
      ...fixCheckRunningProjection.events.slice(0, -1).map(withFixCheckSibling),
      reviewCheck(
        FIXED_TS + 2_000,
        REVIEW_CHECK_TEST,
        {
          status: 'done',
          moment: 'brief',
          passed: false,
          own: 2,
          ownLeft: 1,
          deferred: 1,
          deferredTo: [FIX_CHECK_SIBLING_ID],
          others: 2,
          duration: 181_000,
        },
        'implementing',
      ),
      {
        type: 'task_retry',
        lineageAttempt: 2,
        ts: FIXED_TS + 2_100,
        phase: 'implementing',
        taskId: WORKFLOW_FIXTURE_FIX_TASK_ID,
        attempt: 1,
        maxRetries: 1,
        error: FIX_CHECK_RETRY_TEXT,
      },
      reviewCheck(
        FIXED_TS + 2_200,
        REVIEW_CHECK_TEST,
        {
          status: 'done',
          moment: 'brief',
          passed: true,
          own: 2,
          ownLeft: 0,
          deferred: 1,
          deferredTo: [FIX_CHECK_SIBLING_ID],
          others: 2,
          duration: 180_000,
        },
        'implementing',
      ),
    ];
  },
};

// End-of-run checks are off for the whole run: the review runs no check and says so, and the fix
// brief's gate leaves out the reviewer check its finding names and says so on its row.
const fixCheckOffProjection: WorkflowFixtureProjection = {
  ...fixCheckRunningProjection,
  scenarioId: scenarioId('workflow-fix-check-off'),
  config: { validation: { endChecks: false } },
  get events(): EngineEvent[] {
    const fixBuild = reviewFixProjection.events
      .slice(everyBriefPassed().length)
      .filter((event) => event.type !== 'review_started' && event.type !== 'review_completed');
    return [
      ...everyBriefPassed(),
      finalReviewStarted(FIXED_TS + 350, BASE_PLANNER),
      ...publishedEvents(FIXED_TS + 350, (bus) =>
        publishReviewChecks({ bus, phase: 'final-review' }, 'off'),
      ),
      finalReviewCompleted({
        ts: FIXED_TS + 400,
        duration: 50,
        verdict: 'fail',
        seat: BASE_PLANNER,
      }),
      ...fixBuild,
      ...publishedEvents(FIXED_TS + 2_000, (bus) =>
        publishReviewCheck(
          { bus, phase: 'implementing' },
          { status: 'off', id: REVIEW_CHECK_TEST.id, command: '', moment: 'brief' },
        ),
      ),
    ];
  },
};

// Each attempt of the fix brief runs again the render check its finding names, before its fix
// check; a pass draws no row. On the retry the render fails with output that names no file:line,
// so no carried failure judges it and its row says failed. The planner's first consult answer
// misses a criterion check and is asked again with no row; one verify row shows the repaired
// selection.
const FIX_CHECK_RENDER: Check = { id: 'T901-R1', kind: 'render', value: 'greet-card' };
const fixCheckRedThenVerifyProjection: WorkflowFixtureProjection = {
  ...fixCheckDoneProjection,
  scenarioId: scenarioId('workflow-fix-check-red-then-verify'),
  get events(): EngineEvent[] {
    const done = fixCheckDoneProjection.events;
    return [
      ...done.slice(0, -1),
      ...publishedEvents(FIXED_TS + 2_150, (bus) =>
        publishReviewCheck(
          { bus, phase: 'implementing' },
          {
            ...planCheckRow(
              FIX_CHECK_RENDER.id,
              `npm run tui-shots -- --scenario ${FIX_CHECK_RENDER.value} --output /tmp/render-t901-r1`,
              FIX_CHECK_RENDER,
            ),
            taskId: WORKFLOW_FIXTURE_FIX_TASK_ID,
            status: 'done',
            passed: false,
          },
        ),
      ),
      ...done.slice(-1),
      ...publishedEvents(FIXED_TS + 2_300, (bus) => {
        publishSeatAnswerRefused({ bus, phase: 'escalating' }, 'planner', [
          "the verify selection misses the task's criteria checks: T901-K1.",
        ]);
        publishConsultAnswered(
          { bus, phase: 'escalating' },
          {
            taskId: WORKFLOW_FIXTURE_FIX_TASK_ID,
            reason: 'failed',
            action: 'verify',
            diagnosis: 'The render service dropped the frame; the fix is right.',
            newTaskIds: null,
            checkIds: ['T901-K1', FIX_CHECK_RENDER.id],
          },
        );
      }),
    ];
  },
};

// A first BUILD call during which the repository's git state changed puts back the files it
// changed, as that halt asks no consult, so none of the brief's files is left changed. The revert
// row lands after the halt. In the project checkout the attempt's own bytes are saved first, and
// the row names where.
const ATTEMPT_REVERTED_TS = FIXED_TS + 300;
const ATTEMPT_REVERTED_GIT_CHANGE = 'tag v2.0.0';
const ATTEMPT_REVERTED = `${WORKFLOW_FIXTURE_TASK_ID} attempt reverted: 2 files`;
const ATTEMPT_REVERTED_SAVED_TO = join(
  revertedDir({ projectDir: VISUAL_FIXTURE_PROJECT_DIR, sessionId: VISUAL_WORKFLOW_SESSION_ID }),
  new Date(ATTEMPT_REVERTED_TS).toISOString().replace(/[:.]/g, '-'),
);
const ATTEMPT_REVERTED_TASK: Task = {
  ...HALTED_TASK,
  suggestedFiles: [WORKFLOW_FIXTURE_REVIEW_FILE, WORKFLOW_FIXTURE_SECOND_FILE],
};
function attemptRevertedIssue(inPlace?: { revertedDir: string }): RecoveryIssue {
  return buildCheckoutChangedRecoveryIssue({
    id: 'rec_visual_attempt_reverted',
    task: ATTEMPT_REVERTED_TASK,
    runner: AGY_BUILD_SEAT,
    toolMessage: ATTEMPT_REVERTED_GIT_CHANGE,
    attempts: 1,
    inPlace,
    createdAt: new Date(FIXED_TS).toISOString(),
  });
}
const attemptRevertedWorktreeIssue = attemptRevertedIssue();
const attemptRevertedCheckoutIssue = attemptRevertedIssue({
  revertedDir: `.splitbrief/sessions/${VISUAL_WORKFLOW_SESSION_ID}/reverted`,
});

function attemptRevertedEvents(defect: { issue: RecoveryIssue; reverted: string }): EngineEvent[] {
  const { issue, reverted } = defect;
  return [
    { type: 'workflow_started', ts: FIXED_TS, phase: 'implementing', feature: WORKFLOW_FEATURE },
    FIXTURE_TASKS_PLANNED,
    {
      type: 'task_started',
      ts: FIXED_TS + 100,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      title: WORKFLOW_FIXTURE_TEXT.implementationTask,
      index: 0,
      total: 3,
      file: WORKFLOW_FIXTURE_REVIEW_FILE,
      files: [...ATTEMPT_REVERTED_TASK.suggestedFiles],
      action: 'modify',
      tool: AGY_BUILD_SEAT.tool,
      model: AGY_BUILD_SEAT.model,
    },
    {
      type: 'implementer_generate_failed',
      ts: FIXED_TS + 200,
      phase: 'implementing',
      taskId: WORKFLOW_FIXTURE_TASK_ID,
      model: AGY_BUILD_SEAT.model,
      error: ATTEMPT_REVERTED_GIT_CHANGE,
    },
    ...publishedEvents(ATTEMPT_REVERTED_TS, (bus) => {
      const phase = 'implementing';
      publishError({
        bus,
        phase,
        message: runnerDefectRow(issue, agyName, ATTEMPT_REVERTED_GIT_CHANGE),
      });
      publishRecoveryPrompted(
        { bus, phase },
        { projectDir: VISUAL_FIXTURE_PROJECT_DIR, sessionId: VISUAL_WORKFLOW_SESSION_ID },
        issue,
        briefStep,
      );
      publishInfo({ bus, phase, message: reverted, briefKept: 0 });
    }),
  ];
}

const attemptRevertedProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-attempt-reverted'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: true,
  config: AGY_CREW,
  resumeState: haltedResumeState(attemptRevertedWorktreeIssue, ATTEMPT_REVERTED_TASK),
  events: attemptRevertedEvents({
    issue: attemptRevertedWorktreeIssue,
    reverted: ATTEMPT_REVERTED,
  }),
};

const attemptRevertedCheckoutProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-attempt-reverted-checkout'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'question',
  sidebarVisible: true,
  config: { ...AGY_CREW, workflow: { isolation: 'none' } },
  resumeState: haltedResumeState(attemptRevertedCheckoutIssue, ATTEMPT_REVERTED_TASK),
  events: attemptRevertedEvents({
    issue: attemptRevertedCheckoutIssue,
    reverted: `${ATTEMPT_REVERTED}. ${replacedFilesSavedIn(ATTEMPT_REVERTED_SAVED_TO)}.`,
  }),
};

const BASE_NOT_VERIFIED_E2E = {
  id: 'V1',
  command: 'npm run e2e',
  reason: 'The end-to-end suite drives the changed checkout flow.',
};
const BASE_NOT_VERIFIED_TEST = {
  id: 'V2',
  command: 'npm test',
  reason: 'The unit tests cover the changed module.',
};

const reviewBaseNotVerifiedProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-review-base-not-verified'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  events: [
    ...everyBriefPassed(undefined, [
      reviewCheck(
        FIXED_TS + 60,
        BASE_NOT_VERIFIED_E2E,
        { status: 'done', moment: 'base', passed: false, duration: 600_000 },
        'implementing',
      ),
      reviewCheck(
        FIXED_TS + 70,
        BASE_NOT_VERIFIED_TEST,
        { status: 'done', moment: 'base', passed: true, duration: 12_000 },
        'implementing',
      ),
    ]),
    finalReviewStarted(FIXED_TS + 900, BASE_PLANNER),
    reviewCheck(FIXED_TS + 1_000, BASE_NOT_VERIFIED_E2E, {
      status: 'done',
      passed: false,
      duration: 600_000,
      newFailures: 0,
      preExisting: 0,
      notVerified: 1,
      detail: 'both runs timed out',
    }),
    reviewCheck(FIXED_TS + 1_500, BASE_NOT_VERIFIED_TEST, {
      status: 'not-run',
      detail: 'V1 failed',
    }),
  ],
};

/** The reviewer rejected a red check that was red at the run base too, and the review passed. */
const reviewBaseRejectedProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-review-base-rejected'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  events: [
    ...everyBriefPassed(undefined, [
      reviewCheck(
        FIXED_TS + 60,
        BASE_NOT_VERIFIED_E2E,
        { status: 'done', moment: 'base', passed: false, duration: 1_100 },
        'implementing',
      ),
      reviewCheck(
        FIXED_TS + 70,
        BASE_NOT_VERIFIED_TEST,
        { status: 'done', moment: 'base', passed: true, duration: 12_000 },
        'implementing',
      ),
    ]),
    finalReviewStarted(FIXED_TS + 900, BASE_PLANNER),
    reviewCheck(FIXED_TS + 1_000, BASE_NOT_VERIFIED_E2E, {
      status: 'done',
      passed: false,
      duration: 1_300,
      newFailures: 0,
      preExisting: 0,
      notVerified: 1,
      detail: "both runs exited with code 1: Error: Cannot find module 'e2e'",
    }),
    reviewCheck(FIXED_TS + 1_500, BASE_NOT_VERIFIED_TEST, {
      status: 'not-run',
      detail: 'V1 failed',
    }),
    {
      ...finalReviewCompleted({
        ts: FIXED_TS + 2_000,
        duration: 22_600,
        verdict: 'pass',
        seat: BASE_PLANNER,
      }),
      verdict: 'pass-with-notes',
      findings: { blocking: 0, minor: 1, outOfScope: 0 },
    },
    {
      type: 'workflow_complete',
      ts: FIXED_TS + 2_100,
      phase: 'complete',
      review: 'passed',
      completedTasks: 3,
    },
  ],
};

/**
 * A Claude Code planner on Auto and a named BUILD profile, after both calls report a model.
 */
function claudeResolvedCrewProjection(): WorkflowFixtureProjection {
  const plannerCall = {
    phase: 'planning',
    callId: 'visual-call-plan',
    role: 'planner',
    backendKind: 'cli',
    runnerName: 'claude',
    model: 'auto',
  } as const;
  const buildSeat = {
    backendKind: 'cli',
    runnerName: 'claude-code',
    model: 'sonnet',
    axes: [],
  } as const;
  const events = implementationProjection.events.flatMap((event): EngineEvent[] => {
    switch (event.type) {
      case 'workflow_started':
        return [
          event,
          {
            type: 'runner_call_session_id',
            ts: FIXED_TS + 20,
            ...plannerCall,
            sequence: 1,
            nativeSessionId: 'visual-plan-session',
            resolvedModel: 'claude-fable-5-1',
          },
        ];
      case 'task_started':
        return [
          {
            ...event,
            tool: 'claude-code',
            model: 'sonnet',
            axes: [],
            implementerProfile: 'worker',
          },
        ];
      case 'runner_call_started':
        return [
          { ...event, ...buildSeat },
          {
            type: 'runner_call_session_id',
            ts: event.ts + 10,
            phase: event.phase,
            ...(event.taskId !== undefined && { taskId: event.taskId }),
            callId: event.callId,
            role: event.role,
            ...buildSeat,
            sequence: event.sequence,
            nativeSessionId: 'visual-build-session',
            resolvedModel: 'claude-sonnet-4-6',
          },
        ];
      case 'runner_call_activity':
        return [{ ...event, ...buildSeat }];
      default:
        return [event];
    }
  });
  return {
    ...implementationProjection,
    scenarioId: scenarioId('workflow-crew-claude-resolved'),
    config: {
      planner: { kind: 'cli', tool: 'claude-code', model: 'auto', effort: 'high' },
      implementerProfiles: {
        default: 'default',
        profiles: {
          default: { kind: 'cli', tool: 'claude-code' },
          worker: { kind: 'cli', tool: 'claude-code', model: 'sonnet' },
        },
      },
      reviewer: { kind: 'cli', tool: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
    },
    events,
  };
}

const refusedReviewAnswer: EngineEventOf<'seat_answer_refused'> = {
  type: 'seat_answer_refused',
  ts: FIXED_TS + 20_010,
  phase: 'final-review',
  seat: 'reviewer',
  reasons: ['Fix task T903 names an unknown criterion: The greeting names the user.'],
};

const crewWideProjection: WorkflowFixtureProjection = {
  ...implementationProjection,
  scenarioId: scenarioId('workflow-crew-wide'),
  config: VISUAL_WIDE_CREW,
  events: implementationProjection.events.map((event): EngineEvent => {
    switch (event.type) {
      case 'task_started':
        return {
          ...event,
          tool: 'antigravity',
          model: AGY_BUILD_SEAT.model,
          axes: seatAxisWords(AGY_BUILD_SEAT),
        };
      case 'runner_call_started':
      case 'runner_call_activity':
        return {
          ...event,
          backendKind: 'cli',
          runnerName: 'antigravity',
          model: AGY_BUILD_SEAT.model,
          axes: seatAxisWords(AGY_BUILD_SEAT),
        };
      default:
        return event;
    }
  }),
};

const applyRecheckWordsRefusedProjection: WorkflowFixtureProjection = {
  ...applyRecheckReviewNoneProjection,
  scenarioId: scenarioId('workflow-apply-recheck-words-refused'),
};

export const crewWideReviewNoneEndProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-crew-wide-review-none'),
  feature: WORKFLOW_FEATURE,
  inputMode: 'normal',
  sidebarVisible: true,
  config: { ...VISUAL_WIDE_CREW, reviewer: 'none' },
  get events(): EngineEvent[] {
    return [
      ...everyBriefPassed().map((event): EngineEvent => {
        switch (event.type) {
          case 'task_started':
            return {
              ...event,
              tool: 'antigravity',
              model: AGY_BUILD_SEAT.model,
              axes: seatAxisWords(AGY_BUILD_SEAT),
            };
          case 'task_completed':
            return { ...event, tool: 'antigravity', model: AGY_BUILD_SEAT.model };
          default:
            return event;
        }
      }),
      { type: 'workflow_complete', ts: FIXED_TS + 450, phase: 'complete', review: 'none' },
    ];
  },
};

const projections = [
  reviewResumeProjection,
  reviewCheckCrashProjection,
  checksRunningProjection,
  idleProjection,
  planningProjection,
  planningQueuedProjection,
  startAttachedFilesProjection,
  composerOutsideFileProjection,
  { ...planningProjection, scenarioId: scenarioId('workflow-composer-long-draft') },
  questionOutsideFileProjection,
  planningPathNoticeProjection,
  startReadinessWarningProjection,
  {
    ...startReadinessWarningProjection,
    scenarioId: scenarioId('workflow-start-readiness-details'),
  },
  retiredAllowedPathsProjection,
  retiredAllowedPathsAtRestProjection,
  startVariantWarningProjection,
  planCompiledProjection,
  planChangedProjection,
  planCardEditedProjection,
  firstBriefAfterPlanProjection,
  // The same brief while its API seat check has run twelve seconds (held by the registry).
  {
    ...firstBriefAfterPlanProjection,
    scenarioId: scenarioId('workflow-brief-check-slow-provider'),
  },
  implementationProjection,
  cliBuildDiffExpandedProjection,
  // The same run a moment after it was continued: the screen holds it and its engine has not
  // started its first call yet (`markWorkflowPaused`, applied by the registry).
  {
    scenarioId: scenarioId('workflow-resuming'),
    feature: implementationProjection.feature,
    inputMode: implementationProjection.inputMode,
    sidebarVisible: implementationProjection.sidebarVisible,
    events: implementationProjection.events.filter(
      (event) => event.type !== 'runner_call_started' && event.type !== 'runner_call_activity',
    ),
  },
  resumingApplyReviewNoneProjection,
  implementationQueuedProjection,
  { ...implementationQueuedProjection, scenarioId: scenarioId('workflow-queue-argument') },
  { ...implementationProjection, scenarioId: scenarioId('workflow-sidebar-command') },
  implementationDeliveredProjection,
  implementationSteerableProjection,
  crewWideProjection,
  {
    ...crewWideProjection,
    scenarioId: scenarioId('workflow-crew-wide-review-none'),
    config: { ...VISUAL_WIDE_CREW, reviewer: 'none' },
  },
  {
    ...implementationProjection,
    scenarioId: scenarioId('workflow-crew-kilo'),
    config: {
      planner: { kind: 'cli', tool: 'kilo-code', model: 'github-copilot/gpt-5.5' },
      implementer: { kind: 'cli', tool: 'kilo-code', model: 'openai/gpt-5.5' },
      reviewer: { kind: 'cli', tool: 'kilo-code', model: 'kilo/kilo-auto/free' },
    },
    events: implementationProjection.events.map((event): EngineEvent => {
      switch (event.type) {
        case 'task_started':
          return { ...event, tool: 'kilo-code', model: 'openai/gpt-5.5', axes: [] };
        case 'runner_call_started':
        case 'runner_call_activity':
          return {
            ...event,
            backendKind: 'cli',
            runnerName: 'kilo-code',
            model: 'openai/gpt-5.5',
            axes: [],
          };
        default:
          return event;
      }
    }),
  },
  claudeResolvedCrewProjection(),
  balanceSpentRecoveryProjection,
  cursorRefusalRecoveryProjection,
  buildRetrySignedOutProjection,
  buildRetryApprovalDeniedProjection,
  modelRefusalProjection('workflow-recovery-route-signed-out', ROUTE_SIGNED_OUT_AUTH),
  modelRefusalProjection('workflow-recovery-model-not-listed', MODEL_NOT_LISTED_AUTH),
  modelRefusalProjection('workflow-recovery-model-refused', MODEL_REFUSED_AUTH),
  reviewModelRefusalProjection,
  planInputTooLargeRecoveryProjection,
  planOutputLimitRecoveryProjection,
  planCorrectionAgainRecoveryProjection,
  balanceSeatSwitchProjection,
  stopSheetRecoveryProjection,
  buildConsultProjection,
  buildConsultRewriteProjection,
  buildConsultSplitProjection,
  buildConsultAnsweredProjection,
  buildConsultGuidedProjection,
  buildConsultContinuedProjection,
  buildChecksContinuedProjection,
  buildBriefCheckProjection,
  buildBriefCheckOwnIdProjection,
  buildBriefCheckBaseWaitProjection,
  buildBaseRerunProjection,
  baseRerunLongCommandProjection,
  checkTimedOutProjection,
  buildFixConsultProjection,
  implementationRetryProjection,
  reviewFixProjection,
  reviewFixCyclesProjection,
  {
    ...reviewFixCyclesProjection,
    scenarioId: scenarioId('workflow-review-after-fix-brief'),
    events: [
      ...reviewFixCyclesProjection.events.slice(0, -3),
      {
        type: 'full_suite',
        ts: FIXED_TS + 4_900,
        phase: 'final-review',
        status: 'done',
        moment: 'plan',
        id: 'K1',
        command: 'npm test',
        passed: true,
      },
    ],
  },
  reviewStuckPlannerProjection,
  rejectedRerunProjection,
  applyRereviewProjection,
  reviewVerifyRerunProjection,
  completeAfterFixTasksProjection,
  reviewFixNoChangeProjection,
  finalReviewProjection,
  finalReviewPlanCheckProjection,
  finalReviewPlanCheckRunningProjection,
  reviewVerifyProjection,
  reviewVerifyPreExistingProjection,
  stoppingReviewProjection,
  // The reviewer's first answer broke its contract; no row shows the refusal, and the second call answers again.
  {
    ...finalReviewProjection,
    scenarioId: scenarioId('workflow-review-answering-again'),
    events: [
      ...finalReviewProjection.events,
      {
        type: 'runner_call_completed',
        ts: FIXED_TS + 20_000,
        phase: 'final-review',
        callId: 'visual-review-call-001',
        role: 'review',
        backendKind: 'cli',
        runnerName: 'codex',
        model: CODEX_REVIEW_SEAT.model,
        axes: seatAxisWords(CODEX_REVIEW_SEAT),
        attempt: 1,
        sequence: 0,
        status: 'completed',
        error: null,
        partial: false,
        startedAt: FIXED_TS + 520,
        endedAt: FIXED_TS + 20_000,
        durationMs: 19_480,

        nativeSessionId: null,
      },
      refusedReviewAnswer,
      {
        type: 'runner_call_started',
        ts: FIXED_TS + 20_020,
        phase: 'final-review',
        callId: 'visual-review-call-002',
        role: 'review',
        backendKind: 'cli',
        runnerName: 'codex',
        model: CODEX_REVIEW_SEAT.model,
        axes: seatAxisWords(CODEX_REVIEW_SEAT),
        attempt: 1,
        sequence: 1,
      },
    ],
  },
  {
    ...finalReviewProjection,
    scenarioId: scenarioId('workflow-review-verdict-only'),
    events: finalReviewProjection.events
      .filter((event) => event.type !== 'review_checks')
      .flatMap((event): EngineEvent[] =>
        event.type === 'review_started'
          ? [
              event,
              {
                type: 'user_message',
                ts: event.ts + 10,
                phase: event.phase,
                text: 'Keep the cache key.',
                qa: [{ question: 'Keep the cache key?', answer: 'Keep the cache key.' }],
              },
              {
                type: 'review_completed',
                ts: event.ts + 20,
                phase: event.phase,
                scope: 'final',
                tool: event.tool,
                verdict: 'pass',
                duration: 20,
              },
              { ...event, ts: event.ts + 40 },
              { type: 'review_step', ts: event.ts + 40, phase: event.phase, step: 'verdict' },
            ]
          : [event],
      ),
  },
  // Pause after this brief on the last brief parks the run before the review; it then continues.
  {
    ...finalReviewProjection,
    scenarioId: scenarioId('workflow-review-after-pause'),
    events: finalReviewProjection.events.flatMap((event): EngineEvent[] =>
      event.type === 'review_started'
        ? [
            {
              type: 'turn_interrupted',
              ts: event.ts - 20,
              phase: 'implementing',
              source: 'user',
              at: 'boundary',
              step: { kind: 'review', cycle: 0 },
            },
            {
              type: 'workflow_resumed',
              ts: event.ts - 10,
              phase: 'implementing',
              inProcess: true,
            },
            event,
            { type: 'review_step', ts: event.ts, phase: event.phase, step: 'verdict' },
          ]
        : [event],
    ),
  },
  reviewCorrectedProjection,
  reviewTaskCadenceProjection,
  reviewTaskOutOfScopeProjection,
  ...(['passed', 'failed'] as const).map(
    (review): WorkflowFixtureProjection => ({
      scenarioId: scenarioId(`workflow-review-settled-${review}`),
      feature: WORKFLOW_FEATURE,
      inputMode: 'normal',
      sidebarVisible: true,
      events: [
        { type: 'workflow_started', ts: FIXED_TS, phase: 'planning', feature: WORKFLOW_FEATURE },
        { type: 'plan_approved', ts: FIXED_TS + 50, phase: 'reviewing-plan' },
        { ...FIXTURE_TASKS_PLANNED, ts: FIXED_TS + 60 },
        ...FIXTURE_PLANNED_BRIEFS.flatMap((brief, index) => [
          orphanBriefStarted(brief, FIXED_TS + 100 * (index + 1)),
          fixtureBriefPassed(brief, FIXED_TS + 100 * (index + 1) + 10),
        ]),
        finalReviewStarted(FIXED_TS + 1_000, BASE_PLANNER),
        finalReviewCompleted({
          ts: FIXED_TS + 8_000,
          duration: 7_000,
          verdict: review === 'passed' ? 'pass' : 'fail',
          seat: BASE_PLANNER,
        }),
        { type: 'workflow_complete', ts: FIXED_TS + 8_000, phase: 'complete', review },
      ],
    }),
  ),
  {
    scenarioId: scenarioId('workflow-review-settled-unverified'),
    feature: WORKFLOW_FEATURE,
    inputMode: 'normal',
    sidebarVisible: true,
    events: [
      { type: 'workflow_started', ts: FIXED_TS, phase: 'planning', feature: WORKFLOW_FEATURE },
      { type: 'plan_approved', ts: FIXED_TS + 50, phase: 'reviewing-plan' },
      { ...FIXTURE_TASKS_PLANNED, ts: FIXED_TS + 60 },
      ...FIXTURE_PLANNED_BRIEFS.flatMap((brief, index) => [
        orphanBriefStarted(brief, FIXED_TS + 100 * (index + 1)),
        fixtureBriefPassed(brief, FIXED_TS + 100 * (index + 1) + 10),
      ]),
      finalReviewStarted(FIXED_TS + 1_000, BASE_PLANNER),
      finalReviewCompleted({
        ts: FIXED_TS + 8_000,
        duration: 7_000,
        verdict: 'fail',
        seat: BASE_PLANNER,
        findings: { blocking: 0, minor: 0, outOfScope: 0, unverifiedCriteria: 4 },
      }),
      { type: 'workflow_complete', ts: FIXED_TS + 8_000, phase: 'complete', review: 'failed' },
    ],
  },
  {
    scenarioId: scenarioId('workflow-review-settled-set-aside'),
    feature: WORKFLOW_FEATURE,
    inputMode: 'normal',
    sidebarVisible: true,
    events: [
      { type: 'workflow_started', ts: FIXED_TS, phase: 'planning', feature: WORKFLOW_FEATURE },
      { type: 'plan_approved', ts: FIXED_TS + 50, phase: 'reviewing-plan' },
      { ...FIXTURE_TASKS_PLANNED, ts: FIXED_TS + 60 },
      reviewCheck(
        FIXED_TS + 70,
        REVIEW_CHECK_TYPECHECK,
        { status: 'done', moment: 'base', passed: true, duration: 8_000 },
        'implementing',
      ),
      reviewCheck(
        FIXED_TS + 80,
        REVIEW_CHECK_TEST,
        { status: 'done', moment: 'base', passed: true, duration: 9_000 },
        'implementing',
      ),
      ...FIXTURE_PLANNED_BRIEFS.flatMap((brief, index) => [
        orphanBriefStarted(brief, FIXED_TS + 100 * (index + 1)),
        fixtureBriefPassed(brief, FIXED_TS + 100 * (index + 1) + 10),
      ]),
      finalReviewStarted(FIXED_TS + 1_000, BASE_PLANNER),
      reviewCheck(FIXED_TS + 1_100, REVIEW_CHECK_TYPECHECK, { status: 'done', passed: true }),
      reviewCheck(FIXED_TS + 2_100, REVIEW_CHECK_TEST, {
        status: 'done',
        passed: false,
        newFailures: 1,
        preExisting: 0,
      }),
      finalReviewCompleted({
        ts: FIXED_TS + 8_000,
        duration: 7_000,
        verdict: 'pass',
        seat: BASE_PLANNER,
        setAside: [
          {
            id: 'V2.1',
            reason:
              'Transient 60 s timeout under load. No task changed this test, and it passes in 50 s when it runs alone.',
          },
        ],
      }),
      { type: 'workflow_complete', ts: FIXED_TS + 8_000, phase: 'complete', review: 'passed' },
    ],
  },
  ...(['summary', 'compaction'] as const).map(
    (role): WorkflowFixtureProjection => ({
      ...finalReviewProjection,
      scenarioId: scenarioId(`workflow-review-${role}`),
      events: finalReviewProjection.events.map(
        (event): EngineEvent => (event.type === 'runner_call_started' ? { ...event, role } : event),
      ),
    }),
  ),
  reviewChecksOffProjection,
  reviewNoneEndProjection,
  applyRecheckReviewNoneProjection,
  applyRecheckWordsRefusedProjection,
  reviewFixNarrowRailProjection,
  taskStatusesProjection,
  implementationEscalatedProjection,
  implementationExtractedCodeProjection,
  implementationNarrationProjection,
  nativeBuildFinalTextProjection,
  implementationSubagentTextProjection,
  implementationParallelSubagentsProjection,
  implementationCommandCodeProjection,
  implementationAdjacentNarrationProjection,
  implementationFencedHandBackProjection,
  implementationHandBackUnclosedQuoteProjection,
  continuousTranscriptProjection,
  validationProjection,
  reviewProjection,
  reviewLongProjection,
  stopSheetPlanLongProjection,
  reviewSubagentRowProjection,
  approvalConfirmProjection,
  approvalConfirmPackageProjection,
  approvalDraftDeletedProjection,
  approvalConfirmOverDraftProjection,
  approvalConfirmReasonProjection,
  approvalWordsStayProjection,
  approvalWordNudgeProjection,
  approvalConfirmSecretProjection,
  { ...approvalConfirmProjection, scenarioId: scenarioId('workflow-approval-confirm-short') },
  { ...approvalConfirmProjection, scenarioId: scenarioId('workflow-approval-confirm-no-room') },
  approvalConfirmLongPathProjection,
  planCardProjection,
  { ...planCardProjection, scenarioId: scenarioId('workflow-plan-card-short') },
  { ...planCardProjection, scenarioId: scenarioId('workflow-plan-card-external-editor') },
  { ...planCardProjection, scenarioId: scenarioId('workflow-plan-card-commenting') },
  { ...planCardProjection, scenarioId: scenarioId('workflow-plan-card-typed-command') },
  { ...planCardProjection, scenarioId: scenarioId('workflow-plan-card-usage-refused') },
  { ...planCardProjection, scenarioId: scenarioId('workflow-plan-card-steer-row') },
  { ...planCardProjection, scenarioId: scenarioId('workflow-plan-card-request-empty') },
  { ...planCardProjection, scenarioId: scenarioId('workflow-plan-card-over-draft') },
  { ...planCardProjection, scenarioId: scenarioId('workflow-plan-card-over-approve') },
  planCardConfirmWordsProjection,
  {
    ...planningProjection,
    scenarioId: scenarioId('workflow-plan-repairing'),
    events: [
      ...planningProjection.events,
      {
        type: 'planner_status',
        ts: FIXED_TS + 100,
        phase: 'planning',
        status: 'running',
        tool: 'claude-code',
        model: BASE_PLANNER.model,
        call: 'plan',
        turn: 'repair',
      },
    ],
  },
  {
    ...planCompiledProjection,
    scenarioId: scenarioId('workflow-plan-repaired'),
    events: [
      { type: 'workflow_started', ts: FIXED_TS, phase: 'planning', feature: WORKFLOW_FEATURE },
      {
        type: 'info',
        ts: FIXED_TS + 2,
        phase: 'planning',
        message: 'The revised plan passes its checks.',
      },
    ],
  },
  planCardRenderNoteProjection,
  planCardReviewNoneProjection,
  planCardNoImageReviewerProjection,
  planCardSharedCommandProjection,
  planCardSessionPathProjection,
  planCardLongGateProjection,
  { ...planCardProjection, scenarioId: scenarioId('workflow-selection-copy') },
  questionProjection,
  { ...questionProjection, scenarioId: scenarioId('workflow-question-short') },
  { ...questionProjection, scenarioId: scenarioId('workflow-planner-question-short') },
  {
    ...questionProjection,
    scenarioId: scenarioId('workflow-planner-question-free-short'),
    question: {
      prompt: 'Type your answer…',
      answer: '',
      questions: [
        {
          id: 'target',
          type: 'input',
          text: 'Which file or module do you want refactored?',
        },
      ],
    },
  },
  questionOverflowProjection,
  questionDefaultProjection,
  questionInputProjection,
  plannerReplyProjection,
  answeredQuestionsProjection,
  repliedQuestionsProjection,
  unansweredQuestionsProjection,
  consultQuestionProjection,
  consultGuardQuestionProjection,
  {
    ...consultQuestionProjection,
    scenarioId: scenarioId('workflow-consult-answer-typed'),
    question: {
      prompt: 'Reply to the planner…',
      answer: '',
      questions: [{ id: 'consult-store', type: 'input', text: 'Which store?' }],
    },
  },
  pausedMidBriefProjection,
  pausedCutSeatProjection,
  resumedKeptWorkProjection,
  resumedCutBriefProjection,
  pausedBoundaryProjection,
  pausedBeforeTaskReviewProjection,
  pausedBeforeCompletionProjection,
  stoppingProjection,
  stopSteerRefusedProjection,
  failureProjection,
  movedProjectSkipProjection,
  plannerCommandsRefusedProjection,
  touchedNotSuggestedProjection,
  betweenBriefsProjection,
  planCheckRefusedProjection,
  planCheckNotRunProjection,
  {
    ...planCheckNotRunProjection,
    scenarioId: scenarioId('workflow-plan-check-missing-program'),
    events: planCheckNotRunProjection.events.map((event) =>
      event.type === 'full_suite'
        ? { ...event, command: 'npm test', detail: 'sh: mocha: command not found' }
        : event,
    ),
  },
  planCheckNoTestFileProjection,
  briefCheckUnranRedProjection,
  planCheckPreExistingProjection,

  completedOrphanRowsProjection,
  taskRowsContextFitProjection,
  contextWindowRecoveryProjection,
  usageLimitRecoveryProjection,
  noFallbackRecoveryProjection,
  fallbackUsedRecoveryProjection,
  fallbackNotInstalledRecoveryProjection,
  retryExhaustedRecoveryProjection,
  shortRecoveryProjection,
  unansweredQuestionRecoveryProjection,
  longQuestionRecoveryProjection,
  {
    ...longQuestionRecoveryProjection,
    scenarioId: scenarioId('workflow-recovery-long-question-draft'),
  },
  maskedQuestionRecoveryProjection,
  openQuoteQuestionRecoveryProjection,
  openQuoteTitleRecoveryProjection,
  cannotRecoveryProjection,
  manyFilesRecoveryProjection,
  {
    ...retryExhaustedRecoveryProjection,
    scenarioId: scenarioId('workflow-recovery-slash-draft'),
  },
  steerRefusedRecoveryProjection,
  commandImageRefusedProjection,
  {
    ...retryExhaustedRecoveryProjection,
    scenarioId: scenarioId('workflow-recovery-slash-list'),
  },
  reviewFailedRecoveryProjection,
  reviewFailedReviewNoneProjection,
  reviewFixAgainProjection,
  reviewUnverifiedRecoveryProjection,
  reviewNoImagesRecoveryProjection,
  reviewQuestionRecoveryProjection,
  reviewRedCheckRecoveryProjection,
  reviewFixQuestionProjection,
  taskReviewNoProgressRecoveryProjection,
  checksMissingProgramRecoveryProjection,
  checksUnrunnableRecoveryProjection,
  reviewNoneInPlaceRecoveryProjection,
  applyConflictRecoveryProjection,
  applyConflictSentenceProjection,
  resumedApplyPartialRecoveryProjection,
  {
    ...resumedApplyPartialRecoveryProjection,
    scenarioId: scenarioId('workflow-recovery-apply-partial-words'),
  },
  reviewContractProjection,
  reviewPromptTooLargeProjection,
  buildPromptTooLargeProjection,
  reviewContextRecoveryProjection,
  reviewCallFailedRecoveryProjection,
  taskReviewCallFailedRecoveryProjection,
  leftIsolationRecoveryProjection,
  leftIsolationInPlaceRecoveryProjection,
  checkoutChangedRecoveryProjection,
  repeatedTimeoutRecoveryProjection,
  runnerCheckFailedRecoveryProjection,
  runnerCheckFailedDriftRecoveryProjection,
  resolvedRetryRecoveryProjection,
  resolvedSkipRecoveryProjection,
  resolvedDependencySkipRecoveryProjection,
  resolvedApplyRetryRecoveryProjection,
  liveApplyingProjection,
  liveApplyingHomeQueuedProjection,
  implementationAfterRetryProjection,
  apiContextRecoveryProjection,
  ...signInRecoveryProjections,
  planSeatRecoveryProjection,
  planTimeoutRecoveryProjection,
  claudePlannerMutationProjection,
  planRunnerCheckFailedRecoveryProjection,
  planChecksRecoveryProjection,
  planQuestionsRecoveryProjection,
  planQuestionsLongRecoveryProjection,
  planSeatSwappedProjection,
  reviewSeatRecoveryProjection,
  reviewRunnerCheckFailedDriftRecoveryProjection,
  hintSeatRecoveryProjection,
  seatSwitchedProjection,
  consultQuotaFallbackProjection,
  manualSeatSwitchedProjection,
  crewChangedSeatProjection,
  reviewSeatNoImageProjection,
  planActivityProjection,
  planningClaudeFramesProjection,
  planningCutPathsProjection,
  implementationSilentProjection,
  implementationToolRunningProjection,
  implementationStreamedTargetsProjection,
  implementationSilentBareProjection,
  implementationShellWrapperProjection,
  implementationToolDetailsProjection,
  implementationSearchFoldersProjection,
  implementationReadPathsProjection,
  reviewCheckRunningProjection,
  reviewCheckReusedProjection,
  reviewRenderRunningProjection,
  reviewPauseRequestedProjection,
  planningSeatChangeProjection,
  planCardSeatChangeProjection,
  implementationSeatChangeProjection,
  buildBriefCheckSeatChangeProjection,
  implementationShellSeatProjection,
  implementationShellSeatResolvedProjection,
  usageLimitSeatSavedProjection,
  recoveryEmptyEnterProjection,
  recoveryTypedWordsProjection,
  finalReviewSeatChangeProjection,
  resumedReviewFixSeatProjection,
  reviewCheckLongCommandProjection,
  reviewLegacySuiteProjection,
  reviewBaseRerunProjection,
  reviewBaseMixedProjection,
  fixCheckRunningProjection,
  fixCheckStoppedContinuedProjection,
  fixCheckDoneProjection,
  fixCheckOffProjection,
  fixCheckRedThenVerifyProjection,
  attemptRevertedProjection,
  attemptRevertedCheckoutProjection,
  reviewBaseNotVerifiedProjection,
  reviewBaseRejectedProjection,
  reviewRedGateProjection,
  plannerSessionExpiredProjection,
  planUsageLimitProjection,
  outputLimitWarningProjection,
  liveSeatWaitProjection,
  planningSeatWaitProjection,
  finalReviewSeatWaitProjection,
  planningSeatRetryProjection,
  buildSeatRetryProjection,
  finalReviewSeatRetryProjection,
  finalReviewFindingsProjection,
] as const;

function settledReviewProjection(projection: WorkflowFixtureProjection): WorkflowFixtureProjection {
  const events = projection.events;
  const end = events.findLast((event) => event.type === 'workflow_complete');
  if (end === undefined) return projection;
  const tasks = new Map<string, ReturnType<typeof makeTask>>();
  for (const event of events) {
    if (event.type === 'task_completed' || event.type === 'task_skipped')
      tasks.set(
        event.taskId,
        makeTask({
          id: event.taskId,
          title: event.title,
          status: event.type === 'task_skipped' ? 'skipped' : 'done',
        }),
      );
  }
  const state = makeWorkflowState({
    phase: 'complete',
    feature: projection.feature,
    tasks: [...tasks.values()],
    currentTaskIndex: tasks.size,
    reviewStatus: end.review,
    ...(end.review === 'none' && { reviewerSeat: 'none' }),
    workspace: {
      kind: 'worktree',
      path: '.splitbrief/worktrees/visual/workspace',
      base: { snapshotId: 'workspace-base', head: null },
    },
    ...(end.review === 'failed' && { closed: { as: 'ended', at: new Date(end.ts).toISOString() } }),
  });
  const review = events.findLast(
    (event) => event.type === 'review_completed' && event.scope === 'final',
  );
  const skipped = state.tasks.filter((task) => task.status === 'skipped').length;
  const summary = makeSummary({
    feature: projection.feature,
    totalTasks: tasks.size,
    plannerTool: BASE_PLANNER.tool,
    plannerModel: BASE_PLANNER.model,
    implementerTool: BASE_IMPLEMENTER.provider,
    implementerModel: BASE_IMPLEMENTER.model,
    ...(end.review === 'none' && { reviewerSeat: 'none' }),
    completedByLocal: tasks.size - skipped,
    skipped,
    totalTime: end.ts - (events[0]?.ts ?? end.ts),
    ...(review?.type === 'review_completed' && {
      reviewerTool: review.tool,
      reviewerModel: review.model,
      review: {
        verdict:
          review.verdict === 'pass-with-notes'
            ? 'pass_with_notes'
            : review.verdict === 'pass' || review.verdict === 'fail'
              ? review.verdict
              : null,
        critical: review.findings?.blocking ?? 0,
        warnings: review.findings?.minor ?? 0,
        notes: review.findings?.outOfScope ?? 0,
      },
    }),
  });
  return {
    ...projection,
    atRest: stoppedFixtureRoute(projection.scenarioId, state, events, summary),
  };
}

/**
 * A live run publishes who reads a message typed now from its saved state at each change
 * (`publishMessageReader`), before the event of the step that saved it, and once after the run
 * starts. The fixture run saves no state, so the state comes from its events:
 * the phase, the briefs and their position, the brief its last `task_started` or BUILD call
 * dispatched, a task review open from its `review_started` until a brief or its fix cycle starts,
 * and the step a `turn_interrupted` parked. A `workflow_resumed` takes a stopped state through
 * `RESUME_STEP`, as the run does before it goes on. A recorded log keeps the events it recorded.
 */
function withReaderEvents(projection: WorkflowFixtureProjection): WorkflowFixtureProjection {
  if (projection === spentB2ReplayProjection) return projection;
  return new Proxy(projection, {
    get(target, key, receiver) {
      return key === 'events' ? readerEvents(target) : Reflect.get(target, key, receiver);
    },
  });
}

function readerEvents(projection: WorkflowFixtureProjection): EngineEvent[] {
  const reviewNone = resolveReviewCadence(visualConfig(projection.config)) === 'none';
  let view = EMPTY_RUN_VIEW;
  let published = EMPTY_RUN_VIEW.messageReader;
  let dispatched: TaskId | undefined;
  let reviewAfter: TaskId | undefined;
  let stop: WorkflowState['interruptedStep'];
  return projection.events.flatMap((event): EngineEvent[] => {
    view = reduceRunView(view, event);
    if (event.type === 'task_started') {
      dispatched = event.taskId;
      reviewAfter = undefined;
    }
    if (
      event.type === 'runner_call_started' &&
      event.role === 'implementer' &&
      event.taskId !== undefined
    )
      dispatched = taskId(event.taskId);
    if (event.type === 'review_started' && event.afterTaskId !== undefined)
      reviewAfter = taskId(event.afterTaskId);
    if (event.type === 'review_fix_started') reviewAfter = undefined;
    if (event.type === 'turn_interrupted' && event.step !== undefined) {
      stop = {
        step: event.step,
        source: event.source ?? 'user',
        ...(event.at !== undefined && { cut: event.at }),
        at: new Date(event.ts).toISOString(),
      };
    }
    let state: WorkflowState = {
      ...createInitialState(projection.feature),
      phase: view.phase,
      tasks: view.briefs.tasks.map((task) =>
        makeTask({ id: task.id, title: task.title, status: task.status }),
      ),
      currentTaskIndex: Math.max(view.briefs.currentTask - 1, 0),
      ...(dispatched !== undefined && { dispatchedTaskId: dispatched }),
      ...(reviewAfter !== undefined && {
        pendingScheduledReview: { afterTaskId: reviewAfter },
      }),
      ...(stop !== undefined && { interruptedStep: stop, awaitingContinue: true }),
    };
    if (event.type === 'workflow_resumed' && isStopped(state)) {
      state = transition(state, { type: 'RESUME_STEP' });
      stop = state.interruptedStep;
      dispatched = state.dispatchedTaskId;
    }
    const reader = messageReader(state, reviewNone);
    const fields = messageReaderFields(reader);
    const recordedEvent = event.type === 'message_queued' ? { ...event, ...fields } : event;
    if (sameMessageReader(published, reader)) return [recordedEvent];
    published = reader;
    const readerEvent: EngineEvent = {
      type: 'queue_reader',
      ts: event.ts,
      phase: view.phase,
      ...fields,
    };
    return event.type === 'workflow_started' || event.type === 'workflow_resumed'
      ? [recordedEvent, readerEvent]
      : [readerEvent, recordedEvent];
  });
}

export const workflowFixtureProjections: ReadonlyMap<ScenarioId, WorkflowFixtureProjection> =
  new Map(
    [
      ...projections,
      longCallFoldProjection,
      spentB2ReplayProjection,
      retainedWorkspaceProjection,
      cliStopContinuedProjection,
      closedQueueProjection,
      checksFoldProjection,
      checksFailedProjection,
      checksBaseProjection,
      ...atRestProjections,
    ].map((projection) => [
      projection.scenarioId,
      /^workflow-review-(?:settled-.+|base-rejected|check-crash|corrected|none-end|resumed|verify-rerun)$/u.test(
        projection.scenarioId,
      )
        ? settledReviewProjection(withReaderEvents(projection))
        : withReaderEvents(projection),
    ]),
  );

/** The halt on screen: the one the resumed state carries, or the one its run raises. */
export function fixtureHalt(projection: WorkflowFixtureProjection): RecoveryIssue | undefined {
  return projection.resumeState?.pendingRecovery ?? projection.resumedRun?.halt;
}

/**
 * A gate, a question or a halt's panel stands in the body over the feedback row. The stop sheet and
 * the result menu stand under it, in the footer.
 */
export function fixturePanelInBody(projection: WorkflowFixtureProjection, cols: number): boolean {
  return (
    fixtureHalt(projection) !== undefined || getWorkflowFixturePromptRows(projection, cols) > 0
  );
}

/** The text the question panel prints: a clarification prompt, or the halt on screen. */
export function fixtureQuestionHint(projection: WorkflowFixtureProjection): string | null {
  if (projection.question !== undefined) return projection.question.prompt;
  const halt = fixtureHalt(projection);
  return halt === undefined ? null : formatRecoveryPrompt(halt);
}

export function getWorkflowFixturePromptRows(
  projection: WorkflowFixtureProjection,
  cols: number,
): number {
  const approval = projection.approval ?? projection.approvalAfterMount;
  const approvalState: ApprovalPromptState =
    approval === undefined
      ? { status: 'idle' }
      : {
          status: 'pending',
          request: {
            tier: 'confirm',
            actionClass: approval.actionClass ?? 'package_change',
            actionDescription: approval.actionDescription,
            taskId: WORKFLOW_FIXTURE_TASK_ID,
            phase: 'reviewing-plan',
          },
          resolve: () => {},
        };
  const questionHint = projection.inputMode === 'question' ? fixtureQuestionHint(projection) : null;
  return getWorkflowPromptRows({
    approvalState,
    questionHint,
    // Esc closed the panel: the round has left the prompt for the transcript.
    questions: projection.questionPreview === 'closed' ? [] : projection.question?.questions,
    // The question the fixture's afterMount leaves on screen, and whether its answer is focused.
    questionIndex: projection.questionPreview === 'overflow-back' ? 1 : 0,
    questionWriting: projection.questionPreview === 'write',
    // The chrome facts ask whether a panel is open, not how tall it is at one height, so the plan
    // card is measured unshed.
    review: {
      artifact: projection.reviewArtifact ?? null,
      confirms: [],
      budgetRows: Number.POSITIVE_INFINITY,
    },
    cols,
  });
}

function projectionStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(projectionStrings);
  if (value === null || typeof value !== 'object') return [];
  return Object.values(value).flatMap(projectionStrings);
}

function measuredProjectionString(projection: WorkflowFixtureProjection, value: string): string {
  if (projection.scenarioId !== implementationStreamedTargetsProjection.scenarioId) {
    return value;
  }
  const relativeTarget = relative(VISUAL_FIXTURE_PROJECT_DIR, STREAMED_READ_PATH);
  const absoluteEscaped = JSON.stringify(STREAMED_READ_PATH).slice(1, -1);
  const relativeEscaped = JSON.stringify(relativeTarget).slice(1, -1);
  const escaped = value.split(absoluteEscaped).join(relativeEscaped);
  if (absoluteEscaped === STREAMED_READ_PATH) return escaped;
  return escaped.split(STREAMED_READ_PATH).join(relativeTarget);
}

export function assertProjectionBounds(projection: WorkflowFixtureProjection): void {
  if (projection.events.length > WORKFLOW_FIXTURE_BOUNDS.maxEventsPerFixture) {
    throw new Error(`Workflow fixture ${projection.scenarioId} exceeds the event bound`);
  }
  const halts = [
    usageLimitRecoveryIssue(),
    planSeatRecoveryIssue(),
    planTimeoutRecoveryIssue(),
    reviewSeatRecoveryIssue(),
    planConsultHaltIssue(),
    planSwappedRecoveryIssue(),
    modelRefusalRecoveryIssue(ROUTE_SIGNED_OUT_AUTH),
    modelRefusalRecoveryIssue(MODEL_NOT_LISTED_AUTH),
    modelRefusalRecoveryIssue(MODEL_REFUSED_AUTH),
    reviewContractRecoveryIssue,
    reviewPromptTooLargeRecoveryIssue,
    buildPromptTooLargeRecoveryIssue,
    cursorRefusalRecoveryIssue(),
    runnerCheckFailedDriftRecoveryIssue,
    attemptRevertedCheckoutIssue,
  ];
  const engineHaltText = [
    ...halts.flatMap((issue) => [issue.message, ...issue.details]),
    ...signInRecoveryProjections.flatMap(({ events, resumeState }) => {
      const issue = resumeState?.pendingRecovery;
      return [
        ...(issue === undefined ? [] : [issue.facts?.providerMessage, ...issue.details]),
        ...events.flatMap((event) => (event.type === 'error' ? [event.message] : [])),
      ];
    }),
    runnerHaltRow(
      usageLimitRecoveryIssue(),
      getRunnerCatalogDisplayName(visualConfig().implementer),
      OLLAMA_LIMIT_WORDS,
    ),
    runnerDefectRow(
      modelRefusalRecoveryIssue(ROUTE_SIGNED_OUT_AUTH),
      getRunnerCatalogDisplayName(OPENCODE_ROUTE_SEAT),
      NO_ROUTE_WORDS,
    ),
    reviewContractErrorMessage,
    runnerHaltRow(
      cursorRefusalRecoveryIssue(),
      getRunnerCatalogDisplayName(CURSOR_REFUSAL_SEAT),
      CURSOR_MODEL_REFUSAL,
    ),
  ];
  const oversized = projectionStrings(projection).find(
    // The answered card's flat text joins its bounded qa pairs; it is not independent content.
    // Nor is a halt the engine composed around the tool's own bounded words, or the plan card's
    // plan.md and plan.json, which the plan formatter and the plan schema write whole, or the
    // implementer's JSON report, which the transcript reads as one summary line, or a start
    // warning, which readiness words as its summary, its details and its fix, or a fix check's
    // failure text, which lists its bounded failure keys under the verdict, or the review seat
    // note the run composes whole after a seat change, or the question written long to be cut, or
    // a red reviewer check's input, which the run composes from the check's failure text.
    (value) =>
      value !== planCardProjection.review?.source &&
      value !== planCardProjection.review?.planJson &&
      value !== planCardRenderNoteProjection.review?.source &&
      value !== planCardRenderNoteProjection.review?.planJson &&
      value !== planCardReviewNoneProjection.review?.source &&
      value !== planCardReviewNoneProjection.review?.planJson &&
      value !== planCardNoImageReviewerProjection.review?.source &&
      value !== planCardSharedCommandProjection.review?.source &&
      value !== planCardSharedCommandProjection.review?.planJson &&
      value !== planCardLongGateProjection.review?.source &&
      value !== planCardLongGateProjection.review?.planJson &&
      value !== ANSWERED_QUESTIONS_TEXT &&
      value !== RESUMED_REPORT_TEXT &&
      value !== FIX_CHECK_RETRY_TEXT &&
      value !== NO_IMAGE_REVIEW_SEAT_NOTE &&
      value !== BASE_RERUN_LONG_COMMAND &&
      !(projection.scenarioId === RESOLVED_SKIP_ID && value === RESOLVED_SKIP_RESTORE_WARNING) &&
      !value.includes(LONG_QUESTION) &&
      !value.includes(LONG_PLANNER_REASON) &&
      value !== RED_CHECK_INPUT.text &&
      !retainedWorkspaceNotices.includes(value) &&
      !engineHaltText.includes(value) &&
      !startReadinessWarningsForFixture.some((warning) => warning.message === value) &&
      !startVariantWarningsForFixture.some((warning) => warning.message === value) &&
      measuredProjectionString(projection, value).length >
        WORKFLOW_FIXTURE_BOUNDS.maxStringLength &&
      !projection.question?.questions?.some(
        (question) =>
          question.type === 'choice' &&
          question.options.includes(value) &&
          value.length <= WORKFLOW_FIXTURE_BOUNDS.maxQuestionOptionLength,
      ),
  );
  if (oversized !== undefined) {
    throw new Error(`Workflow fixture ${projection.scenarioId} exceeds the string bound`);
  }
}

for (const projection of projections) assertProjectionBounds(projection);
