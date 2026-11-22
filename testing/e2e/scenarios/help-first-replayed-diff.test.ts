import { expect, it } from 'vitest';
import { makeImplementerGenerate } from '#testing/helpers/events/implementer.js';
import { mountShowDiffEditor } from '#testing/helpers/show-diff-editor.js';
import { appendEngineEvent } from '../../../src/core/sessions/log/writer.js';
import { PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';

it('review F1: Help shows the details shortcut when the open run receives a diff', async () => {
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
    await waitForText('Expand or collapse the last folded rows');
    expect(screen()).not.toContain('Show or hide details');

    appendEngineEvent(
      { projectDir, sessionId },
      makeImplementerGenerate({ ts: 100, file: 'first-diff.ts', diff: '+const total = 1;' }),
    );
    await expect.poll(screen, { timeout: 5_000 }).toMatch(/ctrl\+d\s+Show or hide details/u);
  } finally {
    await fixture.unmount();
  }
});
