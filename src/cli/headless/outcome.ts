import { publication, publicationRecord } from '../../utils/display-text/publication.js';
import { recoveryActionLabel } from '../../core/recovery/action-label.js';
import {
  cannotDetail,
  reviewFailedCause,
  reviewName,
  withReviewFilePointer,
} from '../../core/recovery/causes.js';
import { haltOf, recoveryHaltLabel } from '../../core/recovery/halt.js';
import { reportedDetail, reportedProviderMessage } from '../../core/recovery/reported.js';
import { formatResetAt } from '../../core/recovery/reset-clock.js';
import {
  continueRunCommand,
  headlessFlag,
  type HeadlessFlag,
  formatResumeCommand,
  continuesHeadless,
  needsWriteConfirmation,
  needsReviewSeatChange,
  recommendedSwapCandidate,
} from '../../core/recovery/resume-command.js';
import { formatSwapCandidateLabel } from '../../core/recovery/swap-candidate-label.js';
import { recoveryFactString } from '../../core/schemas/recovery/facts.js';
import type { WorkflowState } from '../../core/schemas/workflow/state.js';
import { sessionStatusWord } from '../../core/sessions/display.js';
import type { SessionRef } from '../../core/types/session-ref.js';
import { readSession } from '../../core/sessions/io.js';
import {
  isAnsweredApplyRecovery,
  deriveRunStatus,
  runReviewStatus,
} from '../../core/sessions/run/status.js';
import {
  canAnswerPlanningRoundWithDefaults,
  questionLine,
} from '../../core/state/planning-conversation.js';
import { writeHeadlessJsonRecord } from '../../engine/events/public-json.js';
import { cliError } from '../errors.js';
import { readyToApplyGuidance } from '../sessions/resolve.js';

/**
 * `--plain` owns the same stdout, so the NDJSON records below are written only
 * for the JSON rendering. Every one of them is followed by a thrown `cliError`,
 * whose message carries the same fact to stderr in both modes.
 */
type RecordWriter = typeof writeHeadlessJsonRecord;

const NO_RECORD: RecordWriter = () => undefined;

export function recordWriterFor(plain: boolean): RecordWriter {
  return plain ? NO_RECORD : writeHeadlessJsonRecord;
}

