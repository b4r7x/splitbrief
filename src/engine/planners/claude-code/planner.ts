import { once } from 'node:events';
import { error } from '../../../utils/error.js';
import { throwIfAborted } from '../../../utils/abort.js';
import type { Planner, PlannerCallbacks, PlannerUserTurnResult } from '../types.js';
import type { EffortLevel } from '../../../core/schemas/enums.js';
import type { Attachment } from '../../../core/schemas/attachment.js';
import { CONVERSATIONAL_CAPS } from '../types.js';
import { createPlannerBase } from '../base.js';
import { createPlannerCallContext } from '../call-context.js';
import { seatAxisWords } from '../../../core/runners/effort-channel.js';
import { createCommandExistsAvailability } from '../../availability.js';
import { invokeClaudePlanner } from './invoke.js';
import { typedRunnerCallErrorCode } from '../../implementers/pipeline/call-result.js';
import { resolveCliModel } from '../../../core/providers/automatic-model.js';
import {
  createSessionResumeState,
  isSessionExpiredError,
  sessionResumeMismatchError,
  type SessionResumeState,
} from '../../session-expiry.js';
import type { RunnerCallContext } from '../../calls/types.js';
import { createRunnerAttemptCallbackBuffer } from '../../calls/callback-buffer.js';
import type { TypedSchemaInput } from '../../runners/typed-output.js';
import { typedOutputCapability } from '../../../core/runners/cli-tool/catalog.js';
import { createRunnerSandboxEnv } from '../../runners/sandbox/env.js';
import type { CliSeat } from '../../runners/seat-gates.js';

const CLAUDE_TOOL = 'claude-code' as const;

interface ClaudeCodePlannerOptions {
  cliSeat?: CliSeat | undefined;
  model?: string | undefined;
  initialSessionId?: string | null | undefined;
  effort?: EffortLevel | undefined;
  args?: readonly string[] | undefined;
  timeout?: number | undefined;
  idleWarnMs?: number | undefined;
  idleKillMs?: number | undefined;
  maxToolCalls?: number | undefined;
  /** The run's global skills, which every call of this seat may read and never write. */
  skillRoots?: readonly string[] | undefined;
}

/** One planner seat: its options, the model and runner they resolve to, and its resumable session. */
interface ClaudeCodePlannerSeat {
  options: ClaudeCodePlannerOptions;
  resolvedModel: string | undefined;
  runnerConfig: {
    kind: 'cli';
    tool: typeof CLAUDE_TOOL;
    model: string | undefined;
    effort: EffortLevel | undefined;
  };
  session: SessionResumeState;
}

function claudeRunnerPrep(
  seat: ClaudeCodePlannerSeat,
  input: { env: NodeJS.ProcessEnv; signal?: AbortSignal | undefined },
) {
  const { cliSeat, effort, args, skillRoots, timeout, idleWarnMs, idleKillMs, maxToolCalls } =
    seat.options;
  return {
    model: seat.resolvedModel,
    env: input.env,
    cliSeat,
    ...(effort !== undefined && { effort }),
    configuredArgs: args,
    ...(skillRoots !== undefined && { skillRoots }),
    ...(input.signal !== undefined && { signal: input.signal }),
    ...(timeout !== undefined && { timeoutMs: timeout }),
    ...(idleWarnMs !== undefined && { idleWarnMs }),
    ...(idleKillMs !== undefined && { idleKillMs }),
    ...(maxToolCalls !== undefined && { maxToolCalls }),
  };
}

async function invokeOnSession(
  seat: ClaudeCodePlannerSeat,
  prompt: string,
  projectDir: string,
  callbacks: Pick<
    PlannerCallbacks,
    'onOutput' | 'onSessionId' | 'onSessionExpired' | 'onCallEvent' | 'steering'
  >,
  callContext: RunnerCallContext,
  images?: Attachment[] | undefined,
  signal?: AbortSignal | undefined,
  schema?: TypedSchemaInput | undefined,
) {
  const { session } = seat;
  const resumeId = session.getResumeId() ?? undefined;
  let resumeConfirmed = false;
  let mismatchedId: string | undefined;
  const callbackBuffer =
    resumeId === undefined ? null : createRunnerAttemptCallbackBuffer(callbacks);
  const attemptCallbacks = callbackBuffer?.callbacks ?? callbacks;
  try {
    const env = await createRunnerSandboxEnv(projectDir, seat.runnerConfig, 'planner');
    const result = await invokeClaudePlanner({
      prompt,
      projectDir,
      sessionId: resumeId ?? null,
      callbacks: {
        ...attemptCallbacks,
        steering: callbacks.steering,
        onSessionInit: (id) => {
          if (resumeId !== undefined && id !== resumeId) {
            mismatchedId = id;
            return;
          }
          if (id === resumeId && mismatchedId === undefined) {
            resumeConfirmed = true;
            callbackBuffer?.flush();
          }
        },
        // The native id is captured as it streams, not after the call returns:
        // the next phase resumes the same conversation even when this one is
        // interrupted, and a run cut mid-call still has a thread to pick up.
        onSessionId: (id: string) => {
          if (resumeId !== undefined && id !== resumeId) {
            mismatchedId = id;
            return;
          }
          session.capture(id);
          attemptCallbacks.onSessionId?.(id);
        },
      },
      callContext,
      ...claudeRunnerPrep(seat, { env, signal }),
      ...(images && images.length > 0 ? { images } : {}),
      ...(schema !== undefined && { schema: { json: schema.json } }),
    });
    const returnedSessionId = mismatchedId ?? result.nativeSessionId;
    if (resumeId !== undefined && returnedSessionId !== null && returnedSessionId !== resumeId) {
      throw sessionResumeMismatchError(resumeId, returnedSessionId);
    }
    callbackBuffer?.flush();
    return result;
  } catch (caught) {
    const err =
      mismatchedId !== undefined && resumeId !== undefined
        ? sessionResumeMismatchError(resumeId, mismatchedId)
        : caught;
    if (resumeConfirmed && isSessionExpiredError(err)) {
      throw error(
        'session-resume-failed',
        'The confirmed Claude session failed; continue this step to retry.',
        { cause: err },
      );
    }
    // A session Claude no longer holds fails the call, as a codex thread does: the run drops
    // the saved id, and the next call starts a fresh session on the rebuilt transcript.
    if (resumeId !== undefined && isSessionExpiredError(err)) {
      session.capture(null);
      callbacks.onSessionExpired?.(resumeId);
      throw err;
    }
    // A session Claude refused as too long is refused again: the next call starts a fresh one.
    if (typedRunnerCallErrorCode(err) === 'input-too-large') session.capture(null);
    callbackBuffer?.flush();
    throw err;
  }
}

