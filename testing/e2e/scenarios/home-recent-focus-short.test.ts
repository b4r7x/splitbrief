import { expect, it } from 'vitest';
import { saveSummary } from '../../../src/core/sessions/io.js';
import { makeSession } from '#testing/helpers/factories/session.js';
import { mountShowDiffEditor } from '#testing/helpers/show-diff-editor.js';

const CTRL_R = '\u0012';
const ESC = '\u001b';
const ARROW_DOWN = '\u001b[B';
const SESSION_ROW = 'Inspect the greeting diff';
const OLDER_RUN = 'Export the greeting';
const OLDER_RUN_ID = '2026-10-12-export';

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

it('marks the run that the one-row recent list on a short Home hides', async () => {
  const home = await mountShortHome();
  const rowOf = (feature: string) =>
    home
      .screen()
      .split('\n')
      .find((line) => line.includes(feature))
      ?.trimEnd() ?? '';
  try {
    saveSummary(
      { projectDir: home.projectDir, sessionId: OLDER_RUN_ID },
      makeSession({ id: OLDER_RUN_ID, feature: OLDER_RUN, startedAt: 1 }),
    );
    expect(home.screen()).toContain('ctrl+r recent');

    home.child.write(CTRL_R);
    await home.waitForText('↑↓ select');
    expect(home.screen()).not.toContain(OLDER_RUN);
    expect(rowOf(SESSION_ROW), home.screen()).toMatch(
      /Inspect the greeting diff {2,}\S+ \S+ · ready to apply {2}↓ more$/u,
    );

    home.child.write(ARROW_DOWN);
    await home.waitForText(OLDER_RUN);
    expect(home.screen()).not.toContain(SESSION_ROW);
    expect(rowOf(OLDER_RUN), home.screen()).toMatch(
      /Export the greeting {2,}\S+ ago · stopped {2}↑ more$/u,
    );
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
