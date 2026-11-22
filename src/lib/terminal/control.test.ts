import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { enableDebugLog, loggedDiagnostics } from '#testing/helpers/debug-log.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { resetLoggerForTests } from '../logger.js';
import {
  installTerminalOutputErrorGuard,
  isBrokenOutputError,
  restoreTerminalControl,
  setTerminalInputModes,
  terminalSequences,
  waitForStdoutWrite,
  writeTerminalSequence,
} from './control.js';

type WriteCallback = (err?: Error | null) => void;

let originalWrite: typeof process.stdout.write;

function callbackFromWriteArgs(
  encodingOrCallback: BufferEncoding | WriteCallback | undefined,
  callback: WriteCallback | undefined,
): WriteCallback | undefined {
  return typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
}

function createEpipeError(): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error('write EPIPE');
  err.code = 'EPIPE';
  return err;
}

function makeFakeStdin() {
  const stdin = new PassThrough();
  const rawModes: boolean[] = [];
  Object.assign(stdin, {
    isTTY: true,
    setRawMode: (mode: boolean) => {
      rawModes.push(mode);
      return stdin;
    },
  });
  return { stdin: stdin as unknown as typeof process.stdin, rawModes };
}

describe('terminal control', () => {
  beforeEach(() => {
    originalWrite = process.stdout.write.bind(process.stdout);
  });

  afterEach(() => {
    process.stdout.write = originalWrite;
  });

  it('routes dependency cursor restoration to stdout and keeps diagnostics on stderr', () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const originalStderr = process.stderr.write;
    process.stdout.write = ((chunk: string) => {
      stdout.push(chunk);
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string) => {
      stderr.push(chunk);
      return true;
    }) as typeof process.stderr.write;
    try {
      installTerminalOutputErrorGuard();
      process.stderr.write(terminalSequences.showCursor);
      process.stderr.write('A diagnostic\n');
      expect(stdout).toEqual([terminalSequences.showCursor]);
      expect(stderr).toEqual(['A diagnostic\n']);
    } finally {
      process.stderr.write = originalStderr;
    }
  });

  it('writes terminal input mode enable and disable sequences', () => {
    const written: string[] = [];
    process.stdout.write = ((chunk: string) => {
      written.push(chunk);
      return true;
    }) as typeof process.stdout.write;

    setTerminalInputModes('enable');
    setTerminalInputModes('disable');

    expect(written).toEqual([
      terminalSequences.enableButtonEventMouse,
      terminalSequences.enableSgrMouse,
      terminalSequences.enableBracketedPaste,
      terminalSequences.disableMouseTracking,
      terminalSequences.disableButtonEventMouse,
      terminalSequences.disableAnyMotionMouse,
      terminalSequences.disableSgrMouse,
      terminalSequences.disableBracketedPaste,
    ]);
  });

  it('enables any-motion tracking when hover is requested', () => {
    const written: string[] = [];
    process.stdout.write = ((chunk: string) => {
      written.push(chunk);
      return true;
    }) as typeof process.stdout.write;

    setTerminalInputModes('enable', { mouse: true, hover: true });

    expect(written).toEqual([
      terminalSequences.enableAnyMotionMouse,
      terminalSequences.enableSgrMouse,
      terminalSequences.enableBracketedPaste,
    ]);
  });

  it('can enable and disable bracketed paste without mouse tracking', () => {
    const written: string[] = [];
    process.stdout.write = ((chunk: string) => {
      written.push(chunk);
      return true;
    }) as typeof process.stdout.write;

    setTerminalInputModes('enable', { mouse: false });
    setTerminalInputModes('disable', { mouse: false });

    expect(written).toEqual([
      terminalSequences.enableBracketedPaste,
      terminalSequences.disableBracketedPaste,
    ]);
  });

  it('restores the main screen, the cursor and the raw mode', () => {
    const written: string[] = [];
    process.stdout.write = ((chunk: string) => {
      written.push(chunk);
      return true;
    }) as typeof process.stdout.write;
    const { stdin, rawModes } = makeFakeStdin();
    const input = vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin);

    try {
      restoreTerminalControl({ fullscreen: true });
    } finally {
      input.mockRestore();
    }

    expect(written).toEqual([terminalSequences.exitAltBuffer, terminalSequences.showCursor]);
    expect(rawModes).toEqual([false]);
  });

  it('ignores synchronous broken-pipe writes', () => {
    const err = createEpipeError();
    process.stdout.write = (() => {
      throw err;
    }) as typeof process.stdout.write;

    expect(() => writeTerminalSequence(terminalSequences.showCursor)).not.toThrow();
    expect(isBrokenOutputError(err)).toBe(true);
  });

  it('guards asynchronous broken-pipe error events', () => {
    const err = createEpipeError();
    process.stdout.write = ((
      _chunk: string,
      encodingOrCallback?: BufferEncoding | WriteCallback,
      callback?: WriteCallback,
    ) => {
      callbackFromWriteArgs(encodingOrCallback, callback)?.(err);
      return false;
    }) as typeof process.stdout.write;

    writeTerminalSequence(terminalSequences.showCursor);

    expect(() => process.stdout.emit('error', err)).not.toThrow();
  });

  it('warns instead of crashing when the async write callback reports a non-pipe error', () => {
    const fatal: NodeJS.ErrnoException = new Error('write ENOSPC');
    fatal.code = 'ENOSPC';
    const logDir = createTempDir('terminal-control-log-');
    enableDebugLog(logDir);
    const stderr: string[] = [];
    const originalStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => {
      stderr.push(chunk);
      return true;
    }) as typeof process.stderr.write;
    process.stdout.write = ((
      _chunk: string,
      encodingOrCallback?: BufferEncoding | WriteCallback,
      callback?: WriteCallback,
    ) => {
      callbackFromWriteArgs(encodingOrCallback, callback)?.(fatal);
      return false;
    }) as typeof process.stdout.write;

    try {
      expect(() => writeTerminalSequence(terminalSequences.showCursor)).not.toThrow();
      expect(stderr).toEqual([]);
      expect(loggedDiagnostics(logDir)).toEqual(['Could not write to the terminal: write ENOSPC']);
    } finally {
      process.stderr.write = originalStderrWrite;
      resetLoggerForTests();
      cleanupTempDir(logDir);
    }
  });

  it('swallows broken-pipe error events on both stdout and stderr', () => {
    installTerminalOutputErrorGuard();
    const epipe = createEpipeError();

    expect(() => process.stdout.emit('error', epipe)).not.toThrow();
    expect(() => process.stderr.emit('error', epipe)).not.toThrow();
  });

  it('re-raises non-broken-pipe stderr error events', () => {
    installTerminalOutputErrorGuard();
    const fatal: NodeJS.ErrnoException = new Error('write ENOSPC');
    fatal.code = 'ENOSPC';

    expect(() => process.stderr.emit('error', fatal)).toThrow('write ENOSPC');
  });
});

it('skips an opening write if cancellation already arrived', async () => {
  const signal = AbortSignal.abort(new Error('stop before write'));
  const write = vi.fn((complete: () => void) => complete());

  await expect(waitForStdoutWrite(write, signal)).rejects.toBe(signal.reason);
  expect(write).not.toHaveBeenCalled();
});

it('interrupts a write without waiting for the stdout callback', async () => {
  const controller = new AbortController();
  const completed = Promise.withResolvers<() => void>();
  const write = waitForStdoutWrite((complete) => {
    completed.resolve(complete);
  }, controller.signal);
  const result = write.then(
    () => 'written',
    (cause: unknown) => cause,
  );
  const release = await completed.promise;
  controller.abort(new Error('stop while writing'));
  const beforeRelease = await Promise.race([result, nextTurn('waiting')]);
  release();
  await result;

  expect(beforeRelease).toBe(controller.signal.reason);
});
