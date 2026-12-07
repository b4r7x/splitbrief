import type { Phase } from '../../../core/schemas/enums.js';
import type { PlannerCall } from '../../../core/schemas/run-step.js';
import type { RunView } from '../../../core/run-view/reduce.js';
import { SOFT_SEP } from '../../../core/separators.js';
import type { LifecycleState } from '../../../stores/workflow/lifecycle/types.js';
import type {
  ActiveOperation,
  RunningSuiteStage,
} from '../../../stores/workflow/operations/state.js';
import { phaseStage } from '../../../core/phases/rail.js';
import { assertNever } from '../../../utils/type-guards.js';
import { capitalize } from '../../../utils/capitalize.js';
import { planCheckName } from '../../../core/validation/plan-check-name.js';
import { runnerActivityRoleLabel } from './runner-activity/role.js';
import { CREW_SEAT_ROLES } from '../../../core/crew/seats.js';
import type { ConversationRowSegment } from '../conversation-rows/types.js';

export const BETWEEN_CALLS = 'Between calls';

/**
 * The idle label shared by the BUILD progress block and the live footer when no seat call runs:
 * `Waiting for the consult answer` while the brief waits on PLAN, `Between calls` in the gaps of
 * an escalating or cut-and-resumed brief, and `null` when a call runs or the phase keeps its own verb.
 */
export function betweenCallsLabel(
  view: Pick<RunView, 'phase' | 'briefCut' | 'awaitsConsult'>,
  operation: ActiveOperation | null | undefined,
): string | null {
  if (operation?.status === 'running') return null;
  if (view.awaitsConsult) return 'Waiting for the consult answer';
  if (view.phase === 'escalating' || (phaseStage(view.phase) === 'build' && view.briefCut)) {
    return BETWEEN_CALLS;
  }
  return null;
}

const REVIEW_PREFIX_PARTS: readonly ConversationRowSegment[] = [
  { text: 'Review', tone: CREW_SEAT_ROLES.review },
  { text: SOFT_SEP, tone: 'textDim' },
];
interface ReviewActivityParts {
  prefix: readonly ConversationRowSegment[];
  identity: ConversationRowSegment | null;
  suffix: readonly ConversationRowSegment[];
}

const REVIEW_WAITING_ACTIVITY: ReviewActivityParts = {
  prefix: REVIEW_PREFIX_PARTS,
  identity: null,
  suffix: [{ text: 'reviewing changes', tone: 'textDim' }],
};

// With REVIEW None the final-review phase only rechecks the merged result Apply sent back.
const NONE_RECHECK_ACTIVITY: ReviewActivityParts = {
  prefix: [],
  identity: null,
  suffix: [{ text: 'Checking the merged result', tone: 'textDim' }],
};

// A gate that rewrites its document after a change request uses that call's verb outside the gate.
export function activeVerb(
  phase: Phase,
  reviewerLabel: string | null,
  plannerCall: PlannerCall | null,
  plannerTurn?: LifecycleState['plannerTurn'],
): string {
  switch (phase) {
    case 'researching':
      return 'Researching…';
    case 'specifying':
      return 'Specifying…';
    case 'reviewing-spec':
      if (plannerCall !== null) return activeVerb('specifying', reviewerLabel, plannerCall);
      return 'Reviewing spec…';
    case 'planning':
      if (plannerCall === 'tasks') return 'Compiling briefs…';
      if (plannerCall === 'plan' && plannerTurn === 'repair') return 'Repairing the plan…';
      return 'Planning…';
    case 'reviewing-plan':
      if (plannerCall !== null)
        return activeVerb('planning', reviewerLabel, plannerCall, plannerTurn);
      return 'Reviewing plan…';
    case 'reviewing-briefs':
      if (plannerCall !== null)
        return activeVerb('planning', reviewerLabel, plannerCall, plannerTurn);
      return 'Reviewing briefs…';
    case 'implementing':
      return 'Implementing…';
    case 'validating-task':
      return 'Validating…';
    case 'escalating':
      return 'Answering the consult…';
    case 'final-review':
      return reviewActivitySpans(
        reviewerLabel === null
          ? REVIEW_WAITING_ACTIVITY
          : {
              prefix: REVIEW_PREFIX_PARTS,
              identity: { text: reviewerLabel, tone: CREW_SEAT_ROLES.review },
              suffix: [{ text: SOFT_SEP, tone: 'textDim' }, ...REVIEW_WAITING_ACTIVITY.suffix],
            },
      )
        .map((part) => part.text)
        .join('');
    case 'idle':
    case 'complete':
      return '';
    default:
      return assertNever(phase);
  }
}

