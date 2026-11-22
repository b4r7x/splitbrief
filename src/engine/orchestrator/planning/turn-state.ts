import { attachmentShortName } from '../../../core/attachments/resolve.js';
import { phaseStage } from '../../../core/phases/rail.js';
import type { Attachment } from '../../../core/schemas/attachment.js';
import type { QueuedMessage } from '../../../core/schemas/workflow/queue.js';
import {
  PLAN_ANSWER_JSON_SCHEMA,
  type PlanAnswer,
  PlanAnswerSchema,
} from '../../../core/schemas/plan.js';
import type { ClarificationQuestion, PlannerReplyAnswer } from '../../../core/schemas/question.js';
import { appendMessage } from '../../../core/sessions/log/writer.js';
import { questionsText, sessionConversation } from '../../../core/state/planning-conversation.js';
import type { UserMessageInput } from '../../../core/types/user-input.js';
import { createLogger } from '../../../lib/logger.js';
import { sha256Hex } from '../../../utils/sha256.js';
import type { Planner, PriorMessage } from '../../planners/types.js';
import type { RequestTypedResult } from '../../runners/typed-output.js';
import { planRepairWarning } from '../../spec/plan/checks.js';
import {
  MAX_QUESTION_ROUNDS,
  planAnswersTurn,
  planFullTurn,
  planRepairTurn,
  questionRoundLimit,
} from '../../spec/prompts/plan-session.js';
import { resolveCallImages } from '../call-images.js';
import type { ContinuationSeed } from '../continuation/holder.js';
import { type ContinuationLoopBodyArgs, withContinuationLoop } from '../continuation/loop.js';
import { askPlannerSession } from '../planner-session.js';
import { publishWarning } from '../publish/notice.js';
import {
  createBusTextHandler,
  publishDroppedPlannerImages,
  publishPlannerStatus,
  publishRunnerCallEvent,
} from '../publish/runner.js';
import { skillsForSeat } from '../run/skills-context.js';
import { transitionAndSave } from '../state-ops/transition.js';
import { buildResumeContext } from '../transcript/rebuild.js';
import type { PlannerCallbacksContext } from '../types.js';
import { recordAnswers } from './answers.js';
import { askOperator } from './call-loop.js';
import { startPlannerHeartbeat } from './heartbeat.js';
import type { PlanTurn } from './plan-session.js';
import { drainAndFormat, formatPlanMessages, settlePlanningDeliveries } from './queue-drain.js';
import type { PlanTurnText } from './turn-text.js';
import type { PlanningTurnState } from './types.js';

type PlanMessage = Readonly<{
  id?: string | undefined;
  images?: readonly Attachment[] | undefined;
}>;

type PlanLead = {
  text: string;
  records: (string | PlanMessage)[];
};

type PlanningTurnInput = {
  wctx: PlannerCallbacksContext;
  planner: Planner;
  lead: string | undefined;
  earlierQueueIds: ReadonlySet<string>;
  requestIds: string[];
  continuedLead: PlanLead;
  fullLead: PlanLead;
  turnText: PlanTurnText;
};

type TurnMessages = {
  queue: readonly QueuedMessage[];
  steerIds: string[];
  answerId: string | undefined;
};

function messagesByIds(
  records: ReadonlyMap<string, PriorMessage>,
  ids: readonly (string | undefined)[],
): PriorMessage[] {
  return ids.flatMap((id) => {
    const record = id === undefined ? undefined : records.get(id);
    return record === undefined ? [] : [record];
  });
}

function joinPrompt(parts: readonly (string | undefined)[]): string {
  return parts.filter(Boolean).join('\n\n');
}

function leadMessages(lead: PlanLead, records: ReadonlyMap<string, PriorMessage>): PlanMessage[] {
  return lead.records.flatMap((record) =>
    typeof record === 'string' ? messagesByIds(records, [record]) : [record],
  );
}

function droppedImages(
  input: PlanningTurnInput,
  shared: PlanningTurnState,
  images: readonly Attachment[],
): void {
  const dropped = images.filter(({ id }) => !shared.reportedDroppedImages.has(id));
  for (const { id } of dropped) shared.reportedDroppedImages.add(id);
  publishDroppedPlannerImages({ bus: input.wctx.bus, phase: shared.state.phase }, dropped.length);
}

