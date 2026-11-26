import type { Phase } from '../../../core/schemas/enums.js';
import type {
  ImplementerOptions,
  ImplementerResult,
  RetryOptions,
} from '../../implementers/types.js';
import type { LanguageContext } from '../../spec/prompts/language-context.js';
import type { ProjectContext } from '../../../core/state/types.js';
import { lineageAttemptsOf } from '../../../core/state/lineage.js';
import type { SeatAttempt } from '../../runners/seat-failure/transient.js';
import {
  absorbBuildCorrections,
  buildCorrectionInput,
  runWithCorrectionPasses,
} from '../queue/build-corrections.js';
import { recordedApiCreatedPaths } from '../evidence/target-writes.js';
import { runSeatCall } from './seat/call.js';
import { implementerSeatAttempt } from './seat/call.js';
import type { RetryInvokeArgs, RetryInvokeResult } from './types.js';
import { createImplementerTextHandler } from '../publish/runner.js';
import type { SteeringPort } from '../../calls/steering.js';
import { settleMidCallDeliveries } from '../queue/mid-call.js';
import { unfinishedGuidance } from './consult-guidance.js';
import { cliToolCheckError, cliToolCheckWords } from '../../runners/seat-gates.js';
import {
  failureStateFromCode,
  thrownSeatFailure,
  typedRunnerCallError,
} from '../../implementers/pipeline/call-result.js';
import { sessionError } from '../../../core/sessions/errors.js';
import { isAbortError } from '../../../utils/abort.js';
import { recoveryBuilderForRunnerOutcome } from '../recovery/builders/runner-outcome.js';

async function invokeBuild(
  call: () => Promise<ImplementerResult>,
  signal: AbortSignal,
): Promise<ImplementerResult> {
  try {
    return await call();
  } catch (err) {
    if (signal.aborted || isAbortError(err) || sessionError.isLocalSaveFailure(err)) throw err;
    if (cliToolCheckError.isFailed(err)) {
      const signedOut = err.data.cause === 'unauthenticated';
      return {
        success: false,
        output: '',
        error: signedOut ? err.message : cliToolCheckWords(err),
        outcome: signedOut ? 'unauthenticated' : 'runner-check-failed',
      };
    }
    const { words, classification } = thrownSeatFailure(err);
    const transportError = typedRunnerCallError(err);
    const coded = transportError === undefined ? null : failureStateFromCode(transportError.code);
    const outcome =
      classification.class === 'account'
        ? classification.cause === 'auth'
          ? 'unauthenticated'
          : 'usage-limit'
        : classification.class === 'rate-limited'
          ? 'usage-limit'
          : coded;
    if (
      outcome === null ||
      (outcome !== 'unauthenticated' &&
        outcome !== 'usage-limit' &&
        recoveryBuilderForRunnerOutcome(outcome) === undefined)
    )
      throw err;
    return { success: false, output: '', error: words, outcome, transportError };
  }
}

export function makeImplementerRetryInvoker(opts: {
  context: ProjectContext;
  kind: RetryOptions['kind'];
  languageContext: LanguageContext;
  sessionId: string;
  phase: Phase;
  steering?: SteeringPort | undefined;
}): (args: RetryInvokeArgs) => Promise<RetryInvokeResult> {
  return async ({
    task,
    lastError,
    attempts,
    projectDir,
    implementer,
    config,
    signal,
    sandboxEnv,
    fileIgnoreProjectDir,
    changeDetection,
    keptAtStart,
    createdByThisTask,
    deliversAnswer,
    continuation,
    recordOutput,
    writeGate,
    seat,
  }) => {
    const imageContext = {
      ...seat.ref,
      config,
    };
    const textHandler = createImplementerTextHandler(
      { bus: seat.ref.bus, phase: opts.phase },
      implementer,
    );
    const onOutput: ImplementerOptions['onOutput'] = (text, outputOpts) => {
      recordOutput?.(text);
      textHandler(text, outputOpts);
    };
    let state = seat.state;
    const absorb = (): number => {
      const absorbed = absorbBuildCorrections({
        ...seat.ref,
        ...imageContext,
        state,
        taskId: task.id,
      });
      state = absorbed.state;
      return absorbed.count;
    };
    const creationOwnership = (): Pick<ImplementerOptions, 'createdByThisTask'> =>
      createdByThisTask === undefined
        ? {}
        : { createdByThisTask: recordedApiCreatedPaths(seat.ref, task, projectDir) };
    const produce = async (attemptSignal: AbortSignal): Promise<SeatAttempt<RetryInvokeResult>> => {
      await settleMidCallDeliveries(seat.ref);
      absorb();
      const call: ImplementerOptions = {
        task,
        ...(opts.steering !== undefined && { steering: opts.steering }),
        projectDir,
        config,
        context: opts.context,
        languageContext: opts.languageContext,
        onOutput,
        sessionId: opts.sessionId,
        phase: opts.phase,
        lineageAttempt: lineageAttemptsOf(state, task) + 1,
        keptAtStart,
        signal: attemptSignal,
        sandboxEnv,
        fileIgnoreProjectDir,
        changeDetection,
        plan: state.plan,
        approveWrite: writeGate?.approveWrite,
      };
      const currentCall = async (followup: boolean): Promise<ImplementerOptions> => {
        const { continuation: correction, images } = await buildCorrectionInput(
          state,
          task,
          imageContext,
          (next) => {
            state = next;
          },
        );
        const guidance =
          followup || deliversAnswer === true ? unfinishedGuidance(state, task) : undefined;
        return {
          ...call,
          images,
          ...((continuation !== undefined ||
            correction !== undefined ||
            guidance !== undefined) && {
            continuation: {
              ...continuation,
              ...correction,
              ...(guidance !== undefined && { guidance }),
            },
          }),
          allowNoChange:
            followup ||
            task.fix !== undefined ||
            deliversAnswer === true ||
            continuation?.kept !== undefined,
          ...creationOwnership(),
        };
      };
      const result = await runWithCorrectionPasses({
        ref: seat.ref,
        first: () =>
          invokeBuild(
            async () =>
              implementer.retry({
                ...(await currentCall(false)),
                error: lastError,
                attempt: attempts,
                kind: opts.kind,
              }),
            attemptSignal,
          ),
        pass: () =>
          invokeBuild(async () => implementer.implement(await currentCall(true)), attemptSignal),
        absorb,
        signal: attemptSignal,
        application: {
          wctx: seat.ref,
          state: () => state,
          task,
          workspacePath: projectDir,
        },
      });
      const value = { ...result, runner: config.implementer };
      if (writeGate?.approvals.stop !== undefined) return { ok: true, value };
      return implementerSeatAttempt(value, `The ${opts.kind} retry failed`);
    };

    const attempt = await runSeatCall(
      {
        ref: seat.ref,
        state,
        seat: 'build',
        runner: config.implementer,
        config,
        profile: seat.ref.implementerProfile,
        ...(signal !== undefined && { signal }),
        onStateChange: (next) => {
          state = next;
        },
      },
      produce,
    );
    return attempt.value;
  };
}
