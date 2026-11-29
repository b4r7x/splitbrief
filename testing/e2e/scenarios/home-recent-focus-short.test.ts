import { expect, it } from 'vitest';
import { mountShowDiffEditor } from '#testing/helpers/show-diff-editor.js';

const CTRL_R = '\u0012';
const ESC = '\u001b';
const SESSION_ROW = 'Inspect the greeting diff';

async function mountShortHome() {
  const home = await mountShowDiffEditor({
    editor: 'cursor',
    exitCode: 0,
    fullscreen: true,
    viewport: { cols: 80, rows: 16 },
  });
  await home.waitForText('Describe your feature');
  await home.waitForText('ctrl+p commands');
  return home;
}

// A Home with no room to list the run does not have to offer ctrl+r; one that offers it must
// show the run it opens, and give the composer back on esc.

it('shows the run that ctrl+r opens on a short Home', async () => {
  const home = await mountShortHome();
  try {
    if (!home.screen().includes('ctrl+r recent')) return;
    expect(home.screen()).not.toContain(SESSION_ROW);

    home.child.write(CTRL_R);
    await home.waitForText('esc back');
    await home.waitForText(SESSION_ROW);
    expect(home.screen()).toContain('⏎ open · y copy · esc back');
  } finally {
    await home.unmount();
  }
});

it('leaves the recent sessions that ctrl+r opens on a short Home on esc', async () => {
  const home = await mountShortHome();
  try {
    if (!home.screen().includes('ctrl+r recent')) return;

    home.child.write(CTRL_R);
    await home.waitForText('esc back');
    home.child.write(ESC);
    await home.waitForText('ctrl+p commands');
    expect(home.screen()).not.toContain('esc back');
  } finally {
    await home.unmount();
  }
});
