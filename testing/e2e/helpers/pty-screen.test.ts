import { expect, it, onTestFinished, vi } from 'vitest';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { ptyScreen } from './pty-screen.js';

const START = '\x1b[?2026h';
const END = '\x1b[?2026l';
const NOTICE = '⚠ Invalid copy target: brief';
const ROWS = [NOTICE, '╭─────────────╮', '│ /copy brief │', '╰─────────────╯'];
const FRAME = `${START}\x1b[2J\x1b[H${ROWS.join('\r\n')}${END}`;
const SCREEN = ROWS.join('\n');
const BLANK = ROWS.map(() => '').join('\n');
const WAIT = { timeout: 10_000 };
const EXITED = 'The CLI exited before the screen met the condition';
const MISSING = "to contain 'Ready to apply'";

function fakeChild() {
  const data = new Set<(chunk: string) => void>();
  const exit = new Set<(event: PtyExitEvent) => void>();
  return {
    onData: (listener: (chunk: string) => void) => {
      data.add(listener);
      return { dispose: () => data.delete(listener) };
    },
    onExit: (listener: (event: PtyExitEvent) => void) => {
      exit.add(listener);
      return { dispose: () => exit.delete(listener) };
    },
    send: (chunk: string) => {
      for (const listener of data) listener(chunk);
    },
    exit: () => {
      for (const listener of exit) listener({ exitCode: 0 });
    },
  };
}

function mount() {
  const child = fakeChild();
  const shown = ptyScreen(child, { cols: 30, rows: ROWS.length });
  onTestFinished(() => shown.dispose());
  const written = () => new Promise<void>((resolve) => shown.terminal.write('', resolve));
  const showsNotice = () =>
    shown.until(() => {
      expect(shown.screen()).toContain(NOTICE);
      return 'met';
    }, WAIT);
  const showsReady = () =>
    shown.until(() => expect(shown.screen()).toContain('Ready to apply'), WAIT);
  return { child, ...shown, written, showsNotice, showsReady };
}

it('shows a frame the pty hands over in two chunks only once its second chunk arrives', async () => {
  const { child, screen, onFrame, written } = mount();
  const frames: string[] = [];
  onFrame((frame) => frames.push(frame));
  const cut = FRAME.indexOf('───') + 3;

  child.send(FRAME.slice(0, cut));
  await written();
  expect(screen()).toBe(BLANK);

  child.send(FRAME.slice(cut));
  await written();
  expect(screen()).toBe(SCREEN);
  expect(frames).toEqual([SCREEN]);
});

it('shows a frame the app never closed once the child exits, and a wait for it resolves', async () => {
  const { child, screen, showsNotice, written } = mount();
  const met = showsNotice();

  child.send(FRAME.slice(0, -END.length));
  await written();
  expect(screen()).toBe(BLANK);

  child.exit();
  expect(await met).toBe('met');
  expect(screen()).toBe(SCREEN);
});

it('resolves a wait on the write of the frame that meets it, not on a timer', async () => {
  const { child, showsNotice, written } = mount();
  const met = showsNotice();

  child.send(FRAME);
  await written();
  expect(await Promise.race([met, Promise.resolve('still waiting')])).toBe('met');
  expect(await Promise.race([showsNotice(), Promise.resolve('still waiting')])).toBe('met');
});

it('rejects a wait with the screen and its last failure when the child exits first', async () => {
  const { child, showsReady } = mount();
  const shown = showsReady();

  child.send(FRAME);
  child.exit();
  await expect(shown).rejects.toThrow(EXITED);
  await expect(shown).rejects.toThrow(SCREEN);
  await expect(shown).rejects.toHaveProperty('cause.message', expect.stringContaining(MISSING));
  await expect(showsReady()).rejects.toThrow(EXITED);
});

it('rejects a wait that the screen does not meet in its time limit', async () => {
  const { child, showsReady, written } = mount();
  child.send(FRAME);
  await written();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const shown = showsReady();

  vi.advanceTimersByTime(WAIT.timeout);
  await expect(shown).rejects.toThrow(
    `The screen did not meet the condition in ${WAIT.timeout} ms`,
  );
  await expect(shown).rejects.toThrow(SCREEN);
  await expect(shown).rejects.toHaveProperty('cause.message', expect.stringContaining(MISSING));
});

it('rejects a wait that is still open when the screen is disposed', async () => {
  const { showsNotice, dispose } = mount();
  const met = showsNotice();

  dispose();
  await expect(met).rejects.toThrow('The screen closed before it met the condition');
});
