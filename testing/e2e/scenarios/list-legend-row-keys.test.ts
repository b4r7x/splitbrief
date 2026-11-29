import { expect, it, vi } from 'vitest';
import { mountShowDiffEditor } from '#testing/helpers/show-diff-editor.js';
import { PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';

const CTRL_R = '\u0012';

async function mountHome() {
  const home = await mountShowDiffEditor({
    editor: 'cursor',
    exitCode: 0,
    fullscreen: true,
    viewport: { cols: 120, rows: 40 },
  });
  await home.waitForText('Describe your feature');
  return home;
}

type Home = Awaited<ReturnType<typeof mountHome>>;

// The legend row that ends in `last`, without the frame around it.
function legend(home: Home, last: string): string | undefined {
  return home
    .screen()
    .split('\n')
    .find((line) => line.includes(last))
    ?.replace(/[│▌▐]/gu, '')
    .trim();
}

// A legend follows its list one frame later, so the check waits for the frame that settles it.
async function showsLegend(home: Home, last: string, expected: string) {
  await vi.waitFor(() => expect(legend(home, last), home.screen()).toBe(expected));
}

it('names no ↑↓ key above the one recent session, and only esc back once the filter leaves none', async () => {
  const home = await mountHome();
  try {
    home.child.write(CTRL_R);
    await home.waitForText('Inspect the greeting diff');
    await showsLegend(home, 'esc back', '⏎ open · y copy · esc back');

    home.child.write('zzzq');
    await home.waitForText('No matching sessions');
    await showsLegend(home, 'esc back', 'esc back');
  } finally {
    await home.unmount();
  }
});

it('drops ⏎ open from the Sessions legend once the filter leaves no session', async () => {
  const home = await mountHome();
  try {
    home.child.write('/sessions');
    await home.waitForText('/sessions');
    home.child.write(PTY_SUBMIT_INPUT);
    await home.waitForText('Sessions · 1');
    await showsLegend(home, 'esc close', 'type filter · ⏎ open · esc close');

    home.child.write('zzzq');
    await home.waitForText('No matching sessions');
    await showsLegend(home, 'esc close', 'type filter · esc close');
  } finally {
    await home.unmount();
  }
});

it('drops tab fill from the command list when no command matches', async () => {
  const home = await mountHome();
  try {
    home.child.write('/zzzq');
    await home.waitForText('no matching commands');
    await showsLegend(home, 'esc close', '⏎ run · esc close');
  } finally {
    await home.unmount();
  }
});