async function callPlanner(
  input: PlanningTurnInput,
  shared: PlanningTurnState,
  turn: PlanTurn,
  call: TurnMessages,
  { signal }: ContinuationLoopBodyArgs,
): Promise<RequestTypedResult<PlanAnswer>> {
  const { wctx, planner } = input;
  const { projectDir, workspaceDir = projectDir, sessionId, bus } = wctx;
  const ref = { projectDir, sessionId };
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
  let lastCarried: readonly PlanMessage[] | undefined;
  try {
    const asked = await askPlannerSession(
      {
        ...ref,
        workspaceDir,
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
        skillDigest,
        priorMessages: shared.priorMessages,
        compose: async ({ onSession, priorMessages, resumeRepair }) => {
          shared.state = await settlePlanningDeliveries(ref, shared.state, signal);
          const warn = (path: string, reason: string) =>
            publishWarning({
              bus,
              phase: shared.state.phase,
              message: `Cannot send image ${attachmentShortName(path)}: ${reason}`,
            });
          const reported = { missing: shared.reportedMissingImages, warn };
          if (resumeRepair) {
            const { notice } = await resolveCallImages(
              { carried: lastCarried ?? [], readsImages: false, projectDir },
              reported,
            );
            return {
              prompt: '',
              priorMessages: [],
              ...(notice !== undefined && { resumeNotice: notice }),
            };
          }

          const transcript = await buildResumeContext({ ref });
          const records = new Map(
            transcript.messages.flatMap((message) =>
              message.id === undefined ? [] : [[message.id, message] as const],
            ),
          );
          const rounds = sessionConversation(shared.state)?.answers ?? [];
          const limit = questionRoundLimit(shared.state.decideForMe);
          const short =
            onSession && (turn.kind !== 'open' || input.lead !== undefined || shared.standingHeard);
          const lead = short
            ? shared.standingHeard
              ? undefined
              : input.continuedLead
            : input.fullLead;
          const steers = messagesByIds(records, call.steerIds);
          const earlierSteers = short
            ? []
            : messagesByIds(
                records,
                shared.steerIds.filter((id) => !call.steerIds.includes(id)),
              );
          const leadRecords = lead === undefined ? [] : leadMessages(lead, records);
          const leadIds = new Set(leadRecords.map(({ id }) => id));
          const drainedIds = new Set(call.queue.map(({ id }) => id));
          const queued = onSession
            ? call.queue
            : shared.state.messageQueue.filter(
                (message) =>
                  drainedIds.has(message.id) ||
                  shared.priorQueueIds.has(message.id) ||
                  (!input.earlierQueueIds.has(message.id) &&
                    !leadIds.has(message.id) &&
                    records.has(message.id) &&
                    phaseStage(message.phase) === 'plan' &&
                    (message.drainedAt !== undefined ||
                      message.deliveredTo?.implementer !== undefined ||
                      message.deliveredViaNative)),
              );
          const promptMessages = [
            ...queued,
            ...(short ? [] : messagesByIds(records, input.requestIds)),
            ...leadRecords,
            ...earlierSteers,
            ...messagesByIds(
              records,
              short ? [call.answerId] : rounds.map(({ messageId }) => messageId),
            ),
            ...steers,
          ];
          const replayedMessageIds = new Set(promptMessages.map(({ id }) => id));
          const history = onSession
            ? []
            : (priorMessages ?? []).filter(
                ({ id }) => id === undefined || !replayedMessageIds.has(id),
              );
          const carried = [...history, ...promptMessages];
          lastCarried = carried;
          const { images, notice } = await resolveCallImages(
            { carried, readsImages: planner.capabilities.supportsImages, projectDir },
            { ...reported, drop: (readable) => droppedImages(input, shared, readable) },
          );
          const note = formatPlanMessages(queued).trim();
          const steerText = steers.map(({ content }) => `The user says: ${content}`);
          const skillNotice = onSession ? skillUpdate : '';
          const shortSkills =
            short && skillNotice !== ''
              ? skillsForSeat(wctx.skills, wctx.config.planner, workspaceDir)
              : undefined;
          const around = (body: string) =>
            joinPrompt([
              note,
              short ? lead?.text : undefined,
              skillNotice,
              shortSkills,
              body,
              ...steerText,
              notice,
            ]);
          const prompt = short
            ? around(
                turn.kind === 'answers'
                  ? planAnswersTurn(turn.reply.message.text, rounds.length, limit)
                  : turn.kind === 'repair'
                    ? planRepairTurn(turn.errors)
                    : '',
              )
            : await input.turnText(
                (base) =>
                  around(
                    planFullTurn(
                      base,
                      rounds,
                      turn.kind === 'repair' ? turn : undefined,
                      joinPrompt([lead?.text, ...earlierSteers.map(({ content }) => content)]),
                      limit,
                    ),
                  ),
                history,
                images,
              );
          return { prompt, images, priorMessages: history };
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

export async function askTurn(
  input: PlanningTurnInput,
  shared: PlanningTurnState,
  turn: PlanTurn,
  seed: ContinuationSeed | undefined,
): Promise<RequestTypedResult<PlanAnswer>> {
  const { wctx } = input;
  const { projectDir, sessionId, bus } = wctx;
  const ref = { projectDir, sessionId };
  let answerId: string | undefined;
  if (turn.kind === 'answers') {
    const answer = recordAnswers(wctx, shared.state, turn.reply);
    shared.state = answer.state;
    answerId = answer.messageId;
  }
  if (turn.kind === 'repair') {
    createLogger('engine').debug('plan_send_back', planRepairWarning(turn.errors));
  }
  const drained = await drainAndFormat(projectDir, sessionId, shared.state, bus, wctx.signal);
  shared.state = drained.state;
  const call: TurnMessages = { queue: drained.messages, steerIds: [], answerId };

  const loop = await withContinuationLoop<RequestTypedResult<PlanAnswer>>({
    ctx: { ...ref, callbacks: wctx.callbacks, bus, signal: wctx.signal, sinks: wctx.sinks },
    state: shared.state,
    step: { kind: 'planner', call: 'plan' },
    seed,
    onStateChange: (next) => {
      shared.state = next;
    },
    body: async (args) => {
      publishPlannerStatus(bus, shared.state, 'running', { call: 'plan', turn: turn.kind });
      if (
        args.steerId !== undefined &&
        args.steerId !== seed?.steerId &&
        !call.steerIds.includes(args.steerId)
      ) {
        call.steerIds.push(args.steerId);
        shared.steerIds.push(args.steerId);
      }
      try {
        return await callPlanner(input, shared, turn, call, args);
      } finally {
        if (turn.kind === 'repair') {
          publishPlannerStatus(bus, shared.state, 'done', { call: 'plan', turn: turn.kind });
        }
      }
    },
  });
  shared.state = await settlePlanningDeliveries(ref, shared.state, wctx.signal);
  for (const { id } of call.queue) shared.priorQueueIds.add(id);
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
  const { wctx } = input;
  const ref = { projectDir: wctx.projectDir, sessionId: wctx.sessionId };
  let asked = sessionConversation(shared.state);
  if (asked === undefined || asked.answered) {
    const { messages } = await buildResumeContext({ ref });
    const lead = joinPrompt([
      input.fullLead.text,
      ...messages
        .filter(({ id }) => id !== undefined && shared.steerIds.includes(id))
        .map(({ content }) => content),
    ]);
    const leadMessageIds = [
      ...input.fullLead.records.flatMap((record) =>
        typeof record === 'string' ? [record] : record.id === undefined ? [] : [record.id],
      ),
      ...shared.steerIds,
    ];
    asked = {
      call: 'plan',
      text: questionsText(questions),
      questions: [...questions],
      answers: asked?.answers ?? [],
      answered: false,
      ...(lead !== '' && { lead }),
      ...(leadMessageIds.length > 0 && { leadMessageIds }),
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
