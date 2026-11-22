import { planningMutationError } from '../../planners/mutation-error.js';
import type { TaskId } from '../../../core/schemas/task.js';
import { seatAxisWords } from '../../../core/runners/effort-channel.js';
import type { RunnerCallContext, RunnerCallError, RunnerCallResult } from '../../calls/types.js';
import { createRunnerCallId } from '../../calls/id.js';
import { RunnerCallErrorSchema } from '../../calls/schema.js';
import {
  runnerOutcome,
  type RunnerFailureOutcomeState,
  type RunnerOutcome,
} from '../../runners/errors.js';
import type { ImplementerOptions } from '../types.js';
import { processError } from '../../../lib/process/errors.js';
import { spawnPipeError } from '../../../lib/process/spawn/fatal.js';
import {
  classifySeatFailure,
  type SeatFailureClassification,
  type SeatFailureSource,
} from '../../runners/seat-failure/classify.js';
import { hasUnrelatedProcessReset } from '../../runners/seat-failure/reset-time.js';
import { isRecord } from '../../../utils/type-guards.js';
import { toErrorMessage } from '../../../utils/format/errors.js';
import { errorHintSummary } from '../../error-hints.js';
import { formattedStreamErrorMessage } from '../../streaming/stream-errors.js';

export const ABORTED_OUTCOME_TEXT = 'Aborted';

export function defaultShouldThrow(err: unknown): boolean {
  return processError.isNotFound(err);
}

function implementerRunnerName(config: ImplementerOptions['config']['implementer']): string {
  switch (config.kind) {
    case 'api':
      return config.provider;
    case 'cli':
      return config.tool;
    case 'shell':
    case 'agent':
      return config.command;
    default: {
      const _exhaustive: never = config;
      return _exhaustive;
    }
  }
}

export function createImplementerCallContext(opts: {
  config: ImplementerOptions['config'];
  backendKind?: RunnerCallContext['backendKind'] | undefined;
  attempt: number;
  taskId: TaskId;
}): RunnerCallContext {
  const implementer = opts.config.implementer;
  const backendKind = opts.backendKind ?? implementer.kind;
  return {
    callId: createRunnerCallId('implementer'),
    role: 'implementer',
    backendKind,
    runnerName: implementerRunnerName(implementer),
    model: implementer.model,
    axes: seatAxisWords(implementer),
    attempt: opts.attempt,
    taskId: opts.taskId,
    // An API call's boundary is recorded by the completion that owns its one
    // HTTP request; a subprocess may make any number of provider requests.
  };
}

