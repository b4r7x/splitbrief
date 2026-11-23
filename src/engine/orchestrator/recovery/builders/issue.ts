import type { Phase, RecoveryAction, RecoveryReason } from '../../../../core/schemas/enums.js';
import type { CrewSeatId } from '../../../../core/crew/identity.js';
import type {
  RecoveryFact,
  RecoveryIssue,
  SwitchSeatOffer,
} from '../../../../core/schemas/recovery/schemas.js';
import type { Task, TaskId } from '../../../../core/schemas/task.js';
import { uniqueSortedIds, uniqueSorted } from '../../../../utils/collections.js';
import {
  oneLineDisplayText,
  sanitizeTerminalDisplayText,
} from '../../../../utils/display-text/sanitize.js';
import { truncateByChars } from '../../../../utils/display-text/truncate.js';
import { isAskedDetail } from '../../../../core/recovery/causes.js';
import { eligibleRecoveryRecommendation } from '../../../../core/recovery/halt.js';

export const MAX_SUMMARY_LENGTH = 320;

export interface RecoveryBuilderBase {
  createdAt: string;
  id?: string | undefined;
}

export interface TaskRecoveryContext {
  task: Task;
  phase?: Phase | undefined;
  attempts?: number | undefined;
  selectedImplementerProfile?: string | undefined;
}

/** The mask runs first: a cut can drop the closing quote or the key shape the mask reads. */
export function summarizeText(input: string): string {
  const masked = sanitizeTerminalDisplayText(input, { preserveLineBreaks: true });
  return truncateByChars(masked.trim().replace(/\s+/g, ' '), MAX_SUMMARY_LENGTH);
}

export function buildRecoveryIssueId(opts: {
  reason: RecoveryReason;
  phase: Phase;
  taskId?: TaskId | undefined;
  createdAt: string;
}): string {
  const stamp = opts.createdAt.replace(/\D/g, '').slice(0, 14) || 'unknown';
  const reason = opts.reason.replaceAll('-', '_');
  const phase = opts.phase.replaceAll('-', '_');
  const task = opts.taskId ? `_${opts.taskId}` : '';
  return `rec_${stamp}_${reason}_${phase}${task}`;
}

export function createRecoveryIssue(opts: {
  id?: string | undefined;
  reason: RecoveryReason;
  phase: Phase;
  seat?: CrewSeatId | undefined;
  task?: Task | undefined;
  files: string[];
  affectedTaskIds: TaskId[];
  message: string;
  details: string[];
  selectedImplementerProfile?: string | undefined;
  resetAt?: string | undefined;
  switchSeat?: SwitchSeatOffer | undefined;
  facts?: Record<string, RecoveryFact> | undefined;
  availableActions: RecoveryAction[];
  recommendedAction: RecoveryAction;
  createdAt: string;
}): RecoveryIssue {
  return {
    id:
      opts.id ??
      buildRecoveryIssueId({
        reason: opts.reason,
        phase: opts.phase,
        taskId: opts.task?.id,
        createdAt: opts.createdAt,
      }),
    reason: opts.reason,
    phase: opts.phase,
    status: 'awaiting-user',
    ...(opts.seat !== undefined ? { seat: opts.seat } : {}),
    ...(opts.task ? { taskId: opts.task.id, taskTitle: opts.task.title } : {}),
    files: uniqueSorted(opts.files, { trim: true, nonEmpty: true }),
    affectedTaskIds: uniqueSortedIds(opts.affectedTaskIds),
    message: opts.message,
    details: opts.details
      .map((detail) => (isAskedDetail(detail) ? oneLineDisplayText(detail) : summarizeText(detail)))
      .filter((detail) => detail.length > 0),
    ...(opts.selectedImplementerProfile !== undefined
      ? { selectedImplementerProfile: opts.selectedImplementerProfile }
      : {}),
    ...(opts.resetAt !== undefined ? { resetAt: opts.resetAt } : {}),
    ...(opts.switchSeat !== undefined ? { switchSeat: opts.switchSeat } : {}),
    ...(opts.facts !== undefined && Object.keys(opts.facts).length > 0
      ? { facts: opts.facts }
      : {}),
    availableActions: opts.availableActions,
    recommendedAction: eligibleRecoveryRecommendation(opts),
    createdAt: opts.createdAt,
  };
}

export function compactFacts(
  values: Record<string, RecoveryFact | undefined>,
): Record<string, RecoveryFact> {
  return Object.fromEntries(
    Object.entries(values).filter(
      (entry): entry is [string, RecoveryFact] => entry[1] !== undefined,
    ),
  );
}
