import { sep } from 'node:path';
import type {
  RecoveryIssue,
  SeatSwapCandidate,
  SeatSwapOfferCandidate,
  UnconfirmedWorkspaceWritesGate,
} from '../schemas/recovery/schemas.js';
import { recoveryFactString } from '../schemas/recovery/facts.js';
import {
  publication,
  publishedCommand,
  publishedPath,
  type Publication,
} from '../../utils/display-text/publication.js';
import { redactSecrets } from '../../utils/redact/secrets.js';
import { shellQuoteArg } from '../../utils/shell-quote.js';
import { publicSessionReference } from '../sessions/public-reference.js';
import type { WorkflowState } from '../schemas/workflow/state.js';
import type { SessionRef } from '../types/session-ref.js';

export type HeadlessFlag = '--plain' | '--json';

export type RunCommandRef = SessionRef & { continueMode?: HeadlessFlag | undefined };

export function invocationFlag(opts: {
  json?: boolean | undefined;
  plain?: boolean | undefined;
}): HeadlessFlag | undefined {
  return opts.json ? '--json' : opts.plain ? '--plain' : undefined;
}

export function headlessFlag(plain: boolean | undefined): HeadlessFlag {
  return plain ? '--plain' : '--json';
}

export function continueRunCommand(
  ref: SessionRef,
  action?: string,
  mode?: HeadlessFlag,
): Publication {
  const prefix = `splitbrief continue ${shellQuoteArg(publicSessionReference(ref.sessionId))} --project `;
  const choice = action === undefined ? '' : ` --action ${shellQuoteArg(action)}`;
  const options = choice + (mode === undefined ? '' : ' ' + mode);
  return publishedCommand(prefix + shellQuoteArg(ref.projectDir) + redactSecrets(options));
}

export function unconfirmedWorkspaceWritesMessage(
  ref: SessionRef,
  gate: UnconfirmedWorkspaceWritesGate,
): Publication {
  // A wrap keeps the project folder whole. The journal stores `gate.dir` masked, so the folder
  // is a path only when masking keeps it, and the text reads the same live and reopened.
  const stored = redactSecrets(gate.dir);
  const dir =
    stored === ref.projectDir || stored.startsWith(ref.projectDir + sep)
      ? publication(publishedPath(ref.projectDir), gate.dir.slice(ref.projectDir.length))
      : gate.dir;
  return publication(
    'SPLITBRIEF could not tell who wrote these protected files in ',
    dir,
    `: ${gate.files.join(', ')}. Open `,
    continueRunCommand(ref),
    ` in a terminal to decide. End run keeps their contents and leaves them out of run.patch.`,
  );
}

/** The command that applies a ready run: a run that was accepted as is takes `apply-as-is`. */
export function applyCommand(
  ref: SessionRef,
  state: WorkflowState,
  mode: HeadlessFlag,
): Publication {
  return continueRunCommand(ref, state.acceptedAsIs === undefined ? 'apply' : 'apply-as-is', mode);
}

export function formatResumeCommand(
  ref: SessionRef,
  issue: RecoveryIssue,
  mode?: HeadlessFlag,
): Publication {
  const action = continueAction(issue);
  return continueRunCommand(ref, action, action === undefined ? undefined : (mode ?? '--json'));
}

export function needsReviewSeatChange(issue: RecoveryIssue): boolean {
  return (
    issue.recommendedAction === 'retry-same-worker' &&
    (issue.facts?.reviewSeatNoImages === true ||
      recoveryFactString(issue.facts, 'reviewFailureKind') === 'insufficient-context')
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
  if (
    needsWriteConfirmation(issue) ||
    needsReviewSeatChange(issue) ||
    recoveryFactString(issue.facts, 'question') !== undefined
  )
    return undefined;
  switch (issue.recommendedAction) {
    case 'skip-current-task':
      return 'skip';
    case 'retry-same-worker':
      return 'retry';
    case 'fix-once':
    case 'keep-fixing':
    case 'end-run':
      return issue.recommendedAction;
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