function runnerCallStatusMessage(status: Exclude<RunnerCallResult['status'], 'completed'>): string {
  switch (status) {
    case 'failed':
      return 'Implementer call failed';
    case 'truncated':
      return 'Implementer call was truncated';
    case 'aborted':
      return 'Implementer call was aborted';
    case 'timeout':
      return 'Implementer call timed out';
    case 'refused':
      return 'Implementer refused the request';
    case 'unsupported_tool':
      return 'Implementer used an unsupported tool';
    case 'incomplete':
      return 'Implementer call was incomplete';
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

export function failureStateFromCode(code: string): RunnerFailureOutcomeState | null {
  switch (code) {
    case 'runner_call_tool_use_stop':
      return 'tool-use-limit';
    // The tool could not read the prompt SPLITBRIEF sent; every attempt sends it the same way.
    case 'prompt-transport-error':
      return 'implementer-recipe-invalid';
    case 'spawn-not-found':
    case 'incompatible-version':
    case 'unauthenticated':
    case 'usage-limit':
    case 'input-too-large':
    case 'timeout':
    case 'no-progress-cut':
    case 'user-abort':
    case 'signal-exit':
    case 'non-zero-exit':
    case 'protocol-failure':
    case 'output-budget-breach':
    case 'callback-failure':
    case 'no-staged-change':
    case 'platform-limitation':
    case 'implementer-effect-invalid':
    case 'implementer-recipe-invalid':
    case 'implementer-left-isolation':
    case 'checkout-changed':
    case 'runner-timeout-repeated':
    case 'missing-model':
    case 'tool-use-limit':
    case 'runner-check-failed':
      return code;
    default:
      return null;
  }
}

export function runnerCallOutcome(result: RunnerCallResult): RunnerOutcome {
  if (result.status === 'completed') return runnerOutcome.success();

  const stableState = failureStateFromCode(result.error.code);
  if (stableState !== null) return runnerOutcome.failure(stableState);

  // Subscription CLIs report an exhausted quota and a dead login alike as
  // ordinary turn failures (codex: `codex-turn-failed`, claude:
  // `runner_result_error`); the message is the only signal that retrying
  // cannot succeed. The one classifier reads it: an account refusal is a
  // usage-limit, a signed-out account is unauthenticated, and a limit whose
  // reset it names is a usage-limit too.
  const classification = classifySeatFailure({
    message: result.error.message,
    code: result.error.code,
    ...(result.error.status !== undefined && { status: result.error.status }),
    ...(result.error.providerType !== undefined && { providerType: result.error.providerType }),
    source: 'result-error',
  });
  if (classification.class === 'account') {
    return runnerOutcome.failure(
      classification.cause === 'auth' ? 'unauthenticated' : 'usage-limit',
    );
  }
  if (classification.class === 'rate-limited') {
    return runnerOutcome.failure('usage-limit');
  }

  switch (result.status) {
    case 'failed':
    case 'refused':
    case 'incomplete':
      return runnerOutcome.failure('protocol-failure');
    case 'truncated':
      return runnerOutcome.failure('output-budget-breach');
    case 'aborted':
      return runnerOutcome.failure('user-abort');
    case 'timeout':
      return runnerOutcome.failure('timeout');
    case 'unsupported_tool':
      return runnerOutcome.failure('platform-limitation');
    default: {
      const _exhaustive: never = result;
      return _exhaustive;
    }
  }
}

export function runnerCallFailureMessage(
  result: RunnerCallResult,
  signal: AbortSignal | undefined,
): string {
  if (result.status === 'completed') return 'Implementer call completed';
  if (result.status === 'aborted' && signal?.aborted) return ABORTED_OUTCOME_TEXT;
  const message = result.error.message;
  return message.length > 0 ? message : runnerCallStatusMessage(result.status);
}

function errorData(err: unknown): Record<string, unknown> | null {
  if (!isRecord(err)) return null;
  return isRecord(err.data) ? err.data : null;
}

export function errorOutput(err: unknown): string {
  if (isRecord(err) && typeof err.output === 'string') return err.output;
  const data = errorData(err);
  return typeof data?.output === 'string' ? data.output : '';
}

export function typedRunnerCallErrorMessage(err: unknown): string | null {
  const data = errorData(err);
  if (!data) return null;
  const callError = data.error;
  if (!isRecord(callError)) return null;
  return typeof callError.message === 'string' ? callError.message : null;
}

export function typedRunnerCallErrorCode(err: unknown): string | null {
  const callError = errorData(err)?.error;
  if (!isRecord(callError)) return null;
  return typeof callError.code === 'string' ? callError.code : null;
}

export function typedRunnerCallError(err: unknown): RunnerCallError | undefined {
  return RunnerCallErrorSchema.safeParse(errorData(err)?.error).data;
}

/**
 * The runner's own words for a failed call: the typed call error, else the raw
 * detail an API error keeps under its rewritten hint.
 */
export function runnerOwnWords(err: unknown): string | null {
  const detail = errorData(err)?.detail;
  return typedRunnerCallErrorMessage(err) ?? (typeof detail === 'string' ? detail : null);
}

/** A thrown runner error as the seat classifier reads it, with the words a halt quotes. */
export type ThrownSeatFailure = Readonly<{
  words: string;
  code?: string | undefined;
  ignoreReset?: true | undefined;
  classification: SeatFailureClassification;
  source: Extract<SeatFailureSource, 'thrown' | 'stdout-tail'>;
}>;

export function isSeatDown(classification: SeatFailureClassification): boolean {
  return classification.class === 'account' || classification.class === 'rate-limited';
}

export function seatFailureStderr(
  err: unknown,
  source: ThrownSeatFailure['source'],
): string | undefined {
  if (source === 'stdout-tail') return undefined;
  const stderr = processError.isExitCode(err)
    ? err.data.stderr
    : typedRunnerCallError(err)?.processExit?.stderr;
  return stderr?.trim() ? stderr : undefined;
}

/**
 * The one reading of a thrown runner error: the runner's own words, else the
 * error's message, with the HTTP status an API error carries or the status and
 * provider type a failed call's own error carries. A `shell` or
 * `agent` seat that exits non-zero keeps its stdout out of the message, so when
 * those words name neither an account refusal nor a limit, the last line it
 * printed is matched against the halt phrases unless it echoes the prompt.
 * A matching refusal supplies the halt's words and reset. Only that exit is read so:
 * the output a timeout or a cut call keeps is the model's own text.
 */
export function thrownSeatFailure(err: unknown): ThrownSeatFailure {
  if (planningMutationError.isUnexpectedMutations(err)) {
    const input = { code: err.kind, message: err.message, source: 'thrown' as const };
    return {
      words: input.message,
      code: input.code,
      classification: classifySeatFailure(input),
      source: input.source,
    };
  }
  const data = errorData(err);
  const callError = isRecord(data?.error) ? data.error : null;
  const status = callError?.status ?? data?.status ?? data?.statusCode;
  const providerType = callError?.providerType;
  const deliveryCause =
    callError?.code === 'prompt-transport-error' && err instanceof Error ? err.cause : undefined;
  const streamError = formattedStreamErrorMessage(err);
  const words = spawnPipeError.isStdinIncomplete(deliveryCause)
    ? deliveryCause.message
    : (runnerOwnWords(err) ??
      toErrorMessage(streamError === undefined ? err : errorHintSummary(streamError)));
  const ignoreReset =
    processError.isExitCode(err) && hasUnrelatedProcessReset(words, err.data.stderr);
  const classification = classifySeatFailure({
    message: words,
    ...(ignoreReset && { ignoreReset }),
    ...(typeof status === 'number' && { status }),
    ...(typeof providerType === 'string' && { providerType }),
    source: 'thrown',
  });
  const failure = {
    words,
    classification,
    source: 'thrown' as const,
    ...(ignoreReset && { ignoreReset }),
  };
  if (
    isSeatDown(classification) ||
    !processError.isExitCode(err) ||
    err.data.stdoutTailIsStdinEcho
  ) {
    return failure;
  }
  const lastLine = errorOutput(err).trimEnd().split('\n').at(-1)?.trim() ?? '';
  const tail = classifySeatFailure({ message: lastLine, source: 'stdout-tail' });
  return isSeatDown(tail)
    ? { words: lastLine, classification: tail, source: 'stdout-tail' }
    : failure;
}
