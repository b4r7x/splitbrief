import { expect, it } from 'vitest';
import { makeImplementerGenerate } from '#testing/helpers/events/implementer.js';
import { mountShowDiffEditor } from '#testing/helpers/show-diff-editor.js';
import { appendEngineEvent } from '#testing/helpers/session-log.js';
import { PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';

it('Help lists ctrl+d once the open run receives its first diff, and ctrl+d then shows that diff', async () => {
  const fixture = await mountShowDiffEditor({
    editor: 'cursor',
    exitCode: 0,
    fullscreen: true,
    viewport: { cols: 160, rows: 45 },
  });
  const { child, screen, waitForText, projectDir, sessionId } = fixture;
  try {
    await waitForText('Describe your feature');
    child.write('/sessions');
    await waitForText('Browse past sessions');
    child.write(PTY_SUBMIT_INPUT);
    await waitForText('Sessions · 1');
    child.write(PTY_SUBMIT_INPUT);
    await waitForText('Ready to apply');
    child.write('\x1f');
    await waitForText('Help · commands & shortcuts');
    child.write('\x1b[F');
    await expect.poll(screen).toMatch(/ctrl\+o\s+Expand or collapse the last folded rows/u);
    expect(screen()).not.toMatch(/Show or hide details|↓ \d+ more/u);

    appendEngineEvent(
      { projectDir, sessionId },
      makeImplementerGenerate({ ts: 100, file: 'first-diff.ts', diff: '+const total = 1;' }),
    );
    await expect.poll(screen, { timeout: 5_000 }).toMatch(/Show or hide details|↓ \d+ more/u);
    child.write('\x1b[F');
    await expect.poll(screen).toMatch(/ctrl\+d\s+Show or hide details/u);

    child.write('\x1b');
    await waitForText('first-diff.ts');
    expect(screen()).not.toContain('const total = 1;');
    child.write('\x04');
    await waitForText('const total = 1;');
  } finally {
    await fixture.unmount();
  }
});
