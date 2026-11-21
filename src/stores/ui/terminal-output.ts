import { createStore, storeBase } from '../create.js';

interface TerminalOutput {
  stdout: NodeJS.WriteStream;
  keyboardActive: boolean;
}

const store = createStore<TerminalOutput | null>(null);

function mount(stdout: NodeJS.WriteStream): void {
  store.set({ stdout, keyboardActive: false });
}

function setKeyboardActive(stdout: NodeJS.WriteStream, keyboardActive: boolean): void {
  const active = store.get();
  if (active?.stdout !== stdout || active.keyboardActive === keyboardActive) return;
  store.set({ stdout, keyboardActive });
}

function unmount(stdout: NodeJS.WriteStream): void {
  if (store.get()?.stdout === stdout) store.set(null);
}

export const terminalOutputStore = { ...storeBase(store), mount, setKeyboardActive, unmount };

export function useTerminalKeyboardActive(stdout: NodeJS.WriteStream): boolean {
  return store.use((active) => active?.stdout === stdout && active.keyboardActive);
}
