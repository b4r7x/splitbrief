import XtermHeadless from '@xterm/headless';
import { expect, it } from 'vitest';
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
  const terminal = new XtermHeadless.Terminal({
    cols: 80,
    rows: 24,
    allowProposedApi: true,
    convertEol: true,
    scrollback: 0,
  });
  try {
    const write = (data: string) => new Promise<void>((done) => terminal.write(data, done));
    const screen = () =>
      Array.from(
        { length: terminal.rows },
        (_, row) => terminal.buffer.active.getLine(row)?.translateToString(true) ?? '',
      ).join('\n');

    await write(TALL_FRAME.join('\n'));
    terminal.resize(80, 7);
    const cut = screen();
    expect(cut).not.toContain('Why are you making this change?');
    expect(cut).not.toContain('Change a package manifest:');
    expect(cut).toContain('Waiting for your answer');

    let resolved = false;
    const wait = waitForShortApprovalReasonFrame(screen).then(() => {
      resolved = true;
    });
    await write('');
    const resolvedOnCut = resolved;
    await write(`\x1b[H\x1b[2J${SHORT_FRAME.join('\n')}`);
    await wait;

    expect(resolvedOnCut, `The wait resolved on xterm's local cut:\n${cut}`).toBe(false);
  } finally {
    terminal.dispose();
  }
});
