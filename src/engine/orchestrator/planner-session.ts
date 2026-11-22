import type { z } from 'zod';
import type { Attachment } from '../../core/schemas/attachment.js';
import type { Config } from '../../core/schemas/config.js';
import type { WorkflowState } from '../../core/schemas/workflow/state.js';
import type { RunnerCallEvent } from '../calls/types.js';
import type { SteeringPort } from '../calls/steering.js';
import type { EventBus } from '../events/types.js';
import type { Planner, PriorMessage } from '../planners/types.js';
import { requestTyped, type RequestTypedResult } from '../runners/typed-output.js';
import { withFreshSessionReissue } from './transcript/resume-context.js';
import { publishSeatAnswerRefused } from './publish/seat.js';
import { rebaseOnPersistedWorkflowState } from './state-ops/head.js';
import { transitionAndSave } from './state-ops/transition.js';
import { runThrowingSeatCall } from './escalation/seat/call.js';

/** What one typed call on the planner's own thread is built from. */
export type PlannerSessionCall<T> = Readonly<{
  schema: z.ZodType<T>;
  jsonSchema: Readonly<Record<string, unknown>>;
  schemaName: string;
  replayedMessageIds?: ReadonlySet<string> | undefined;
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
}>;

export type PlannerSessionTurn = Readonly<{
  /** The saved thread continues: the call is a short turn on it. */
  onSession: boolean;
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
  const apply = (next: WorkflowState): void => {
    state = next;
    ctx.onStateChange?.(next);
  };

  const result = await withFreshSessionReissue({
    projectDir: ctx.projectDir,
    sessionId: ctx.sessionId,
    bus: ctx.bus,
    planner: ctx.planner,
    state,
    replayedMessageIds: call.replayedMessageIds,
    ...(ctx.signal !== undefined && { signal: ctx.signal }),
    issue: async (rebuilt) => {
      if (rebuilt !== undefined && state.plannerSessionId !== null) {
        apply(transitionAndSave(ref, state, { type: 'SET_PLANNER_SESSION_ID', sessionId: null }));
      }
      const onSession =
        rebuilt === undefined &&
        ctx.planner.capabilities.supportsSessionResume &&
        Boolean(state.plannerSessionId);
      const priorMessages = rebuilt ?? (call.priorMessages && [...call.priorMessages]);
      const { prompt, images } = await call.compose({ onSession, priorMessages });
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
        (signal) =>
          requestTyped({
            prompt,
            schema: call.schema,
            jsonSchema: call.jsonSchema,
            schemaName: call.schemaName,
            onRepair: (reasons) =>
              publishSeatAnswerRefused({ bus: ctx.bus, phase: state.phase }, 'planner', reasons),
            call: ctx.planner.typedCall({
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
              ...(priorMessages !== undefined && priorMessages.length > 0 && { priorMessages }),
            }),
          }),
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
