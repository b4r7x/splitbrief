import { createBoundedOutput, type BoundedOutputMetadata } from '../bounded-output.js';
import { processError } from '../errors.js';
import { isENOENT } from '../../../utils/errno.js';
import { stripTerminalControls } from '../../../utils/display-text/sanitize.js';
import { createLineBuffer } from '../line-buffer.js';
import { spawnPipe } from './lifecycle.js';
import { isFatalSignal } from './fatal.js';
import { spawnPipeError } from './fatal.js';
import type { SpawnIdleOptions } from './types.js';
import {
  DEFAULT_PROCESS_OUTPUT_MAX_BYTES,
  DEFAULT_PROCESS_STDERR_MAX_BYTES,
  type SpawnPipeFatalSignal,
} from './types.js';

type LineStreamCallback<Args extends unknown[]> =
  | ((...args: Args) => void)
  | ((...args: Args) => SpawnPipeFatalSignal | undefined);

export async function spawnWithStdin(opts: {
  command: string;
  executable?: string | undefined;
  args: readonly string[];
  cwd?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  stdin?: string | undefined;
  onLine: LineStreamCallback<[line: string, isStdinEcho: boolean]>;
  onStderr?: LineStreamCallback<[chunk: string]> | undefined;
  errorDetail?: (() => string | undefined) | undefined;
  notFoundMessage?: string | undefined;
  signal?: AbortSignal | undefined;
  idle?: SpawnIdleOptions | undefined;
}): Promise<{
  text: string;
  stderrOutput: string;
  code: number;
  textMetadata?: BoundedOutputMetadata | undefined;
  stderrMetadata?: BoundedOutputMetadata | undefined;
}> {
  const rawText = createBoundedOutput({
    maxBytes: DEFAULT_PROCESS_OUTPUT_MAX_BYTES,
    policy: 'prefix-tail',
  });
  const stderrOutput = createBoundedOutput({
    maxBytes: DEFAULT_PROCESS_STDERR_MAX_BYTES,
    policy: 'tail',
  });
  const stdin = opts.stdin;
  let stdinLines: Set<string> | undefined;
  let stdoutTailIsStdinEcho = false;
  let onLine: typeof opts.onLine | undefined = opts.onLine;
  const stdoutBuf = createLineBuffer((line) => {
    let isStdinEcho = false;
    if (stdin !== undefined) {
      // The buffer handles LF and CRLF. Recovery also treats bare CR as a line break.
      const lastVisibleLine = line
        .split('\r')
        .findLast((segment) => stripTerminalControls(segment).trim() !== '');
      if (lastVisibleLine !== undefined) {
        stdinLines ??= new Set(stdin.split(/\r?\n/u));
        stdoutTailIsStdinEcho = stdinLines.has(lastVisibleLine);
        isStdinEcho = lastVisibleLine === line && stdoutTailIsStdinEcho;
      }
    }
    const result = onLine?.(line, isStdinEcho);
    return isFatalSignal(result) ? result : undefined;
  });

  const exitFailure = (code: number | null, incompleteStdin = false): Error => {
    const stderrText = stderrOutput.snapshot().text;
    const output = rawText.snapshot().text;
    if (code === 127 && (!incompleteStdin || stderrText.trim() || output.trim())) {
      return processError.notFound(opts.command, opts.notFoundMessage);
    }
    return processError.exitCode({
      command: opts.command,
      code,
      stderr: stderrText,
      output,
      detail: stderrText.trim() ? undefined : opts.errorDetail?.(),
      ...(stdoutTailIsStdinEcho && { stdoutTailIsStdinEcho: true }),
    });
  };

  return spawnPipe({
    command: opts.command,
    executable: opts.executable,
    args: [...opts.args],
    cwd: opts.cwd,
    env: opts.env,
    detached: true,
    stdin,
    signal: opts.signal,
    idle: opts.idle,
    onStdout: (chunk) => {
      rawText.append(chunk);
      const callbackResult = stdoutBuf.push(chunk);
      return isFatalSignal(callbackResult) ? callbackResult : undefined;
    },
    onStderr: (chunk) => {
      stderrOutput.append(chunk);
      const callbackResult = opts.onStderr?.(chunk);
      return isFatalSignal(callbackResult) ? callbackResult : undefined;
    },
    onError: (err) =>
      isENOENT(err) ? processError.notFound(opts.command, opts.notFoundMessage) : null,
    onClose: (code) => {
      const flushResult = stdoutBuf.flush();
      if (isFatalSignal(flushResult)) throw flushResult;
      if (code !== 0) throw exitFailure(code);
      const textSnapshot = rawText.snapshot();
      const stderrSnapshot = stderrOutput.snapshot();
      return {
        text: textSnapshot.text,
        stderrOutput: stderrSnapshot.text,
        code: code ?? 0,
        textMetadata: textSnapshot,
        stderrMetadata: stderrSnapshot,
      };
    },
  }).catch((err: unknown) => {
    // A nonzero exit explains why the child stopped reading, even if it printed nothing.
    if (
      spawnPipeError.isStdinIncomplete(err) &&
      typeof err.data?.code === 'number' &&
      err.data.code !== 0
    ) {
      onLine = undefined;
      stdoutBuf.flush();
      throw exitFailure(err.data.code, true);
    }
    throw err;
  });
}
