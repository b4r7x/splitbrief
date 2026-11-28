import { afterEach, describe, expect, it } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { flushEffects, renderFeature, tick } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../../lib/terminal/typeahead-grace.js';
import { approvalPromptStore, openApprovalPrompt } from '../../../../stores/prompts/approval.js';
import { terminalSizeStore } from '../../../../stores/ui/terminal-size.js';
import { ApprovalPrompt } from './prompt.js';

describe('a write approval with one row in a narrow terminal', () => {
  afterEach(() => {
    approvalPromptStore.__testReset();
  });

  // The row cannot hold the warning word beside the option, its page and the page keys that a
  // middle page names, so it paints no Confirm row, as a terminal with no row for the panel.
  it.each([
    { actionClass: 'destructive', cols: 48 },
    { actionClass: 'package_change', cols: 43 },
    { actionClass: 'runner_trust', cols: 42 },
  ] as const)(
    'shows no Confirm row whose warning word is cut, and confirms nothing on y or ⏎, for $actionClass at $cols columns',
    async ({ actionClass, cols }) => {
      resetAllStores();
      terminalSizeStore.__testReset({ cols, rows: 24, isSmall: true });
      let answer: unknown = 'pending';
      void openApprovalPrompt({
        tier: 'confirm',
        actionClass,
        actionDescription: 'write package.json',
        phase: 'implementing',
      }).then((given) => {
        answer = given;
      });
      const ui = renderFeature(<ApprovalPrompt clampedBoxRows={1} />, { cols, rows: 24 });
      await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
      await flushEffects();
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toMatch(/Confirm/u);
      for (const key of ['y', '\r']) {
        ui.stdin.write(key);
        await flushEffects();
      }
      expect(answer, 'no Confirm row is in view, so no key confirms').toBe('pending');
      ui.unmount();
    },
  );
});
