import { expect, it, vi } from 'vitest';
import { appendEngineEvent } from '#testing/helpers/session-log.js';
import { mountShowDiffEditor } from '#testing/helpers/show-diff-editor.js';
import { PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';

it('shows the copy targets once in the palette, completes them and explains a retired argument', async () => {
  const fixture = await mountShowDiffEditor({
    editor: 'cursor',
    exitCode: 0,
    fullscreen: true,
    viewport: { cols: 120, rows: 35 },
  });
  const { child, projectDir, sessionId, screen, waitForText } = fixture;
  try {
    appendEngineEvent(
      { projectDir, sessionId },
      { type: 'planner_text', phase: 'planning', ts: 1_000, text: 'A saved planner reply' },
    );
    await waitForText('Describe your feature');
    child.write('/sessions');
    await waitForText('Browse past sessions');
    child.write(PTY_SUBMIT_INPUT);
    await waitForText('Sessions · 1');
    child.write(PTY_SUBMIT_INPUT);
    await waitForText('Ready to apply');
    await waitForText('A saved planner reply');

    const optionNames = () =>
      Array.from(
        screen().matchAll(/^[ │▌]*(message|brief|path|command)[ │]*$/gmu),
        ([, name]) => name,
      );
    child.write('\x10');
    await waitForText('Type a command…');
    child.write('copy');
    await vi.waitFor(() => expect(screen()).toMatch(/▌ \/copy /u));
    await waitForText('[message|command]');
    expect(screen()).toMatch(/\/copy +Copy to clipboard +\[message\|command\]/u);
    child.write(PTY_SUBMIT_INPUT);
    await vi.waitFor(() => expect(optionNames(), screen()).toContain('command'));
    expect.soft(optionNames()).toEqual(['message', 'command']);

    child.write('brief');
    await waitForText('/copy brief');
    child.write(PTY_SUBMIT_INPUT);
    await waitForText('Invalid copy target: brief. Valid: message, command');
    expect(screen()).toContain('/copy brief');
  } finally {
    await fixture.unmount();
  }
});
