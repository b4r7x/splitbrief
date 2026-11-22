import {
  PLAN_ANSWER_JSON_SCHEMA,
  PlanAnswerSchema,
  type PlanAnswer,
} from '../../../core/schemas/plan.js';
import { attachmentFailureText } from '../../../core/attachments/failure.js';
import { attachmentShortName, resolveAttachment } from '../../../core/attachments/resolve.js';
import type { Attachment } from '../../../core/schemas/attachment.js';
import type { ClarificationQuestion, PlannerReplyAnswer } from '../../../core/schemas/question.js';
import type { UserMessageInput } from '../../../core/types/user-input.js';
import { questionsText, sessionConversation } from '../../../core/state/planning-conversation.js';
import { appendMessage } from '../../../core/sessions/log/writer.js';
import { createLogger } from '../../../lib/logger.js';
import { sha256Hex } from '../../../utils/sha256.js';
import type { Planner, PriorMessage } from '../../planners/types.js';
import type { RequestTypedResult } from '../../runners/typed-output.js';
import { planRepairWarning } from '../../spec/plan/checks.js';
import {
  MAX_QUESTION_ROUNDS,
  planAnswersTurn,
  questionRoundLimit,
  planFullTurn,
  planRepairTurn,
} from '../../spec/prompts/plan-session.js';
import { withContinuationLoop, type ContinuationLoopBodyArgs } from '../continuation/loop.js';
import {
  createBusTextHandler,
  publishPlannerStatus,
  publishDroppedPlannerImages,
  publishRunnerCallEvent,
} from '../publish/runner.js';
import { publishWarning } from '../publish/notice.js';
import { askPlannerSession } from '../planner-session.js';
import { imagesFromMessages } from '../queue/prompt.js';
import { skillsForSeat } from '../run/skills-context.js';
import { transitionAndSave } from '../state-ops/transition.js';
import type { PlannerCallbacksContext } from '../types.js';
import { recordAnswers } from './answers.js';
import { askOperator } from './call-loop.js';
import { startPlannerHeartbeat } from './heartbeat.js';
import type { PlanTurn } from './plan-session.js';
import { drainAndFormat, formatPlanMessages, settlePlanningDeliveries } from './queue-drain.js';
import type { PlanTurnText } from './turn-text.js';
import type { PlanningTurnState, PlanningTurnPayload } from './types.js';

/** What the turns of one planning session read and never change. */
type PlanningTurnInput = {
  wctx: PlannerCallbacksContext;
  planner: Planner;
  lead: string | undefined;
  standing: string;
  fullStanding: string;
  turnText: PlanTurnText;
  openingImages: readonly Attachment[];
  correctionImages: readonly Attachment[];
  standingSteerImages: readonly Attachment[];
};

async function composeTurn(
  input: PlanningTurnInput,
  shared: PlanningTurnState,
  turn: PlanTurn,
  onSession: boolean,
  note: string,
  steers: readonly UserMessageInput[],
  images: readonly Attachment[],
  prior: readonly PriorMessage[] | undefined,
  skillUpdate: string,
): Promise<string> {
  const { lead, standing, wctx } = input;
  const sessionBody = !onSession
    ? undefined
    : turn.kind === 'answers'
      ? planAnswersTurn(
          turn.reply.message.text,
          sessionConversation(shared.state)?.answers.length ?? 0,
          questionRoundLimit(shared.state.decideForMe),
        )
      : turn.kind === 'repair'
        ? planRepairTurn(turn.errors)
        : lead !== undefined
          ? ''
          : undefined;
  const opening = sessionBody !== undefined && !shared.standingHeard ? standing : '';
  const skillNotice = onSession ? skillUpdate : '';
  const shortSkills =
    sessionBody !== undefined && skillNotice !== ''
      ? skillsForSeat(wctx.skills, wctx.config.planner, wctx.workspaceDir ?? wctx.projectDir)
      : undefined;
  const around = (body: string) =>
    [
      note,
      opening,
      skillNotice,
      shortSkills,
      body,
      ...steers.map(({ text }) => `The user says: ${text}`),
    ]
      .filter(Boolean)
      .join('\n\n');
  if (sessionBody !== undefined) return around(sessionBody);
  return input.turnText(
    (prompt) =>
      around(
        planFullTurn(
          prompt,
          sessionConversation(shared.state)?.answers ?? [],
          turn.kind === 'repair' ? turn : undefined,
          input.fullStanding,
          questionRoundLimit(shared.state.decideForMe),
        ),
      ),
    prior,
    images,
  );
}

