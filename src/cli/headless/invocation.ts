import type { ReadinessReportJson } from '../../core/readiness/json.js';
import { readRunOwner } from '../../core/sessions/run/record-io.js';
import { deriveRunStatus, runReviewStatus } from '../../core/sessions/run/status.js';
import { loadOwnerWorkflowState } from '../../core/state/resume-hydration.js';
import type { SessionRef } from '../../core/types/session-ref.js';
import {
  type HeadlessJsonRecord,
  writeHeadlessJsonRecord,
} from '../../engine/events/public-json.js';
import {
  installTerminalOutputErrorGuard,
  isBrokenOutputError,
  waitForStdoutWrite,
} from '../../lib/terminal/control.js';
import { warnError } from '../../lib/warn.js';
import { isCliError } from '../errors.js';
import { withHeadlessStop } from './stop.js';

type Result = Extract<HeadlessJsonRecord, { type: 'result' }>;

type JsonOpener =
  | { ref: SessionRef; report?: undefined }
  | { ref?: SessionRef | undefined; report: ReadinessReportJson };

type JsonInvocation = Readonly<{
  signal: AbortSignal;
  open: (opener: JsonOpener) => Promise<void>;
}>;

function resultStatus(ref: SessionRef): Pick<Result, 'status' | 'reviewStatus'> {
  try {
    const hydrated = loadOwnerWorkflowState(ref);
    const liveness = readRunOwner(ref) === undefined ? 'not-alive' : 'alive';
    if (hydrated.kind !== 'loaded') {
      return liveness === 'alive' ? { status: { kind: 'running' } } : {};
    }
    const { state } = hydrated;
    const status = deriveRunStatus({ state, liveness, reviewNone: false });
    return {
      status: status.kind === 'open' ? { kind: 'open' } : status,
      reviewStatus: runReviewStatus(state),
    };
  } catch (cause) {
    warnError('Could not read the saved run status', cause);
    return {};
  }
}

export async function withJsonInvocation(
  enabled: boolean,
  work: (invocation?: JsonInvocation) => Promise<void>,
  savedRef?: SessionRef,
): Promise<void> {
  if (!enabled) return work();
  installTerminalOutputErrorGuard();
  let interruptedOutputExit: number | undefined;
  await withHeadlessStop(async (signal, stopCode) => {
    let ref: SessionRef | undefined;
    const write = (record: HeadlessJsonRecord, tryAfterAbort = false) =>
      waitForStdoutWrite(
        (complete) => writeHeadlessJsonRecord(record, process.stdout, {}, complete),
        signal,
        tryAfterAbort,
      );
    const open: JsonInvocation['open'] = async ({ ref: target, report }) => {
      await write(
        report === undefined
          ? { type: 'session', sessionId: target.sessionId }
          : { type: 'readiness_report', sessionId: target?.sessionId, report },
      );
      ref = target;
    };
    let failure: { cause: unknown; exitCode: number } | undefined;
    try {
      if (savedRef !== undefined) {
        await open({ ref: savedRef });
        signal.throwIfAborted();
      }
      await work({ signal, open });
    } catch (cause) {
      if (!signal.aborted || cause !== signal.reason) {
        failure = { cause, exitCode: isCliError(cause) ? cause.exitCode : 1 };
      }
    }
    if (ref !== undefined) {
      const stopped = stopCode();
      try {
        await write(
          {
            type: 'result',
            sessionId: ref.sessionId,
            outcome:
              failure !== undefined ? 'error' : stopped !== undefined ? 'stopped' : 'success',
            exitCode: failure?.exitCode ?? stopped ?? 0,
            ...resultStatus(ref),
          },
          true,
        );
      } catch (cause) {
        if ((!signal.aborted || cause !== signal.reason) && !isBrokenOutputError(cause)) {
          throw cause;
        }
      }
    }
    if (signal.aborted && process.stdout.writableLength > 0) {
      interruptedOutputExit = stopCode();
      return;
    }
    if (failure !== undefined) throw failure.cause;
  });
  // An outstanding stdout write keeps Node alive even after the invocation returns.
  if (interruptedOutputExit !== undefined) process.exit(interruptedOutputExit);
}
