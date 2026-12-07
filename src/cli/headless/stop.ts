import type { SessionRef } from '../../core/types/session-ref.js';
import { continueRunCommand, type HeadlessFlag } from '../../core/recovery/resume-command.js';
import { publicSessionReference } from '../../core/sessions/public-reference.js';
import {
  type TerminationSignal,
  withSignalHandlers,
  SIGNAL_EXIT_CODE,
} from '../../lib/process/signals.js';

/**
 * Runs `work` under the headless stop. The first SIGINT, SIGTERM or SIGHUP aborts the signal
 * `work` gets; work that cannot be cut, such as Apply, ignores it and finishes. The process
 * then exits with the code the shell gives that signal, unless `work` throws.
 * The command can read the code while it writes its result.
 */
export async function withHeadlessStop<T>(
  work: (signal: AbortSignal, stopCode: () => number | undefined) => Promise<T>,
): Promise<{ stopped: boolean; value: T }> {
  const controller = new AbortController();
  let first: TerminationSignal | undefined;
  const stopCode = () => (first === undefined ? undefined : SIGNAL_EXIT_CODE[first]);
  const { value } = await withSignalHandlers(
    (signal) => {
      first ??= signal;
      controller.abort();
    },
    () => work(controller.signal, stopCode),
  );
  const exitCode = stopCode();
  if (exitCode !== undefined) process.exitCode = exitCode;
  return { stopped: exitCode !== undefined, value };
}

/** The stderr line a run stopped by a signal leaves: how to carry it on. */
export function writeRunStopped(ref: SessionRef, mode: HeadlessFlag | undefined): void {
  const reference = publicSessionReference(ref.sessionId);
  process.stderr.write(
    `Run ${reference} stopped. Continue with: ${continueRunCommand(ref, undefined, mode)}\n`,
  );
}