function resolveCorrectionImages(
  input: PlanningTurnInput,
  shared: PlanningTurnState,
): readonly Attachment[] {
  if (!input.planner.capabilities.supportsImages) return input.correctionImages;
  const { projectDir, bus } = input.wctx;
  return input.correctionImages.flatMap((attachment) => {
    const resolved = resolveAttachment({ attachment, projectDir });
    if (resolved.ok) return [attachment];
    if (!shared.reportedMissingImages.has(attachment.id)) {
      shared.reportedMissingImages.add(attachment.id);
      publishWarning({
        bus,
        phase: shared.state.phase,
        message: `Cannot send image ${attachmentShortName(attachment.path)}: ${attachmentFailureText(resolved.reason)}`,
      });
    }
    return [];
  });
}

async function callPlanner(
  input: PlanningTurnInput,
  shared: PlanningTurnState,
  turn: PlanTurn,
  call: PlanningTurnPayload,
  { signal }: ContinuationLoopBodyArgs,
): Promise<RequestTypedResult<PlanAnswer>> {
  const { wctx, planner } = input;
  const { projectDir, workspaceDir = projectDir, sessionId, bus } = wctx;
  const previous = turn.kind === 'repair' ? shared.previousTurn : undefined;
  const replayedMessageIds = new Set(
    [...(previous?.messages ?? []), ...call.messages].map(({ id }) => id),
  );
  if (previous?.steerId !== undefined) replayedMessageIds.add(previous.steerId);
  if (call.steerId !== undefined) replayedMessageIds.add(call.steerId);
  const heartbeat = startPlannerHeartbeat(bus, shared.state.phase, Date.now());
  const skills = wctx.skills?.skillsContext;
  const skillDigest = sha256Hex(skills ?? '');
  const priorSkillDigest = shared.state.plannerSkillDigest;
  const skillUpdate =
    skillDigest === priorSkillDigest ||
    (priorSkillDigest === undefined && !wctx.skills?.hasSkillOverride)
      ? ''
      : skills === undefined
        ? 'No project skills are selected for this continuation. Disregard earlier project skill instructions.'
        : 'Use only the project skills below. They replace earlier project skill instructions.';
  try {
    const asked = await askPlannerSession(
      {
        projectDir,
        workspaceDir,
        sessionId,
        bus,
        planner,
        config: wctx.config,
        ...(wctx.steering !== undefined && { steering: wctx.steering }),
        state: shared.state,
        signal,
        onStateChange: (next) => {
          shared.state = next;
        },
      },
      {
        schema: PlanAnswerSchema,
        jsonSchema: PLAN_ANSWER_JSON_SCHEMA,
        schemaName: 'plan_result',
        replayedMessageIds,
        skillDigest,
        ...(shared.priorMessages !== undefined && { priorMessages: shared.priorMessages }),
        compose: async ({ onSession, priorMessages: prior }) => {
          const replay = onSession ? undefined : previous;
          const steers = [replay?.steer, call.steer].filter(
            (steer): steer is UserMessageInput => steer !== undefined,
          );
          const note = formatPlanMessages([...(replay?.messages ?? []), ...call.messages]).trim();
          const sendStanding = !onSession || !shared.standingHeard;
          const images = imagesFromMessages([
            { images: sendStanding ? resolveCorrectionImages(input, shared) : [] },
            { images: sendStanding ? input.standingSteerImages : [] },
            { images: replay?.images ?? [] },
            call,
            ...steers,
          ]);
          if (!planner.capabilities.supportsImages) {
            const dropped = images.filter((image) => !shared.reportedDroppedImages.has(image.id));
            for (const image of dropped) shared.reportedDroppedImages.add(image.id);
            publishDroppedPlannerImages({ bus, phase: shared.state.phase }, dropped.length);
          }
          const delivered = planner.capabilities.supportsImages ? images : [];
          return {
            prompt: await composeTurn(
              input,
              shared,
              turn,
              onSession,
              note,
              steers,
              delivered,
              prior,
              skillUpdate,
            ),
            images: delivered,
          };
        },
        onCallEvent: (event) => {
          if (event.type === 'call_started') heartbeat.updateCallId(event.callId);
          publishRunnerCallEvent({ bus, phase: shared.state.phase, rootDir: workspaceDir }, event);
        },
      },
    );
    return asked.result;
  } finally {
    heartbeat.stop();
  }
}

