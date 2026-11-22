import type { z } from 'zod';
import type { Attachment } from '../../core/schemas/attachment.js';
import type { Config } from '../../core/schemas/config.js';
import type { WorkflowState } from '../../core/schemas/workflow/state.js';
import type { SteeringPort } from '../calls/steering.js';
import type { RunnerCallEvent } from '../calls/types.js';
import type { EventBus } from '../events/types.js';
import type { Planner, PriorMessage } from '../planners/types.js';
import { type RequestTypedResult, requestTyped } from '../runners/typed-output.js';
import { runThrowingSeatCall } from './escalation/seat/call.js';
import { publishSeatAnswerRefused } from './publish/seat.js';
import { rebaseOnPersistedWorkflowState } from './state-ops/head.js';
import { transitionAndSave } from './state-ops/transition.js';
import { withFreshSessionReissue } from './transcript/resume-context.js';

/** What one typed call on the planner's own thread is built from. */
export type PlannerSessionCall<T> = Readonly<{
  schema: z.ZodType<T>;
  jsonSchema: Readonly<Record<string, unknown>>;
  schemaName: string;
  /** The conversation so far, for a call that runs on a fresh session. */
  priorMessages?: readonly PriorMessage[] | undefined;
  /** Digest of the skill instructions this planning turn delivers. */
  skillDigest?: string | undefined;
  /**
   * The turn to send: `onSession` says the planner's saved thread continues, so a short turn
   * is enough; a fresh session needs the whole prompt and the conversation it reads back.
   */
  compose: (turn: PlannerSessionTurn) => Promise<PlannerSessionPrompt> | PlannerSessionPrompt;
  onCallEvent?: ((event: RunnerCallEvent) => void) | undefined;
}>;

type PlannerSessionPrompt = Readonly<{
  prompt: string;
  images?: Attachment[] | undefined;
  priorMessages?: readonly PriorMessage[];
  resumeNotice?: string;
}>;

export type PlannerSessionTurn = Readonly<{
  /** The saved thread continues: the call is a short turn on it. */
  onSession: boolean;
  resumeRepair?: true;
  /** The rebuilt conversation of an expired thread, handed to a fresh session's prompt. */
  priorMessages: PriorMessage[] | undefined;
}>;

export type PlannerSessionContext = Readonly<{
  projectDir: string;
  workspaceDir?: string | undefined;
  sessionId: string;
  bus: EventBus;
  planner: Pick<Planner, 'capabilities' | 'typedCall'>;
  /** The run config: its PLAN seat is the runner a limit waits on or falls back from. */
  config: Config;
  /** The state the call starts on: the thread it names is the one a resumed turn continues. */
  state: WorkflowState;
  signal?: AbortSignal | undefined;
  steering?: SteeringPort | undefined;
  /** Receives every state the call saves: a thread reset, or an answer's new native handle. */
  onStateChange?: ((state: WorkflowState) => void) | undefined;
}>;

export type PlannerSessionAnswer<T> = Readonly<{
  result: RequestTypedResult<T>;
  state: WorkflowState;
}>;

function sameSequence<T>(
  next: readonly T[] | undefined,
  previous: readonly T[] | undefined,
  equal: (a: T, b: T) => boolean,
): boolean {
  return (
    (next?.length ?? 0) === (previous?.length ?? 0) &&
    (next?.every((item, index) => {
      const before = previous?.[index];
      return before !== undefined && equal(item, before);
    }) ??
      true)
  );
}

/**
 * One typed call on the planner's own session. The call resumes the saved thread when the
 * tool can, and a thread the backend rejects is reissued once on a fresh session with the
 * rebuilt transcript, the state remembering the reset. Each issue runs under the PLAN seat's
 * trouble ladder (`runSeatCall`). A returned native handle is saved for the calls after it.
 */
