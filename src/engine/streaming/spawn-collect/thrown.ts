import { processError } from '../../../lib/process/errors.js';
import { spawnPipeError } from '../../../lib/process/spawn/fatal.js';
import { error } from '../../../utils/error.js';
import { toErrorMessage } from '../../../utils/format/errors.js';
import { isRecord } from '../../../utils/type-guards.js';
import {
  runnerCallErrorFromUnknown,
  runnerCallIdleTimeoutError,
  RUNNER_CALL_STOPPED_ERROR,
} from '../../calls/status.js';
import { stdinPromptTransportError } from '../../calls/prompt-transport.js';
import {
  thrownSeatDiagnostic,
  thrownSeatFailure,
} from '../../implementers/pipeline/call-result.js';
import { customRunnerToolInputStateLimitError } from '../../runners/custom/tool-input-redaction.js';
import { classifySeatFailure, seatFailureRank } from '../../runners/seat-failure/classify.js';
import { spawnCollectError } from './cancellation.js';
import { flushStderr, flushStdout, toolInputCapacityExceeded } from './redacted-stream.js';
import type { CollectCall, CollectResult } from './types.js';

/**
 * The outcome of a call whose spawn threw: the result of a call that its tool-call limit stopped,
 * or the terminal record and the error that the caller gets.
 */
export function thrownCollectResult(call: CollectCall, err: unknown): CollectResult {
  const { stream, recorder, cancellation, credentialValues, redactCredential } = call;
  if (call.limitSignal.aborted) {
    flushStdout(stream);
    flushStderr(stream);
    const parsedFailure = call.parsedRecorder.failure;
    const result =
      parsedFailure === undefined
        ? recorder.finalResult()
        : recorder.finishFailed({ status: 'failed', error: parsedFailure });
    return { ...result, sessionId: call.parsedRecorder.sessionId };
  }
  if (toolInputCapacityExceeded(stream)) {
    flushStderr(stream);
    const stateLimitError = customRunnerToolInputStateLimitError();
    const parsedFailure = call.parsedRecorder.failure;
    if (parsedFailure !== undefined) {
      recorder.finishFailed({ status: 'failed', error: parsedFailure });
    } else {
      recorder.finishFailed({
        status: 'failed',
        error: runnerCallErrorFromUnknown(
          stateLimitError,
          'custom-runner-tool-input-state-limit',
          credentialValues,
        ),
        partial: false,
      });
    }
    throw stateLimitError;
  }
  flushStdout(stream);
  const stderrRefusal = flushStderr(stream);
  const cancellationSource = cancellation.source();
  if (spawnPipeError.isStdinIncomplete(err) && cancellationSource === 'none') {
    const failure = stdinPromptTransportError(stream.state.stderrPrefix, err);
    recorder.finishFailed({
      status: 'failed',
      error: failure.data.error,
    });
    throw failure;
  }
  let redactedError = redactThrownError(err, redactCredential);
  const parsedFailure = call.parsedRecorder.failure;
  const parsedRank =
    parsedFailure === undefined
      ? 0
      : seatFailureRank(classifySeatFailure({ ...parsedFailure, source: 'result-error' }));
  if (
    cancellationSource === 'none' &&
    processError.isExitCode(redactedError) &&
    redactedError.data.code !== null &&
    redactedError.data.code !== 0
  ) {
    const stderrRank = seatFailureRank(thrownSeatDiagnostic(redactedError).classification);
    const retainedRank =
      stderrRefusal === undefined
        ? 0
        : seatFailureRank(classifySeatFailure({ message: stderrRefusal, source: 'stderr' }));
    if (stderrRefusal !== undefined && retainedRank > Math.max(stderrRank, parsedRank)) {
      redactedError = processError.exitCode({ ...redactedError.data, stderr: stderrRefusal });
    } else if (parsedFailure !== undefined && parsedRank > 0 && parsedRank >= stderrRank) {
      redactedError = spawnCollectError.redacted({
        kind: redactedError.kind,
        message: redactedError.message,
        data: { ...redactedError.data, error: parsedFailure },
      });
    }
  }
  if (parsedFailure !== undefined && !recorder.hasTerminal()) {
    const processRank =
      cancellationSource === 'none' && processError.isExitCode(redactedError)
        ? seatFailureRank(thrownSeatFailure(redactedError).classification)
        : 0;
    if (parsedRank >= processRank) {
      recorder.finishFailed({ status: 'failed', error: parsedFailure });
    }
  }
  if (!recorder.hasTerminal()) {
    if (cancellationSource === 'timeout') {
      const timeoutError = processError.timeout({
        command: redactCredential(call.command),
        label: 'Custom runner',
        timeoutMs: call.timeoutMs ?? 0,
        output: '',
      });
      recorder.finishFailed({
        status: 'timeout',
        error: runnerCallErrorFromUnknown(timeoutError, 'runner_timeout', credentialValues),
      });
      throw timeoutError;
    }
    if (processError.isIdleTimeout(redactedError)) {
      recorder.finishFailed({
        status: 'failed',
        error: runnerCallIdleTimeoutError(redactedError, credentialValues),
      });
    } else {
      const interrupted = cancellationSource === 'external';
      if (interrupted && call.openTools !== undefined) {
        recorder.recoverOpenToolInputs(call.openTools);
      }
      recorder.finishFailed(
        interrupted
          ? { status: 'aborted', error: RUNNER_CALL_STOPPED_ERROR }
          : {
              status: 'failed',
              error: runnerCallErrorFromUnknown(
                redactedError,
                'runner_process_error',
                credentialValues,
              ),
            },
      );
    }
  }
  // The redaction rewrap above erases the `AbortError` identity the caller aborted with, so
  // every upstream classifier would read a user stop as a runner failure. Re-issue the abort
  // under the code they match on, keeping the redacted message.
  if (cancellation.source() === 'external') {
    throw error('operation-aborted', redactCredential(toErrorMessage(redactedError)));
  }
  throw redactedError;
}

function redactThrownError(err: unknown, redactCredential: (value: string) => string): Error {
  const kind = isRecord(err) && typeof err.kind === 'string' ? err.kind : 'runner_process_error';
  const data =
    isRecord(err) && 'data' in err ? redactErrorValue(err.data, redactCredential) : undefined;
  const message = redactCredential(toErrorMessage(err));
  return spawnCollectError.redacted({ kind, message, ...(data === undefined ? {} : { data }) });
}

function redactErrorValue(
  value: unknown,
  redactCredential: (value: string) => string,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (typeof value === 'string') return redactCredential(value);
  if (Array.isArray(value))
    return value.map((item) => redactErrorValue(item, redactCredential, seen));
  if (!isRecord(value)) return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  const redacted: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    redacted[redactCredential(key)] = redactErrorValue(item, redactCredential, seen);
  }
  return redacted;
}