/**
 * One planner turn: the answer it carries joins the conversation, the queue drains into it, and
 * each call of the turn, again after a stop that continues it, carries the same drained text.
 */
export async function askTurn(
  input: PlanningTurnInput,
  shared: PlanningTurnState,
  turn: PlanTurn,
): Promise<RequestTypedResult<PlanAnswer>> {
  const { wctx } = input;
  const { projectDir, sessionId, bus } = wctx;
  if (turn.kind === 'answers') shared.state = recordAnswers(wctx, shared.state, turn.reply);
  if (turn.kind === 'repair') {
    createLogger('engine').debug('plan_send_back', planRepairWarning(turn.errors));
  }
  const drained = await drainAndFormat(projectDir, sessionId, shared.state, bus, wctx.signal);
  shared.state = drained.state;
  const payload: PlanningTurnPayload = {
    messages: drained.messages,
    images: imagesFromMessages([
      { images: shared.previousTurn === undefined ? input.openingImages : [] },
      ...drained.messages,
      ...(turn.kind === 'answers' ? [turn.reply.message] : []),
    ]),
  };

  const loop = await withContinuationLoop<RequestTypedResult<PlanAnswer>>({
    ctx: {
      projectDir,
      sessionId,
      callbacks: wctx.callbacks,
      bus,
      signal: wctx.signal,
      sinks: wctx.sinks,
    },
    state: shared.state,
    step: { kind: 'planner', call: 'plan' },
    onStateChange: (next) => {
      shared.state = next;
    },
    body: async (args) => {
      publishPlannerStatus(bus, shared.state, 'running', { call: 'plan', turn: turn.kind });
      try {
        payload.steer = args.steerInput;
        payload.steerId = args.steerId;
        return await callPlanner(input, shared, turn, payload, args);
      } finally {
        if (turn.kind === 'repair') {
          publishPlannerStatus(bus, shared.state, 'done', { call: 'plan', turn: turn.kind });
        }
      }
    },
  });
  // `onStateChange` already moved `shared.state` with the loop, and the call may have moved it since:
  // an expired thread resets the session it names, and an answer saves the handle it returned.
  shared.state = await settlePlanningDeliveries(
    { projectDir, sessionId },
    shared.state,
    wctx.signal,
  );
  shared.previousTurn = payload;
  shared.standingHeard = true;
  shared.priorMessages = undefined;
  return loop.value;
}

/**
 * The reply to one question round: the round opens the conversation once, a steer that continued
 * the session answers its open round, and the user answers every other round.
 */
export async function answerRound(
  input: PlanningTurnInput,
  shared: PlanningTurnState,
  questions: readonly ClarificationQuestion[],
  round: number,
): Promise<UserMessageInput | PlannerReplyAnswer | undefined> {
  const { wctx, fullStanding } = input;
  const ref = { projectDir: wctx.projectDir, sessionId: wctx.sessionId };
  let asked = sessionConversation(shared.state);
  if (asked === undefined || asked.answered) {
    asked = {
      call: 'plan',
      text: questionsText(questions),
      questions: [...questions],
      answers: asked?.answers ?? [],
      answered: false,
      ...(fullStanding !== '' && { lead: fullStanding }),
    };
    shared.state = transitionAndSave(ref, shared.state, {
      type: 'SET_PLANNER_CONVERSATION',
      conversation: asked,
    });
    const intro = `Questions before the plan · round ${round} of ${MAX_QUESTION_ROUNDS}`;
    appendMessage(ref, { role: 'assistant', phase: shared.state.phase, text: intro });
    createBusTextHandler(
      { bus: wctx.bus, phase: shared.state.phase },
      { role: 'planner', content: 'plain' },
    )(intro, { messageStart: true });
  }
  if (shared.resumedAnswer !== undefined) {
    const reply = shared.resumedAnswer;
    shared.resumedAnswer = undefined;
    return { message: reply, qa: [] };
  }
  const asking = await askOperator(wctx, shared.state, asked);
  shared.state = asking.state;
  return asking.reply;
}
