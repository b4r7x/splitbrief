import type { RecoveryAction, RecoveryReason } from '../schemas/enums.js';
import type { SeatSwapCandidate, SwitchSeatOffer } from '../schemas/recovery/schemas.js';
import {
  CREW_SEAT_LABELS,
  formatSeatCandidateIdentity,
  type CrewSeatId,
} from '../crew/identity.js';
import type { SeatLineSpan } from '../crew/seat-line/collapse.js';
import { formatResetAt } from './reset-clock.js';

const RESET_PREFIX = 'resets ';

export interface RecoveryActionChoiceContext {
  reason?: RecoveryReason | undefined;
  switchSeat?: SwitchSeatOffer | undefined;
  /** The tool the halt stopped, as the issue's `tool` fact names it. */
  haltedTool?: string | undefined;
  /** The seat the halt stopped, where no offer names it — a recovery event carries only this. */
  seat?: CrewSeatId | undefined;
  resetAt?: string | undefined;
  /** REVIEW None is on, so no seat reviews the run again. */
  reviewNone?: boolean | undefined;
}

/**
 * A candidate with no model on the halted tool keeps the tool: taking it
 * opens that tool's picker to choose another model.
 */
function keepsHaltedTool(candidate: SeatSwapCandidate, haltedTool: string | undefined): boolean {
  return candidate.model === undefined && formatSeatCandidateIdentity(candidate) === haltedTool;
}

/**
 * The words a person reads for an action: the recovery menu, the transcript and the resume
 * line. Machine action names stay in the action channel.
 */
export function recoveryActionParts(
  action: RecoveryAction,
  context: RecoveryActionChoiceContext = {},
): readonly SeatLineSpan[] {
  switch (action) {
    case 'retry-same-worker':
      if (context.reason === 'required-checks-unrunnable')
        return [{ text: 'Run the checks again' }];
      if (context.reason === 'apply-partial' || context.reason === 'apply-conflict')
        return [{ text: 'Re-run Apply' }];
      return [{ text: 'Try again' }];
    case 'restore-backup':
      return [{ text: 'Restore backup' }];
    case 'retry-later': {
      const reset = formatResetAt(context.resetAt);
      return [
        {
          text:
            reset === undefined ? 'Retry later' : `Retry at ${reset.slice(RESET_PREFIX.length)}`,
        },
      ];
    }
    case 'switch-seat': {
      // The seat is the one that halted; a label that cannot name it names no seat at all.
      const seat = context.switchSeat?.seat ?? context.seat;
      if (seat === undefined) return [{ text: 'Change tool' }];
      const first = context.switchSeat?.candidates[0];
      return first !== undefined && keepsHaltedTool(first, context.haltedTool)
        ? [{ text: 'Pick another ' }, { text: CREW_SEAT_LABELS[seat], seat }, { text: ' model' }]
        : [{ text: 'Change ' }, { text: CREW_SEAT_LABELS[seat], seat }, { text: ' tool' }];
    }
    case 'revise':
      if (context.reason !== 'review-failed') return [{ text: 'Send a correction' }];
      return [{ text: context.reviewNone === true ? 'Continue' : 'Review again' }];
    case 'fix-once':
      return [{ text: 'One more fix round' }];
    case 'keep-fixing':
      return [{ text: 'Keep fixing until review passes' }];
    case 'accept-as-is':
      return [
        {
          text:
            context.reason === 'review-input-too-large'
              ? 'Skip review with a note'
              : 'Accept as is',
        },
      ];
    case 'continue':
      return [{ text: 'Continue' }];
    case 'decide-for-me':
      return [{ text: 'Decide for me' }];
    case 'skip-current-task':
      return [{ text: 'Skip brief' }];
    case 'end-run':
      return [{ text: 'End run' }];
  }
}

export function recoveryActionLabel(
  action: RecoveryAction,
  context: RecoveryActionChoiceContext = {},
): string {
  return recoveryActionParts(action, context)
    .map((span) => span.text)
    .join('');
}