export function emitRecoveryAndFailIfPending({
  state,
  sessionId,
  projectDir,
  reviewNone,
  plain,
  writeRecord = recordWriterFor(plain),
}: {
  state: WorkflowState | null;
  sessionId: string;
  projectDir: string;
  /** REVIEW None in the config the next pass runs on: the line names the row the panel shows. */
  reviewNone: boolean;
  plain: boolean;
  writeRecord?: RecordWriter;
}): void {
  const ref = { projectDir, sessionId };
  const conversation = state?.pendingPlannerConversation;
  if (
    conversation !== undefined &&
    !conversation.answered &&
    state?.pendingRecovery === undefined &&
    !canAnswerPlanningRoundWithDefaults(conversation)
  ) {
    const resumeCommand = continueRunCommand(ref);
    const message = conversation.text.trim() || conversation.questions.map(questionLine).join('\n');
    writeRecord(
      publicationRecord({
        type: 'input_required',
        sessionId,
        call: conversation.call,
        message,
        questions: conversation.questions,
        resumeCommand,
      }),
      process.stdout,
    );
    throw cliError(
      publication(`The planner needs your reply.\n${message}\nContinue with: `, resumeCommand),
      1,
    );
  }
  const issue = state?.pendingRecovery;
  if (!issue || isAnsweredApplyRecovery(issue)) return;
  const mode = headlessFlag(plain);
  const resumeCommand = formatResumeCommand(ref, issue, mode);
  const recommendedTool = recommendedSwapCandidate(issue);
  const alternatives =
    issue.switchSeat?.candidates.map((candidate) =>
      candidate === recommendedTool
        ? `Recommended tool · ${formatSwapCandidateLabel(candidate)}`
        : formatSwapCandidateLabel(candidate),
    ) ?? [];
  const toolLines = alternatives.length === 0 ? '' : `\n${alternatives.join('\n')}`;
  // A seat-down halt is self-contained for a machine consumer: the finer cause,
  // the tool's own words, the request id, the reset and the declared fallback.
  const cause = recoveryFactString(issue.facts, 'cause');
  const providerMessage = reportedProviderMessage(issue);
  const requestId = recoveryFactString(issue.facts, 'requestId');
  const fallback = recoveryFactString(issue.facts, 'fallback');
  const question = recoveryFactString(issue.facts, 'question');
  const cannot = recoveryFactString(issue.facts, 'cannot');
  const cannotBy = recoveryFactString(issue.facts, 'cannotBy');
  writeRecord(
    publicationRecord({
      type: 'recovery_required',
      sessionId,
      halt: haltOf(issue.reason),
      reason: issue.reason,
      status: issue.status,
      message: issue.message,
      taskId: issue.taskId,
      files: issue.files,
      affectedTaskIds: issue.affectedTaskIds,
      availableActions: issue.availableActions,
      recommendedAction: issue.recommendedAction,
      resumeCommand,
      ...(issue.switchSeat !== undefined && {
        switchSeat: { seat: issue.switchSeat.seat, candidates: issue.switchSeat.candidates },
      }),
      ...(recommendedTool !== undefined && {
        recommendedTool: {
          ...recommendedTool,
          readiness: recommendedTool.readiness ?? 'unchecked',
        },
      }),
      ...(cause !== undefined && { cause }),
      ...(providerMessage !== undefined && { providerMessage }),
      ...(requestId !== undefined && { requestId }),
      ...(issue.resetAt !== undefined && { resetAt: issue.resetAt }),
      ...(fallback !== undefined && { fallback }),
      ...(question !== undefined && { question }),
      ...(cannot !== undefined && { cannot }),
    }),
    process.stdout,
  );
  // The stored message names no clock; a quota halt's reset is spelled when the line is printed.
  const reset = formatResetAt(issue.resetAt);
  let diagnostic = reportedDetail(issue, process.stderr.columns || 80);
  if (issue.proposedFix !== undefined || issue.reason === 'seat-protocol-error') {
    diagnostic = issue.details.join('\n');
  } else if (issue.reason === 'review-failed' && cause === 'non-zero-exit') {
    diagnostic = issue.details[0];
  }
  let terminalChoice = '';
  if (!continuesHeadless(issue)) {
    const label = recoveryActionLabel(issue.recommendedAction, { ...issue, reviewNone });
    if (needsWriteConfirmation(issue)) {
      terminalChoice = `\nIn the terminal, choose ${label} to approve or deny the protected write, or choose ${recoveryActionLabel('end-run')}.`;
    } else if (needsReviewSeatChange(issue)) {
      terminalChoice = `\nIn the terminal, change the REVIEW tool with /crew review, then choose ${label}.`;
    } else {
      terminalChoice = `\nIn the terminal, choose ${label} in the recovery panel.`;
    }
  }
  const choices = issue.availableActions
    .filter((action) => issue.proposedFix !== undefined || action === 'accept-as-is')
    .map((action) =>
      publication(
        `\n${recoveryActionLabel(action, issue)}: `,
        continueRunCommand(ref, action, mode),
      ),
    );
  throw cliError(
    publication(
      `${recoveryHaltLabel(haltOf(issue.reason))} (${issue.reason}): ${issue.message}${reset === undefined ? '' : ` (${reset})`}${diagnostic === undefined ? '' : `\n${diagnostic}`}${question === undefined ? '' : `\nQuestion: ${question}`}${cannot === undefined || cannotBy === undefined ? '' : `\n${cannotDetail(cannotBy, cannot)}`}\nRecommended: ${issue.recommendedAction}${toolLines}\nContinue with: `,
      resumeCommand,
      terminalChoice,
      ...choices,
    ),
    1,
  );
}