export function createClaudeCodePlanner(opts: ClaudeCodePlannerOptions): Planner {
  const { cliSeat, model, initialSessionId, effort } = opts;
  const runnerConfig = { kind: 'cli' as const, tool: CLAUDE_TOOL, model, effort };
  const resolvedModel = resolveCliModel(model, CLAUDE_TOOL);
  const identityConfig = {
    backendKind: 'cli' as const,
    runnerName: 'claude',
    model: resolvedModel,
    axes: seatAxisWords(runnerConfig),
  };
  const session = createSessionResumeState();
  session.capture(initialSessionId ?? null);
  const seat: ClaudeCodePlannerSeat = { options: opts, resolvedModel, runnerConfig, session };
  let sessionInFlight: AbortSignal | undefined;

  async function runOnSession<T>(invoke: () => Promise<T>): Promise<T> {
    const release = new AbortController();
    sessionInFlight = release.signal;
    try {
      return await invoke();
    } finally {
      sessionInFlight = undefined;
      release.abort();
    }
  }

  return createPlannerBase({
    async invokePlan({ prompt, projectDir, callbacks, callContext, images, signal, schema }) {
      while (true) {
        throwIfAborted(signal);
        const owner = sessionInFlight;
        if (owner === undefined) break;
        const wake = signal === undefined ? owner : AbortSignal.any([owner, signal]);
        await once(wake, 'abort');
      }
      return runOnSession(() =>
        invokeOnSession(seat, prompt, projectDir, callbacks, callContext, images, signal, schema),
      );
    },

    async invokeOneShot({ prompt, projectDir, callbacks, callContext, signal, images, schema }) {
      const env = await createRunnerSandboxEnv(projectDir, runnerConfig, 'planner');
      return invokeClaudePlanner({
        prompt,
        projectDir,
        sessionId: null,
        callbacks,
        callContext,
        ...claudeRunnerPrep(seat, { env, signal }),
        ...(images !== undefined && images.length > 0 ? { images } : {}),
        ...(schema !== undefined && { schema: { json: schema.json } }),
      });
    },

    ...createCommandExistsAvailability(['claude']),
    ...identityConfig,
    typedOutput: typedOutputCapability(CLAUDE_TOOL, cliSeat?.current().installedVersion),

    async injectUserTurn(injection): Promise<PlannerUserTurnResult> {
      const sessionId = session.getResumeId();
      if (sessionInFlight !== undefined || !sessionId)
        return { status: 'not-delivered', reason: 'not-ready' };
      return runOnSession(async () => {
        const callbackBuffer = createRunnerAttemptCallbackBuffer({
          onOutput: () => {},
          onCallEvent: injection.callbacks?.onCallEvent,
        });
        let flushCallbacks = true;
        let resumeConfirmed = false;
        let mismatchedId: string | undefined;
        try {
          const env = await createRunnerSandboxEnv(injection.projectDir, runnerConfig, 'planner');
          const result = await invokeClaudePlanner({
            prompt: injection.text,
            projectDir: injection.projectDir,
            sessionId,
            callbacks: {
              ...callbackBuffer.callbacks,
              onSessionId: (id) => {
                if (id !== sessionId) mismatchedId = id;
              },
              onSessionInit: (id) => {
                if (id !== sessionId) mismatchedId = id;
                if (id === sessionId && mismatchedId === undefined) {
                  resumeConfirmed = true;
                  callbackBuffer.flush();
                }
              },
            },
            callContext:
              injection.callContext ?? createPlannerCallContext(identityConfig, 'planner'),
            ...claudeRunnerPrep(seat, { env, signal: injection.signal }),
          });
          const returnedSessionId = mismatchedId ?? result.nativeSessionId ?? sessionId;
          if (returnedSessionId !== null && returnedSessionId !== sessionId) {
            flushCallbacks = false;
            throw sessionResumeMismatchError(sessionId, returnedSessionId);
          }
          session.capture(returnedSessionId);
          callbackBuffer.flush();
          return { status: 'delivered' };
        } catch (caught) {
          const err =
            mismatchedId !== undefined
              ? sessionResumeMismatchError(sessionId, mismatchedId)
              : caught;
          if (resumeConfirmed && isSessionExpiredError(err)) {
            throw error(
              'session-resume-failed',
              'The confirmed Claude session failed; continue this step to retry.',
              { cause: err },
            );
          }
          if (flushCallbacks && !isSessionExpiredError(err)) callbackBuffer.flush();
          throw err;
        }
      });
    },

    capabilities: CONVERSATIONAL_CAPS,
  });
}
