import XtermHeadless from '@xterm/headless';
import type { PtyProcess } from '../../integration/cli/pty/capability.js';
import { wholeFrames } from './whole-frames.js';

const EXITED = 'The CLI exited before the screen met the condition';

interface Wait {
  readonly check: () => void;
  readonly fail: (reason: string) => void;
}

/**
 * The xterm screen of a pty child. It takes the child's output one whole frame at a time, so
 * `screen` never shows a frame the app has not finished writing, and it flushes a frame the app
 * never closed when the child exits. `onFrame` and `until` run on the write callback of each
 * whole frame, or of the data outside a frame. `until` keeps the `vi.waitFor` contract: it
 * resolves with the value of the first `check` that does not throw.
 */
export function ptyScreen(
  child: Pick<PtyProcess, 'onData' | 'onExit'>,
  viewport: { readonly cols: number; readonly rows: number },
) {
  const terminal = new XtermHeadless.Terminal({
    ...viewport,
    allowProposedApi: true,
    logLevel: 'off',
  });
  const screen = () => {
    const buffer = terminal.buffer.active;
    return Array.from(
      { length: terminal.rows },
      (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? '',
    ).join('\n');
  };
  const frameListeners = new Set<(shown: string) => void>();
  const waits = new Set<Wait>();
  let exited = false;
  const written = () => {
    const shown = screen();
    for (const listener of frameListeners) listener(shown);
    for (const wait of waits) wait.check();
  };
  const { feed, flush } = wholeFrames((data) => terminal.write(data, written));
  const data = child.onData(feed);
  const exit = child.onExit(() => {
    flush();
    terminal.write('', () => {
      exited = true;
      for (const wait of waits) wait.fail(EXITED);
    });
  });
  const until = <T>(check: () => T, { timeout }: { readonly timeout: number }) =>
    new Promise<T>((resolve, reject) => {
      // Made here, so its stack names the caller.
      const failure = new Error();
      const timer = setTimeout(
        () => wait.fail(`The screen did not meet the condition in ${timeout} ms`),
        timeout,
      );
      const wait: Wait = {
        check: () => {
          try {
            const value = check();
            clearTimeout(timer);
            waits.delete(wait);
            resolve(value);
          } catch (error) {
            failure.cause = error;
          }
        },
        fail: (reason) => {
          clearTimeout(timer);
          waits.delete(wait);
          failure.message = `${reason}\n${screen()}`;
          reject(failure);
        },
      };
      waits.add(wait);
      wait.check();
      if (exited && waits.has(wait)) wait.fail(EXITED);
    });
  return {
    terminal,
    screen,
    onFrame: (listener: (shown: string) => void) => {
      frameListeners.add(listener);
    },
    until,
    dispose: () => {
      data.dispose();
      exit.dispose();
      for (const wait of waits) wait.fail('The screen closed before it met the condition');
      terminal.dispose();
    },
  };
}
