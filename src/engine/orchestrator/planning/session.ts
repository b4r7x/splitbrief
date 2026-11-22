import { resolveReviewCadence } from '../../../core/config/runtime/resolve.js';
import { PLAN_JSON_FILE } from '../../../core/paths.js';
import { resumeStep } from '../../../core/sessions/run/status.js';
import { readSpecFileOrEmpty } from '../../../core/sessions/spec-files.js';
import { sessionConversation } from '../../../core/state/planning-conversation.js';
import { planRevisedTurn } from '../../spec/prompts/plan-session.js';
import { publishInfo } from '../publish/notice.js';
import { publishPlannerStatus } from '../publish/runner.js';
import { findDrainedMessages } from '../queue/prompt.js';
import { recordSteer } from '../continuation/loop.js';
import { OPENING_REQUEST_ID } from '../transcript/user-message.js';
import { transitionAndSave } from '../state-ops/transition.js';
import { settle } from './answers.js';
import { checkFullPlan } from './compile.js';
import { handlePlanningFailure } from './failure.js';
import { standingPlanCorrection } from './halt.js';
import { runPlanSession } from './plan-session.js';
import {
  formatPlanMessages,
  queueIdsBeforeLastPlan,
  settlePlanningDeliveries,
} from './queue-drain.js';
import { answerRound, askTurn } from './turn-state.js';
import { earlierPlanning, planTurnText } from './turn-text.js';
import type { PlanningPhaseOptions, PlanningProducerResult, PlanningTurnState } from './types.js';

/**
 * One planning session on the run: the planner answers in typed JSON, questions wait in the
 * composer, and a plan that passes its checks lands as `plan.json` with `plan.md` and `tasks.md`
 * rendered from it. A planner on its own session hears the standing correction once, and every
 * full turn of any other planner carries it again.
 */
export async function runPlanningSession(
  opts: PlanningPhaseOptions,
  reviewedPlan?: string | undefined,
): Promise<PlanningProducerResult> {
  const { wctx, planner } = opts;
  const { projectDir, sessionId, bus } = wctx;
  const ref = { projectDir, sessionId };
  const rewind = opts.state.rewindPending;
  const comment = standingPlanCorrection(rewind);
  const queued =
    comment === undefined || rewind?.attachments !== undefined || rewind?.messageIds !== undefined
      ? undefined
      : findDrainedMessages(comment, opts.state.messageQueue);
  const correction = queued === undefined ? comment : formatPlanMessages(queued).trim();
  const lead =
    correction === undefined
      ? undefined
      : planRevisedTurn(reviewedPlan ?? readSpecFileOrEmpty(ref, PLAN_JSON_FILE), correction);

  const seed = wctx.continuation?.take(
    resumeStep(opts.state, resolveReviewCadence(wctx.config) === 'none'),
  );
  const steer = seed?.steer;
  // A run continued with a steer while its planner question waited: the steer is the answer.
  const conversation = opts.state.pendingPlannerConversation;
  const steerAnswer =
    conversation !== undefined && !conversation.answered && steer?.text.trim() ? steer : undefined;
  const pending = sessionConversation(opts.state);
  const earlier = earlierPlanning(
    ref,
    opts.state,
    pending === undefined ? steerAnswer?.text : undefined,
  );
  const standingSteer = steerAnswer === undefined ? steer : undefined;
  const standingText = (correction: string | undefined) =>
    [correction, standingSteer?.text].filter(Boolean).join('\n\n');
  const standing = standingText(lead);
  // The saved lead includes the steer from the call that opened the question.
  const fullStanding = standingText(pending?.lead ?? lead);
  const startupSteerId =
    standingSteer === undefined
      ? undefined
      : (seed?.steerId ?? recordSteer({ ...ref, bus }, opts.state.phase, standingSteer));
  const correctionRecords =
    rewind?.messageIds ??
    queued ??
    (rewind?.attachments === undefined ? [] : [{ images: rewind.attachments }]);
  const leadRecords = pending?.leadMessageIds?.length
    ? [
        ...(rewind?.attachments === undefined ? [] : [{ images: rewind.attachments }]),
        ...pending.leadMessageIds,
      ]
    : correctionRecords;
  const startup = startupSteerId === undefined ? [] : [startupSteerId];
  const shared: PlanningTurnState = {
    state: opts.state,
    resumedAnswer: pending === undefined ? undefined : steerAnswer,
    standingHeard: false,
    priorQueueIds: new Set(),
    steerIds: [],
    priorMessages: wctx.resumeHolder?.messages,
    reportedDroppedImages: new Set(),
    reportedMissingImages: new Set(),
  };

  if (shared.state.pendingPlannerConversation !== undefined && pending === undefined) {
    shared.state = transitionAndSave(ref, shared.state, { type: 'CLEAR_PLANNER_CONVERSATION' });
  }

  try {
    if (opts.beforeFirstCall && !(await opts.beforeFirstCall())) {
      return { disposition: 'terminal', state: shared.state, outcome: 'cancelled' };
    }
    if (shared.state.phase !== 'planning') {
      shared.state = transitionAndSave(
        ref,
        shared.state,
        shared.state.phase === 'idle' ? { type: 'START' } : { type: 'BEGIN_PLANNING' },
      );
    }
    const turnText = await planTurnText({
      wctx,
      planner,
      feature: opts.feature,
      language: shared.state.discoveredValidation?.language,
      earlierPlanning: earlier,
      steer: standing,
      onWarn: (message) =>
        bus.publish({
          type: 'warning',
          ts: Date.now(),
          phase: shared.state.phase,
          message,
        }),
    });
    const input = {
      wctx,
      planner,
      lead,
      turnText,
      earlierQueueIds:
        shared.state.plan === undefined
          ? new Set<string>()
          : await queueIdsBeforeLastPlan(ref, shared.state.messageQueue),
      requestIds: [
        OPENING_REQUEST_ID,
        ...(pending === undefined &&
        earlier !== undefined &&
        steerAnswer !== undefined &&
        seed?.steerId !== undefined
          ? [seed.steerId]
          : []),
      ],
      continuedLead: {
        text: pending === undefined ? standing : (standingSteer?.text ?? ''),
        records: [...(pending === undefined ? correctionRecords : []), ...startup],
      },
      fullLead: {
        text: fullStanding,
        records: [...leadRecords, ...startup],
      },
    };

    let firstCallSteer =
      standingSteer === undefined ? undefined : { steer: standingSteer, steerId: startupSteerId };
    const outcome = await runPlanSession({
      rounds: sessionConversation(shared.state)?.answers.length ?? 0,
      ...(pending !== undefined && !pending.answered && { pending: pending.questions }),
      ask: (turn) => {
        const steer = firstCallSteer;
        firstCallSteer = undefined;
        return askTurn(input, shared, turn, steer);
      },
      answer: (questions, round) => answerRound(input, shared, questions, round),
      check: (plan) => checkFullPlan(wctx, plan),
    }).finally(() => {
      publishPlannerStatus(bus, shared.state, 'done', { call: 'plan' });
    });
    shared.state = await settlePlanningDeliveries(ref, shared.state, wctx.signal);
    if (outcome.kind === 'plan' && outcome.checksRepaired) {
      publishInfo({
        bus,
        phase: shared.state.phase,
        message: 'The revised plan passes its checks.',
      });
    }
    return await settle(opts, shared.state, outcome);
  } catch (err) {
    return handlePlanningFailure({ err, projectDir, sessionId, state: shared.state, wctx });
  }
}