export function reviewActivityParts(
  operation: ActiveOperation | null | undefined,
  reviewerLabel: string | null,
  reviewNone: boolean,
): ReviewActivityParts {
  if (reviewNone) return NONE_RECHECK_ACTIVITY;
  if (operation?.status !== 'running') return REVIEW_WAITING_ACTIVITY;
  switch (operation.role) {
    case 'review': {
      const step = operation.answeringAgain === true ? 'answering again' : 'reviewing changes';
      const identity =
        reviewerLabel === null ? null : { text: reviewerLabel, tone: CREW_SEAT_ROLES.review };
      return {
        prefix: REVIEW_PREFIX_PARTS,
        identity,
        suffix: [
          ...(identity === null ? [] : [{ text: SOFT_SEP, tone: 'textDim' as const }]),
          { text: step, tone: 'textDim' },
        ],
      };
    }
    case 'summary':
    case 'compaction':
    case 'escalation':
      return {
        prefix: REVIEW_PREFIX_PARTS,
        identity: null,
        suffix: [{ text: runnerActivityRoleLabel(operation.role), tone: 'textDim' }],
      };
    // A planner operation during final review is the stage's planner_status marker.
    case 'planner':
    case 'implementer':
      return REVIEW_WAITING_ACTIVITY;
    default:
      return assertNever(operation.role);
  }
}

export function reviewActivitySpans(parts: ReviewActivityParts): ConversationRowSegment[] {
  return [...parts.prefix, ...(parts.identity === null ? [] : [parts.identity]), ...parts.suffix];
}

export function suiteStatusParts(
  phase: Phase,
  suite: Pick<RunningSuiteStage, 'id' | 'taskId' | 'moment' | 'command' | 'scenario'>,
  operation: ActiveOperation | null = null,
): ConversationRowSegment[] {
  const reviewing =
    phaseStage(phase) === 'review' ||
    (operation?.status === 'running' && operation.role === 'review');
  return [...(reviewing ? REVIEW_PREFIX_PARTS : []), ...suiteStageParts(suite, 'live')];
}

export function suiteStageParts(
  suite: Pick<RunningSuiteStage, 'id' | 'taskId' | 'moment' | 'command' | 'scenario'>,
  context: 'live' | 'transcript',
): ConversationRowSegment[] {
  const leadTone = context === 'live' ? 'text' : 'textDim';
  if (suite.scenario !== undefined) return [{ text: `Render ${suite.scenario}`, tone: leadTone }];
  // A check that did not run has no command to name.
  if (suite.command === '') return suiteMomentParts(suite, leadTone);
  return [
    ...suiteMomentParts(suite, leadTone),
    { text: SOFT_SEP, tone: 'textDim' },
    { text: suite.command, tone: 'textDim' },
  ];
}

function suiteMomentParts(
  suite: Pick<RunningSuiteStage, 'id' | 'taskId' | 'moment'>,
  leadTone: ConversationRowSegment['tone'],
): ConversationRowSegment[] {
  const id = suite.id === undefined ? '' : ` ${suite.id}`;
  switch (suite.moment) {
    case 'plan':
      return [{ text: capitalize(planCheckName(suite)), tone: leadTone }];
    case 'base':
      return [{ text: `Base re-run${id}`, tone: leadTone }];
    case 'brief':
      return [{ text: `Fix check${id}`, tone: leadTone }];
    case 'verify':
      return [{ text: `Verify${id}`, tone: leadTone }];
    case 'pre-review':
      return suite.id === undefined
        ? [{ text: 'Pre-review suite', tone: 'textDim' }]
        : [
            { text: 'Reviewer', tone: CREW_SEAT_ROLES.review },
            { text: ` check${id}`, tone: 'textDim' },
          ];
    default:
      return assertNever(suite.moment);
  }
}
