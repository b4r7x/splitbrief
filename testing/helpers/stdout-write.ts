import { vi } from 'vitest';

type StdoutWriteArgs = Parameters<typeof process.stdout.write>;

export type StdoutWrite = (
  chunk: StdoutWriteArgs[0],
  encodingOrCallback?: StdoutWriteArgs[1] | StdoutWriteArgs[2],
  callback?: StdoutWriteArgs[2],
) => boolean;

export function mockStdoutWrite(capture?: (chunk: string) => void) {
  return vi
    .spyOn(process.stdout, 'write')
    .mockImplementation((chunk, encodingOrCallback, callback) => {
      capture?.(String(chunk));
      const complete = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
      complete?.();
      return true;
    });
}
