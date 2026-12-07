import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { render, useInput } from 'ink';
// Ink exports no flush of the passive effects; its reconciler module holds the one it renders with.
import inkReconciler from '../../node_modules/ink/build/reconciler.js';
import { createElement, Fragment, type ReactElement } from 'react';
import { InputTurns } from '../../src/cli/render/input-turns.js';
import { createFilteredStdin } from '../../src/lib/terminal/filtered-stdin/create.js';
import {
  getActiveFilteredStdin,
  setActiveFilteredStdin,
} from '../../src/lib/terminal/filtered-stdin/active.js';
import type { FilteredStdin, InputHold } from '../../src/lib/terminal/filtered-stdin/types.js';

export interface RenderViewport {
  readonly cols: number;
  readonly rows: number;
}

export const DEFAULT_RENDER_VIEWPORT: RenderViewport = { cols: 100, rows: 24 };

export interface RenderFeatureResult {
  lastFrame: () => string;
  frames: string[];
  unmount: () => void;
  /** Writes the bytes of one terminal read. The production input bridge gives them to the app. */
  stdin: { write: (data: string) => void };
  stdout: NodeJS.WriteStream;
  rerender: (element: ReactElement) => void;
  filtered: FilteredStdin;
  /** The count of turns that the bridge asked for since the mount. */
  turns: () => number;
}

export interface RenderFeatureDependencies {
  readonly render?: typeof render;
  /**
   * False models a terminal that gives no answer to the bracketed paste query of the bridge. By
   * default the terminal answers that it brackets a paste, as tmux and xterm.js do.
   */
  readonly terminalAnswers?: boolean;
  /**
   * False mounts no InputTurns: the bridge gives Ink each input as it reads it, with no wait for
   * the render of the input before it. Only a test that proves a guard against keys that Ink reads
   * in one dispatch sets it.
   */
  readonly inputTurns?: boolean;
}

// The reply of a terminal that has bracketed paste on, to the query that the bridge sends.
const BRACKETED_PASTE_REPLY = '\u001b[?2004;1$y';

// The input of a mounted bridge that the app did not take yet: the open turns, or a lone ESC that
// the bridge holds. flushEffects waits until each one ends.
const pendingInput = new Set<Promise<void>>();

function trackPendingInput(): () => void {
  const pending = Promise.withResolvers<void>();
  pendingInput.add(pending.promise);
  return () => {
    pendingInput.delete(pending.promise);
    pending.resolve();
  };
}

// Capture streams that mirror the replaced library's fakes (EventEmitter +
// Object.assign, never a class). The caller chooses the layout width because Ink's
// root width is options.stdout.columns; the library's fixed 100-column getter is what
// made every renderFeature mount lay out at the wrong width on wider viewports.

function makeCaptureStdout(viewport: RenderViewport) {
  const frames: string[] = [];
  let last: string | undefined;
  const stream = Object.assign(new EventEmitter(), {
    columns: viewport.cols,
    rows: viewport.rows,
    write: (frame: string): boolean => {
      frames.push(frame);
      last = frame;
      stream.emit('frame', frame);
      return true;
    },
  });
  return {
    frames,
    lastFrame: (): string => last ?? '',
    stream,
  };
}

function makeCaptureStderr() {
  const frames: string[] = [];
  return Object.assign(new EventEmitter(), {
    write: (frame: string): boolean => {
      frames.push(frame);
      return true;
    },
  });
}

function makeSourceStdin(): NodeJS.ReadStream {
  // Only bridge the TTY members createFilteredStdin reads. The stream's own read/flow
  // machinery must stay intact: the filter consumes the source via on('data', …), which
  // never fires if read()/resume()/pause() are stubbed out.
  const source = new PassThrough();
  Object.assign(source, {
    isTTY: true,
    isRaw: false,
    setRawMode: (mode: boolean) => {
      Object.assign(source, { isRaw: mode });
      return source;
    },
    ref: () => source,
    unref: () => source,
  });
  return source as unknown as NodeJS.ReadStream;
}

// Runs `fn` with process.stdout.write muted, so the mouse/paste enable/disable
// sequences createFilteredStdin / filtered.disable() write to the real terminal do
// not litter the test output. Restored in a finally even when `fn` throws.
function withMutedStdout<T>(fn: () => T): T {
  const realWrite = process.stdout.write;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    return fn();
  } finally {
    process.stdout.write = realWrite;
  }
}

// The app root always reads keys (src/app/keys.ts and use-ctrl-c-keys.ts give no isActive), so Ink
// reads the bridge while no feature handler is active, and a key that no handler takes is gone.
function RootKeyReader() {
  useInput(() => {});
  return null;
}

function assertViewport(viewport: RenderViewport): void {
  if (
    !Number.isInteger(viewport.cols) ||
    viewport.cols <= 0 ||
    !Number.isInteger(viewport.rows) ||
    viewport.rows <= 0
  ) {
    throw new Error('Render viewport must contain positive integer cols and rows');
  }
}

/**
 * Mounts the element as src/cli/render/stdin.ts and mount.ts mount the app: Ink reads the
 * production input bridge (createFilteredStdin) and InputTurns paces it, so the bridge gives Ink
 * one key at a time, after the app rendered the key before it and ran its effects.
 */