/**
 * A run with a reviewed result in its workspace is ready to apply, whether the review passed or the
 * operator accepted it as is: that is a finished headless run, not a failed review.
 */
export function emitReadyToApply(
  state: WorkflowState | null,
  ref: SessionRef,
  mode: HeadlessFlag,
  writeRecord: RecordWriter,
): boolean {
  if (state === null) return false;
  const status = deriveRunStatus({ state, liveness: 'not-alive', reviewNone: false });
  if (status.kind !== 'ready-to-apply') return false;
  const { message, ...commands } = readyToApplyGuidance(ref, state, mode);
  writeRecord(
    publicationRecord({
      type: 'ready_to_apply',
      sessionId: ref.sessionId,
      override: status.override,
      ...commands,
    }),
    process.stdout,
  );
  process.stderr.write(`${message}\n`);
  return true;
}

export function failIfFinalReviewFailed(
  state: WorkflowState | null,
  projectDir: string,
  sessionId: string,
  writeRecord: RecordWriter,
): void {
  if (state === null || runReviewStatus(state) !== 'failed') return;
  const blocking = readSession({ projectDir, sessionId })?.summary?.review?.critical ?? 0;
  const accepted = state.acceptedAsIs;
  writeRecord({
    type: 'final_review_failed',
    sessionId,
    blocking,
    ...(accepted !== undefined && {
      accepted: {
        by: accepted.by ?? 'user',
        ...(accepted.note !== undefined && { note: accepted.note }),
        ...(accepted.redChecks !== undefined && { redChecks: accepted.redChecks }),
      },
    }),
  });
  throw cliError(
    withReviewFilePointer(reviewFailedCause(reviewName({ scope: 'final' }), blocking)),
    1,
  );
}

export function failIfFinalReviewIncomplete(
  state: WorkflowState | null,
  sessionId: string,
  writeRecord: RecordWriter,
): void {
  if (state?.phase !== 'final-review') return;
  writeRecord({ type: 'final_review_incomplete', sessionId });
  throw cliError('Final review did not pass — workflow is incomplete.', 1);
}

/**
 * `cause` is the last error the run published under `--plain`, where no NDJSON
 * record carries it; it is printed here, once, so the pointer below is true.
 */
export function failIfSessionFailed(
  state: WorkflowState | null,
  sessionId: string,
  writeRecord: RecordWriter,
  cause: string | undefined,
): void {
  if (state === null) return;
  const status = deriveRunStatus({ state, liveness: 'not-alive', reviewNone: false });
  if (status.kind !== 'open' || status.stop.on.kind !== 'failed') return;
  writeRecord({
    type: 'error',
    message: `Session ${sessionId} failed.`,
  });
  if (cause !== undefined) process.stderr.write(`${cause}\n`);
  throw cliError('Workflow failed — see the error output above.', 1);
}

// A run stopped short of completion — a tiered approval refused headlessly, a gate
// that ended the task loop, an operator ending the run — saves the session open or
// ended, without a pendingRecovery and without a failed stop reason, so the guards
// above miss it. A user-requested abort never reaches here: the signal check in
// runHeadless returns first, with the signal's own exit code.
export function failIfSessionInterrupted(
  projectDir: string,
  sessionId: string,
  writeRecord: RecordWriter,
): void {
  const session = readSession({ projectDir, sessionId });
  if (session === null || session.status === 'complete') return;
  writeRecord({
    type: 'error',
    message: `Session ${sessionId} did not complete (status: ${sessionStatusWord(session)}).`,
  });
  throw cliError(
    session.status === 'ended'
      ? 'Workflow was cancelled.'
      : 'Workflow did not complete — the run stopped early.',
    1,
  );
}
