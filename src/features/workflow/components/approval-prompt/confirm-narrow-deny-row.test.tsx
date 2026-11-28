import { afterEach, describe, expect, it } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { flushEffects, renderFeature, tick } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../../lib/terminal/typeahead-grace.js';
import { approvalPromptStore, openApprovalPrompt } from '../../../../stores/prompts/approval.js';
import { terminalSizeStore } from '../../../../stores/ui/terminal-size.js';
import { ApprovalPrompt } from './prompt.js';

const CONFIRM_ROW = /(?<!\p{L})Confirm(?! with)(?!\p{L})/u;
const DENY_ROW = /x {2}Deny/u;

describe('a write approval in a narrow region that holds the title and every option row', () => {
  afterEach(() => {
    approvalPromptStore.__testReset();
  });

  // The region holds the title with its whole warning word and the page mark, the Confirm row, the
  // reason row and the Deny row, so the choose step paints Deny instead of blank rows.
  it.each([
    {
      actionClass: 'package_change',
      actionDescription: 'write package.json',
      word: 'Change',
      cols: 26,
      region: 6,
    },
    {
      actionClass: 'destructive',
      actionDescription: 'delete src/legacy/old-module.ts',
      word: 'Destructive',
      cols: 33,
      region: 4,
    },
  ] as const)(
    'paints the Deny row with the whole warning word and the Confirm row for $actionClass at $cols columns in $region rows',
    async ({ actionClass, actionDescription, word, cols, region }) => {
      resetAllStores();
      terminalSizeStore.__testReset({ cols, rows: 24, isSmall: true });
      void openApprovalPrompt({
        tier: 'confirm',
        actionClass,
        actionDescription,
        phase: 'implementing',
      });
      const ui = renderFeature(<ApprovalPrompt clampedBoxRows={region} />, { cols, rows: 24 });
      await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
      await flushEffects();
      const lines = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
      const frame = lines.join('\n');
      expect(
        lines.some((line) => new RegExp(`(?:^[\\s┃│|]*| · )${word}(?!\\p{L})`, 'u').test(line)),
        `the whole warning word "${word}" on the title row or beside the option:\n${frame}`,
      ).toBe(true);
      expect(
        lines.some((line) => CONFIRM_ROW.test(line)),
        `a Confirm row:\n${frame}`,
      ).toBe(true);
      expect(
        lines.some((line) => DENY_ROW.test(line)),
        `a Deny row:\n${frame}`,
      ).toBe(true);
      ui.unmount();
    },
  );
});
