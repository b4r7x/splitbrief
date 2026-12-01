import { expect, it, vi } from 'vitest';
import { mountShowDiffEditor } from '#testing/helpers/show-diff-editor.js';
import { adjacentRuleRows, ruleRows } from '#testing/helpers/rule-rows.js';

const SHORT = { cols: 60, rows: 18 };

it('draws no two rules on adjacent rows while a graphical editor shows the diff at 60x18', async () => {
  const fixture = await mountShowDiffEditor({
    editor: 'open',
    exitCode: 0,
    fullscreen: true,
    viewport: SHORT,
  });
  const { screen, frames } = fixture;
  // The notice wraps at this width, so the first words stand for it.
  const notice = 'run.patch open in open.';
  try {
    await fixture.openDiff();
    await fixture.waitForText(notice);
    await fixture.waitForRedraw();
    expect(screen()).toContain('Ready to apply');
    fixture.quit();
    await vi.waitFor(() => {
      expect(screen()).toContain('Ready to apply');
      expect(screen()).not.toContain(notice);
    });
    const shown = frames.filter((frame) => frame.includes(notice));
    expect(shown.length).toBeGreaterThan(0);
    for (const frame of frames) {
      const lines = frame.split('\n');
      expect(adjacentRuleRows(lines, SHORT.cols), frame).toEqual([]);
    }
    for (const frame of shown) {
      expect(ruleRows(frame.split('\n'), SHORT.cols).length, frame).toBeGreaterThan(0);
    }
  } finally {
    await fixture.unmount();
  }
});