export function renderFeature(
  element: ReactElement,
  viewport: RenderViewport = DEFAULT_RENDER_VIEWPORT,
  dependencies: RenderFeatureDependencies = {},
): RenderFeatureResult {
  assertViewport(viewport);
  const stdout = makeCaptureStdout(viewport);
  // Interop boundary: the capture stream satisfies the TTY members Ink reads.
  const stdoutStream = stdout.stream as unknown as NodeJS.WriteStream;
  const previousActiveFilteredStdin = getActiveFilteredStdin();
  const turns = { open: 0, taken: 0 };
  let endTurns: (() => void) | undefined;
  let endHeldEscape: (() => void) | undefined;
  const giveTurns = () => {
    endTurns?.();
    endTurns = undefined;
  };
  const giveHeldEscape = () => {
    endHeldEscape?.();
    endHeldEscape = undefined;
  };

  const { source, filtered, instance, paced } = withMutedStdout(() => {
    const source = makeSourceStdin();
    // The bridge passes the keys of each read through filterInput. A call outside a read is the end
    // of the hold of the bytes that the bridge held (escape.ts).
    let reading = false;
    source.on('data', () => {
      reading = true;
    });
    const filtered = createFilteredStdin(source, {
      filterInput: (text) => {
        if (!reading) giveHeldEscape();
        return text;
      },
    });
    source.on('data', () => {
      reading = false;
    });
    if (dependencies.terminalAnswers !== false) source.write(Buffer.from(BRACKETED_PASTE_REPLY));
    try {
      setActiveFilteredStdin(filtered);
      // The production turns, counted: the bridge asks one turn for each input it gives on, and
      // one for a row of wheel steps that only write a store.
      const holdInput = (hold: InputHold) => {
        const stop = filtered.holdInput((release) => {
          turns.open += 1;
          turns.taken += 1;
          endTurns ??= trackPendingInput();
          hold(() => {
            turns.open -= 1;
            release();
            // Releasing this turn can start the next one synchronously.
            if (turns.open === 0) giveTurns();
          });
        });
        // An unmount drops the turn that is open: nothing ends it after that.
        return () => {
          stop();
          turns.open = 0;
          giveTurns();
        };
      };
      const paced = (next: ReactElement) =>
        createElement(
          Fragment,
          null,
          next,
          createElement(RootKeyReader),
          dependencies.inputTurns === false ? null : createElement(InputTurns, { holdInput }),
        );
      const instance = (dependencies.render ?? render)(paced(element), {
        stdout: stdoutStream,
        stderr: makeCaptureStderr() as unknown as NodeJS.WriteStream,
        stdin: filtered.stdin,
        debug: true,
        exitOnCtrlC: false,
        patchConsole: false,
      });
      return { source, filtered, instance, paced };
    } catch (error) {
      try {
        filtered.disable();
      } finally {
        setActiveFilteredStdin(previousActiveFilteredStdin);
      }
      throw error;
    }
  });

  let mounted = true;
  return {
    lastFrame: stdout.lastFrame,
    frames: stdout.frames,
    unmount: () => {
      if (!mounted) return;
      mounted = false;
      try {
        withMutedStdout(() => {
          try {
            instance.unmount();
          } finally {
            filtered.disable();
          }
        });
      } finally {
        giveHeldEscape();
        setActiveFilteredStdin(previousActiveFilteredStdin);
      }
    },
    stdin: {
      write: (data: string) => {
        // A user presses a key after the app has run the effects of the frame on screen, whatever
        // caused that frame. A mount with no InputTurns gives keys as they come.
        if (dependencies.inputTurns !== false) inkReconciler.flushPassiveEffects();
        giveHeldEscape();
        source.write(Buffer.from(data, 'utf8'));
        // A read that ends in ESC can begin an escape sequence, so the bridge holds that ESC until
        // the next read or the end of its hold (escape.ts), as it holds the ESC key of a user.
        if (data.endsWith('\u001b') && !filtered.isPasteActive()) {
          endHeldEscape = trackPendingInput();
        }
      },
    },
    stdout: stdoutStream,
    rerender: (next: ReactElement) => instance.rerender(paced(next)),
    filtered,
    turns: () => turns.taken,
  };
}

// React on Node schedules renders and passive effects via setImmediate, and expired
// timers run before the check phase when a starved process wakes, so a timer alone can
// resume the test before Ink has painted or useInput has (re)subscribed, and the next
// stdin.write lands on a stale or absent handler. tick(ms) therefore drains that work
// after its timer, however late the timer fires.
export async function tick(ms = 0): Promise<void> {
  if (ms === 0) {
    return new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
  await flushEffects();
}

// Waits until no mounted bridge holds input and the app has taken the last of it. Then awaiting
// setImmediate turns queues behind pending React work: turn 1 covers the render+commit, turn 2
// the passive-effect flush it schedules, turn 3 is margin.
export async function flushEffects(): Promise<void> {
  while (pendingInput.size > 0) await Promise.all(pendingInput);
  for (let i = 0; i < 3; i++) {
    await tick();
  }
}
