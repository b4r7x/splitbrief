import { MOVED_PROJECT_ACTION } from '../../../core/sessions/moved-project.js';
import { recoveryHaltLabel, haltOf } from '../../../core/recovery/halt.js';
import { statusLeavesWordsUnread } from '../../../core/recovery/typed-words.js';
import type { ViewSeatWait } from '../../../core/run-view/reduce.js';
import type { RecoveryIssue } from '../../../core/schemas/recovery/schemas.js';
import type { StepRef } from '../../../core/schemas/run-step.js';
import { SOFT_SEP } from '../../../core/separators.js';
import type { RunOwner } from '../../../core/sessions/run/record.js';
import type { RunStatus, StopReason } from '../../../core/sessions/run/status.js';
import { seatWaitParts } from '../../../core/sessions/seat-wait-line.js';
import { stateTone } from '../../../core/theme/state-tone.js';
import type { DepartureKind } from '../../../stores/workflow/departure.js';
import { formatElapsedClock } from '../../../utils/format/time.js';
import { separatedSpans } from '../conversation-rows/row-format/text.js';
import type { ConversationRowSegment } from '../conversation-rows/types.js';
import { CONTINUE_KEY_HINT, stopPoint, stepWord } from '../display/step-words.js';
import { recoveryHeadlineParts } from '../recovery/headline.js';
import { recoveryMenuActionLabel } from '../recovery/menu-label.js';
import {
  actionByline,
  type Byline,
  type BylineSegment,
  lowercaseLead,
  statusByline,
} from './byline.js';

const HOME_AGAIN = 'Start it again from home';

/**
 * The composer placeholder, by what the run on screen will take. An open run's placeholder names
 * no ⏎ verb: what ⏎ does depends on the stop, and the byline under the composer names it.
 */
export const AT_REST_PLACEHOLDER = {
  open: 'Type a correction…',
  noWords: '/ for a command…',
  inputRequired: 'Type your answer…',
  applying: `/ for a command${SOFT_SEP}⏎ for home when Apply finishes…`,
  ready: `/ for a command${SOFT_SEP}tab for the result menu…`,
} as const;

const UNREADABLE_BYLINE: Byline = {
  reason: [{ text: 'Saved state unreadable', tone: stateTone('failed') }],
  action: HOME_AGAIN,
};

const RUNNING_BYLINE = {
  reason: 'Running in another terminal',
  tone: stateTone('running'),
  action: '',
};

/** An Apply writing the run's result to the checkout: how long it has run, and what waits for it. */
export interface ApplyByline {
  elapsedMs: number;
  cleanup?: boolean;
  queued: DepartureKind | null;
}

const QUEUED_AFTER_APPLY: Record<DepartureKind, string> = {
  home: 'Returns home when Apply finishes',
  quit: 'Quits when Apply finishes',
};

/**
 * Apply has no safe cancel, so its byline offers no key; its clock proves it is alive. A line too
 * narrow for every word keeps the clock and, once a key queued a departure, says where it goes.
 */
export function applyByline(apply: ApplyByline): BylineSegment[] {
  const reason: BylineSegment = {
    text: apply.cleanup ? 'Finishing Apply cleanup' : 'Applying to your checkout',
    short: apply.cleanup ? 'Finishing cleanup' : 'Applying',
    tone: stateTone('running'),
    dropOrder: -1,
  };
  const queued: BylineSegment | null =
    apply.queued === null
      ? null
      : {
          text: apply.cleanup
            ? apply.queued === 'quit'
              ? 'Quits after cleanup'
              : 'Returns home after cleanup'
            : QUEUED_AFTER_APPLY[apply.queued],
          short: apply.queued === 'quit' ? 'Quit queued' : 'Home after Apply',
          tone: 'textDim',
        };
  return [
    reason,
    ...(queued === null ? [] : [queued]),
    { text: formatElapsedClock(apply.elapsedMs), tone: 'textDim', dropOrder: 2 },
  ];
}

/**
 * The row under the composer of a run at rest: where it stopped, then the one key that moves it.
 * A run nothing can pick up says why before it says where to go.
 */
