import { expect, it } from 'vitest';
import { mountShowDiffEditor } from '#testing/helpers/show-diff-editor.js';
import { appendEngineEvent } from '../../../src/core/sessions/log/writer.js';
import { PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';

it('review F3: a wheel burst advances two rows when the reopened transcript grows', async () => {
  const fixture = await mountShowDiffEditor({
    editor: 'cursor',
    exitCode: 0,
    fullscreen: true,
    viewport: { cols: 120, rows: 30 },
  });
  const { child, screen, waitForText, projectDir, sessionId } = fixture;
  const append = (start: number, count: number) =>
    appendEngineEvent(
      { projectDir, sessionId },
      {
        type: 'planner_text',
        phase: 'implementing',
        ts: 1_700_000_100_000 + start,
        text: Array.from({ length: count }, (_, i) => `Wheel row ${start + i}`).join('\n'),
      },
    );
  const firstRow = () => Number(screen().match(/Wheel row (\d+)/u)?.[1]);
  const below = () => Number(screen().match(/(\d+) lines below/u)?.[1]);
  try {
    append(1, 60);
    await waitForText('Describe your feature');
    child.write('/sessions');
    await waitForText('Browse past sessions');
    child.write(PTY_SUBMIT_INPUT);
    await waitForText('Sessions · 1');
    child.write(PTY_SUBMIT_INPUT);
    await waitForText('Wheel row 60');
    child.write('\x1b[<64;2;5M'.repeat(2));
    await expect.poll(below).toBe(2);
    const before = firstRow();
    append(61, 20);
    await expect.poll(below, { timeout: 5_000 }).toBeGreaterThan(20);
    expect(firstRow()).toBe(before);
    child.write('\x1b[<65;2;5M'.repeat(2));
    await expect.poll(firstRow).toBe(before + 2);
  } finally {
    await fixture.unmount();
  }
});
