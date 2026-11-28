import { expect, it, onTestFinished } from 'vitest';
import { showDiffTerminal } from './show-diff-editor.js';

const START = '\x1b[?2026h';
const END = '\x1b[?2026l';
const ROWS = [
  '⚠ Invalid copy target: brief',
  '╭─────────────╮',
  '│ /copy brief │',
  '╰─────────────╯',
];
const FRAME = `${START}\x1b[2J\x1b[H${ROWS.join('\r\n')}${END}`;
const BLANK = ROWS.map(() => '').join('\n');

function mount() {
  const shown = showDiffTerminal({ cols: 30, rows: ROWS.length });
  onTestFinished(() => shown.terminal.dispose());
  const written = () => new Promise<void>((resolve) => shown.terminal.write('', resolve));
  return { ...shown, written };
}

it('shows a frame the pty hands over in two chunks only once its second chunk arrives', async () => {
  const { screen, frames, feed, written } = mount();
  const cut = FRAME.indexOf('───') + 3;

  feed(FRAME.slice(0, cut));
  await written();
  expect(screen()).toBe(BLANK);

  feed(FRAME.slice(cut));
  await written();
  expect(screen()).toBe(ROWS.join('\n'));
  expect(frames).toEqual([ROWS.join('\n')]);
});

it('shows a frame the app never closed once the harness flushes it', async () => {
  const { screen, feed, flush, written } = mount();

  feed(FRAME.slice(0, -END.length));
  await written();
  expect(screen()).toBe(BLANK);

  flush();
  await written();
  expect(screen()).toBe(ROWS.join('\n'));
});
