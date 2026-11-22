import { createBoundedOutput, type BoundedOutput } from './bounded-output.js';
import { spawnPipe } from './spawn/lifecycle.js';
import { isFatalSignal } from './spawn/fatal.js';
import { error } from '../../utils/error.js';
import { isRecord } from '../../utils/type-guards.js';

export type BoundedProcessResult = Readonly<{
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  outputExceeded: boolean;
}>;

export type BoundedProcessRunner = (options: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string | undefined;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal | undefined;
}) => Promise<BoundedProcessResult>;

function isProcessResult(value: unknown): value is BoundedProcessResult {
  if (!isRecord(value)) return false;
  return (
    typeof value.stdout === 'string' &&
    typeof value.stderr === 'string' &&
    (typeof value.exitCode === 'number' || value.exitCode === null) &&
    (typeof value.signal === 'string' || value.signal === null) &&
    typeof value.timedOut === 'boolean' &&
    typeof value.outputExceeded === 'boolean'
  );
}

export async function runBoundedProcess(
  options: Parameters<BoundedProcessRunner>[0],
): Promise<BoundedProcessResult> {
  if (process.platform === 'win32') {
    throw error('harness-failure', 'CLI conformance requires a tree-reaping platform');
  }
  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), options.timeoutMs);
  timer.unref?.();
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutController.signal])
    : timeoutController.signal;
  const stdout = createBoundedOutput({ maxBytes: options.maxOutputBytes, policy: 'tail' });
  const stderr = createBoundedOutput({ maxBytes: options.maxOutputBytes, policy: 'tail' });
  let outputExceeded = false;
  let outputBytesSeen = 0;
  const collect = (output: BoundedOutput, chunk: string): undefined => {
    outputBytesSeen += Buffer.byteLength(chunk, 'utf8');
    if (outputBytesSeen > options.maxOutputBytes) outputExceeded = true;
    output.append(chunk);
    return undefined;
  };
  const captured = (
    exitCode: number | null,
    processSignal: string | null,
    timedOut: boolean,
  ): BoundedProcessResult => ({
    stdout: stdout.snapshot().text,
    stderr: stderr.snapshot().text,
    exitCode,
    signal: processSignal,
    timedOut,
    outputExceeded,
  });

  try {
    const result = await spawnPipe<BoundedProcessResult>({
      command: options.command,
      args: [...options.args],
      cwd: options.cwd,
      env: { ...options.env },
      detached: true,
      stdin: options.stdin,
      signal,
      outputBudgetBytes: options.maxOutputBytes * 2,
      partialStdoutMaxBytes: options.maxOutputBytes,
      partialStderrMaxBytes: options.maxOutputBytes,
      onStdout: (chunk) => collect(stdout, chunk),
      onStderr: (chunk) => collect(stderr, chunk),
      onClose: (exitCode, processSignal) =>
        captured(exitCode, processSignal, timeoutController.signal.aborted),
    });
    if (!isProcessResult(result)) {
      throw error('harness-failure', 'CLI process runner returned an invalid result');
    }
    return result;
  } catch (cause) {
    if (timeoutController.signal.aborted) return captured(null, null, true);
    if (isFatalSignal(cause) && cause.state === 'output-budget-breach') {
      outputExceeded = true;
      return captured(null, null, false);
    }
    throw cause;
  } finally {
    clearTimeout(timer);
  }
}
