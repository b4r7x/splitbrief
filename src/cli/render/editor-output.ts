import { terminalSequences } from '../../lib/terminal/control.js';
import { terminalOutputStore } from '../../stores/ui/terminal-output.js';

export function createEditorOutput(source: NodeJS.WriteStream) {
  let suspended = false;
  let closed = false;
  let keyboardPush: string | undefined;

  const publishKeyboardActive = () => {
    terminalOutputStore.setKeyboardActive(stdout, !suspended && keyboardPush !== undefined);
  };

  const write: typeof source.write = (
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ) => {
    const pop = chunk === terminalSequences.popKittyKeyboard;
    const blocked = suspended || (closed && !pop);
    let written = true;
    if (!blocked) {
      written =
        typeof encodingOrCallback === 'string'
          ? source.write(chunk, encodingOrCallback, callback)
          : source.write(chunk, encodingOrCallback ?? callback);
    }

    // A push during handover is held for resume, when the TUI gets the terminal back.
    if (
      typeof chunk === 'string' &&
      (pop || (!closed && chunk.startsWith('\u001b[>') && chunk.endsWith('u')))
    ) {
      keyboardPush = pop ? undefined : chunk;
      publishKeyboardActive();
    }
    if (blocked) {
      const done = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
      done?.();
    }
    return written;
  };
  const stdout = new Proxy(source, {
    get: (target, key) => {
      if (key === 'write') return write;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  terminalOutputStore.mount(stdout);
  return {
    stdout,
    suspend: () => {
      if (closed) return;
      suspended = true;
      publishKeyboardActive();
    },
    resume: () => {
      if (closed) return;
      suspended = false;
      publishKeyboardActive();
    },
    keyboardPush: () => keyboardPush,
    // Ink's unmount still pops the keyboard mode it pushed. An editor handover pops it itself,
    // so a stream closed while an editor holds the terminal keeps dropping everything.
    close: () => {
      closed = true;
      terminalOutputStore.unmount(stdout);
    },
  };
}
