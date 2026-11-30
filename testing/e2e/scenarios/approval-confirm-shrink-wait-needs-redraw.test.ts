import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { expect, it } from 'vitest';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { ptyScreen } from '../helpers/pty-screen.js';
import { waitForShortApprovalReasonFrame } from '../helpers/short-approval-reason-frame.js';

const DIVIDER = '──────────────────────────────── 24 lines above ────────────────────────────────';
const FOOTER = [
  '────────────────────────────────────────────────────────────────────────────────',
  '',
  ' ╭────────────────────────────────────────────────────────────────────────────╮',
  ' │ › Message BUILD on T001 · read when its call ends…                         │',
  ' ╰────────────────────────────────────────────────────────────────────────────╯',
  ' ○ Waiting for your answer · Build 0/1',
];
const TALL_FRAME = [
  ' ● Plan → ● Build → ○ Review           PLAN shell · BUILD agent · REVIEW = PLAN',
  DIVIDER,
  ' ◉ T001 Add a greeting helper  src/greet.ts (create) · +1 file',
  '   Agent · Fixture',
  '',
  '   src/greet.ts · src/marker.ts · package.json  +5 -0  ctrl+d',
  ' ┏━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┓',
  ' ┃ Change a package manifest:                                                 ┃',
  ' ┃                                                                            ┃',
  ' ┃ package manifest write                                                     ┃',
  ' ┃ write package.json                                                         ┃',
  ' ┃                                                                            ┃',
  ' ┃ Why are you making this change?                                            ┃',
  ' ┃ › ok▌                                                                      ┃',
  ' ┃ leave empty to record no reason                                            ┃',
  ' ┃                                                                            ┃',
  ' ┃ ⏎ confirm · esc deny                                                       ┃',
  ' ┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛',
  ...FOOTER,
];
const SHORT_FRAME = [DIVIDER, ...FOOTER];

it('waits for the app redraw after xterm crops the approval reason step', async () => {
  const events = new EventEmitter<{ data: [string]; exit: [PtyExitEvent] }>();
  const child = {
    onData: (listener: (chunk: string) => void) => {
      events.on('data', listener);
      return { dispose: () => events.off('data', listener) };
    },
    onExit: (listener: (event: PtyExitEvent) => void) => {
      events.on('exit', listener);
      return { dispose: () => events.off('exit', listener) };
    },
  };
  const display = ptyScreen(child, { cols: 80, rows: 24 });
  const { screen } = display;
  let written = Promise.withResolvers<void>();
  display.onFrame(() => written.resolve());
  const write = async (data: string) => {
    events.emit('data', `\x1b[?2026h${data}\x1b[?2026l`);
    await written.promise;
    written = Promise.withResolvers<void>();
  };
  try {
    await write(TALL_FRAME.join('\r\n'));
    display.terminal.resize(80, 7);
    const cut = screen();
    expect(cut).not.toContain('Why are you making this change?');
    expect(cut).not.toContain('Change a package manifest:');
    expect(cut).toContain('Waiting for your answer');

    let resolved = false;
    const wait = waitForShortApprovalReasonFrame(screen).then(() => {
      resolved = true;
    });
    await setImmediate();
    const resolvedOnCut = resolved;
    await write(`\x1b[H\x1b[2J${SHORT_FRAME.join('\r\n')}`);
    await wait;

    expect(resolvedOnCut, `The wait resolved on xterm's local cut:\n${cut}`).toBe(false);
  } finally {
    display.dispose();
  }
});