export function openRunByline(
  input: Readonly<{
    status: RunStatus;
    owner?: RunOwner | undefined;
    waitingForAnswer?: boolean;
    observing?: boolean;
    /** The seat wait the run's log states, already dropped for an open run whose seat moved. */
    wait: ViewSeatWait | null;
    /** The run view's `planCard`: a gate stop on a typed plan's card reopens it. */
    planCard: boolean;
    /** The run view's `failure`: the message of the error the run stopped on. */
    failure: string | null;
    continuable: boolean;
    /** Whether the run's recorded project folder differs from the folder currently open. */
    projectMoved?: boolean | undefined;
    now: number;
    apply?: ApplyByline | undefined;
    /** The Apply as is confirmation is open, so its two rows are the only ones on the screen. */
    confirming?: boolean | undefined;
    emptyResult?: boolean;
  }>,
): BylineSegment[] {
  const { status, now } = input;
  if (input.owner?.kind === 'stale') {
    return statusByline(
      'Viewing last saved activity',
      'Run is unresponsive',
      stateTone('attention'),
    );
  }
  // A wait whose reset has passed reads as the stop it now is.
  const wait =
    input.wait === null ? null : seatWaitParts(input.wait.tool, input.wait.wait.resetAt, now);
  if (status.kind === 'running' && input.apply !== undefined) return applyByline(input.apply);
  if (status.kind === 'running') {
    if (input.waitingForAnswer === true) {
      return statusByline(
        'Waiting for an answer in another terminal',
        'View only',
        stateTone('attention'),
      );
    }
    // Another process waits on it now; a wait a steer cut there shows the running line.
    if (input.wait?.live === true && wait !== null) return actionByline(waitByline(wait));
    if (input.owner?.kind === 'live') {
      return statusByline('Viewing live', RUNNING_BYLINE.reason, stateTone('running'));
    }
    return statusByline(RUNNING_BYLINE.reason, RUNNING_BYLINE.action, RUNNING_BYLINE.tone);
  }
  if (status.kind === 'ready-to-apply') {
    return actionByline({
      reason: [
        {
          text:
            status.acceptedBy === 'user'
              ? 'Accepted by you'
              : status.override
                ? 'Ready to apply as is'
                : 'Ready to apply',
          tone: stateTone(status.override ? 'attention' : 'running'),
        },
      ],
      action:
        input.confirming === true
          ? 'Pick Apply as is or Back'
          : input.emptyResult
            ? 'Pick Close run'
            : `Pick ${status.override ? 'Apply as is' : 'Apply'}, Show diff or Discard`,
    });
  }
  if (status.kind === 'closed') {
    return actionByline({ reason: null, action: HOME_AGAIN });
  }
  if (!input.continuable) {
    if (input.projectMoved === true)
      return actionByline({ reason: null, action: MOVED_PROJECT_ACTION });
    return actionByline(UNREADABLE_BYLINE);
  }
  // A halt, a question and a gate wait for you and keep their own line.
  if (status.stop.kind === 'stopped' && wait !== null) return actionByline(waitByline(wait));
  return actionByline(
    openByline(status.stop, status.resumeAt, {
      reviewNone: status.reviewNone === true,
      ...input,
      wordsUnread: input.observing === true || statusLeavesWordsUnread(status),
    }),
  );
}

function openByline(
  stop: StopReason,
  resumeAt: StepRef,
  {
    planCard,
    failure,
    wordsUnread,
    reviewNone,
  }: Readonly<{
    planCard: boolean;
    failure: string | null;
    wordsUnread: boolean;
    reviewNone: boolean;
  }>,
): Byline {
  switch (stop.on.kind) {
    case 'paused':
      return {
        reason: [
          { text: `Stopped ${stopPoint(resumeAt, stop.on.at)}`, tone: stateTone('attention') },
        ],
        action: wordsUnread ? CONTINUE_KEY_HINT : `Type a correction or ${CONTINUE_KEY_HINT}`,
        shortAction: CONTINUE_KEY_HINT,
      };
    // Only a typed plan's card reopens. An old run parked at a gate of the old chain continues as one
    // planning session, which takes a typed correction as its lead.
    case 'gate':
      return {
        reason: [{ text: `Waiting at ${stepWord(resumeAt)}`, tone: stateTone('attention') }],
        action: planCard ? '⏎ to reopen it' : CONTINUE_KEY_HINT,
      };
    case 'question':
      return {
        reason: [{ text: 'Waiting for your answer', tone: stateTone('attention') }],
        action: wordsUnread ? CONTINUE_KEY_HINT : `Type a reply or ${CONTINUE_KEY_HINT}`,
        shortAction: CONTINUE_KEY_HINT,
      };
    case 'halt':
      return {
        reason: [
          { text: recoveryHaltLabel(haltOf(stop.on.issue.reason)), tone: stateTone('attention') },
          { text: SOFT_SEP, tone: 'textDim' },
          ...recoveryHeadlineParts(stop.on.issue),
        ],
        action: haltAction(stop.on.issue, reviewNone),
      };
    case 'failed':
      return {
        reason: [
          { text: 'Stopped by an error', tone: stateTone('failed') },
          ...(failure === null
            ? []
            : [
                { text: SOFT_SEP, tone: 'textDim' } satisfies ConversationRowSegment,
                ...separatedSpans(failure, 'text'),
              ]),
        ],
        action: '⏎ to retry the step',
      };
    default:
      return {
        reason: [
          { text: `Stopped ${stopPoint(resumeAt, undefined)}`, tone: stateTone('attention') },
        ],
        action: CONTINUE_KEY_HINT,
      };
  }
}

function waitByline([waiting, resets]: readonly [string, string]): Byline {
  return { reason: [{ text: waiting, tone: stateTone('attention') }], action: resets };
}

/**
 * A halt whose action was chosen and saved before the process died replays that action on ⏎
 * (`createRecoveryDriver`), so the byline names it instead of offering a choice.
 */
function haltAction(issue: RecoveryIssue, reviewNone: boolean): string {
  if (issue.status !== 'applying' || issue.selectedAction === undefined) return '⏎ to decide';
  return `⏎ to ${lowercaseLead(recoveryMenuActionLabel(issue.selectedAction, issue, reviewNone))}`;
}
