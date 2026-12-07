import type {
  RecoveryIssue,
  SeatSwapCandidate,
  SeatSwapOfferCandidate,
} from '../schemas/recovery/schemas.js';
import { recoveryFactString } from '../schemas/recovery/facts.js';
import { recoveryActionLabel } from './action-label.js';

/** The command that carries a stopped run on. */
export function continueRunCommand(sessionId: string): string {
  return `splitbrief continue ${sessionId}`;
}

/**
 * The one line an operator can paste to carry on from a halt. Only the actions
 * `splitbrief continue` can take name themselves; every other recommendation is
 * a row of the recovery panel, which the same command opens, so the line names
 * that row: the row it shows under `reviewNone`, REVIEW None in the config the
 * next pass runs on.
 */
export function formatResumeCommand(
  sessionId: string,
  issue: RecoveryIssue,
  reviewNone: boolean,
): string {
  const flag = continueAction(issue);
  if (flag === undefined) {
    if (needsWriteConfirmation(issue)) return continueRunCommand(sessionId);
    const label = recoveryActionLabel(issue.recommendedAction, { ...issue, reviewNone });
    return `${continueRunCommand(sessionId)}, then choose ${label} in the recovery panel`;
  }
  const seat = flag === 'retry' && needsReviewSeatChange(issue) ? ' --reviewer <tool>' : '';
  return `${continueRunCommand(sessionId)}${seat} --action ${flag}`;
}

/**
 * A review that failed on what its seat lacks, images for the renders or a large enough
 * context, fails the same way on a bare retry; the line names the flag that changes that seat.
 */
function needsReviewSeatChange(issue: RecoveryIssue): boolean {
  return (
    issue.facts?.reviewSeatNoImages === true ||
    recoveryFactString(issue.facts, 'reviewFailureKind') === 'insufficient-context'
  );
}

/** A line that names its action runs headless too; the recovery panel needs the TUI. */
export function continuesHeadless(issue: RecoveryIssue): boolean {
  return continueAction(issue) !== undefined;
}

export function recommendedSwapCandidate(issue: RecoveryIssue): SeatSwapOfferCandidate | undefined {
  return issue.recommendedAction === 'switch-seat' &&
    recoveryFactString(issue.facts, 'question') === undefined
    ? issue.switchSeat?.candidates.find((candidate) => candidate.readiness !== 'not-ready')
    : undefined;
}

export function needsWriteConfirmation(issue: RecoveryIssue): boolean {
  return (
    issue.reason === 'approval-denied' &&
    issue.recommendedAction === 'retry-same-worker' &&
    issue.facts?.denialReason === 'APPROVAL_REQUIRED'
  );
}

function continueAction(issue: RecoveryIssue): string | undefined {
  // Only the recovery panel takes the answer to a seat's question; a bare retry asks it again.
  if (needsWriteConfirmation(issue) || recoveryFactString(issue.facts, 'question') !== undefined)
    return undefined;
  switch (issue.recommendedAction) {
    case 'skip-current-task':
      return 'skip';
    case 'retry-same-worker':
      return 'retry';
    case 'end-run':
      return 'end-run';
    case 'switch-seat': {
      const candidate = recommendedSwapCandidate(issue);
      return candidate === undefined ? undefined : switchSeatAction(candidate);
    }
    default:
      return undefined;
  }
}

/**
 * The seat grammar `switch-seat:<tool>[:<model>][@<effort>]` the `--action` parser
 * reads back into the same candidate: the model is spelled only when the offer
 * names it, and the `@` word is the variant on a variant-channel tool, else the effort.
 */
function switchSeatAction(candidate: SeatSwapCandidate): string {
  const model = candidate.model === undefined ? '' : `:${candidate.model}`;
  const axis = candidate.variant ?? candidate.effort;
  const effort = axis === undefined ? '' : `@${axis}`;
  return `switch-seat:${candidate.tool}${model}${effort}`;
}