export async function askPlannerSession<T>(
  ctx: PlannerSessionContext,
  call: PlannerSessionCall<T>,
): Promise<PlannerSessionAnswer<T>> {
  const ref = { projectDir: ctx.projectDir, sessionId: ctx.sessionId };
  let state = ctx.state;
  let resumed = ctx.planner.capabilities.supportsSessionResume && Boolean(state.plannerSessionId);
  const apply = (next: WorkflowState): void => {
    state = next;
    ctx.onStateChange?.(next);
  };

  const result = await withFreshSessionReissue({
    projectDir: ctx.projectDir,
    sessionId: ctx.sessionId,
    bus: ctx.bus,
    state,
    wasResumed: () => resumed,
    ...(ctx.signal !== undefined && { signal: ctx.signal }),
    issue: async (rebuilt) => {
      if (rebuilt !== undefined && state.plannerSessionId !== null) {
        apply(transitionAndSave(ref, state, { type: 'SET_PLANNER_SESSION_ID', sessionId: null }));
      }
      const onSession = rebuilt === undefined && resumed;
      const priorMessages = rebuilt ?? (call.priorMessages && [...call.priorMessages]);
      return runThrowingSeatCall(
        {
          ref: { ...ref, bus: ctx.bus },
          state,
          seat: 'plan',
          runner: ctx.config.planner,
          config: ctx.config,
          ...(ctx.signal !== undefined && { signal: ctx.signal }),
          onStateChange: apply,
        },
        (signal) => {
          const bind = (
            images: Attachment[] | undefined,
            history: readonly PriorMessage[] | undefined,
          ) =>
            ctx.planner.typedCall({
              projectDir: ctx.workspaceDir ?? ctx.projectDir,
              seat: 'planner',
              callbacks: {
                onOutput: () => {},
                onSessionExpired: (id) => {
                  const latest = rebaseOnPersistedWorkflowState(ref, state);
                  if (latest.plannerSessionId === id) {
                    apply(
                      transitionAndSave(ref, latest, {
                        type: 'SET_PLANNER_SESSION_ID',
                        sessionId: null,
                      }),
                    );
                  }
                },
                ...(call.onCallEvent !== undefined && { onCallEvent: call.onCallEvent }),
                signal,
                ...(ctx.steering !== undefined && { steering: ctx.steering }),
              },
              ...(images !== undefined && images.length > 0 && { images }),
              ...(history !== undefined &&
                history.length > 0 && {
                  priorMessages: history.map(({ role, content }) => ({ role, content })),
                }),
            });
          let bound:
            | {
                images: Attachment[] | undefined;
                history: readonly PriorMessage[] | undefined;
                call: ReturnType<typeof bind>;
              }
            | undefined;
          return requestTyped({
            schema: call.schema,
            jsonSchema: call.jsonSchema,
            schemaName: call.schemaName,
            onRepair: (reasons) =>
              publishSeatAnswerRefused({ bus: ctx.bus, phase: state.phase }, 'planner', reasons),
            prepareCall: async (continuesThread) => {
              if (continuesThread) resumed = true;
              const prompt = await call.compose({
                onSession: onSession || continuesThread,
                priorMessages,
                ...(continuesThread && { resumeRepair: true }),
              });
              const images = prompt.images;
              const history = prompt.priorMessages ?? priorMessages;
              if (
                bound === undefined ||
                !sameSequence(
                  history,
                  bound.history,
                  (a, b) => a.role === b.role && a.content === b.content,
                ) ||
                !sameSequence(
                  images,
                  bound.images,
                  (a, b) =>
                    a.id === b.id &&
                    a.path === b.path &&
                    a.mimeType === b.mimeType &&
                    a.sizeBytes === b.sizeBytes,
                )
              ) {
                bound = { images, history, call: bind(images, history) };
              }
              return { ...prompt, call: bound.call };
            },
          });
        },
      );
    },
  });

  if ('value' in result) {
    const sessionId = result.nativeSessionId ?? state.plannerSessionId;
    if (
      sessionId != null &&
      (result.nativeSessionId !== null ||
        (ctx.planner.capabilities.supportsSessionResume &&
          call.skillDigest !== undefined &&
          call.skillDigest !== state.plannerSkillDigest))
    ) {
      apply(
        transitionAndSave(ref, state, {
          type: 'SET_PLANNER_SESSION_ID',
          sessionId,
          ...(call.skillDigest !== undefined && { skillDigest: call.skillDigest }),
        }),
      );
    }
  }
  return { result, state };
}
