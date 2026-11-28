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

describe('a narrow region where a row for the first fact would cut the warning word', () => {
  afterEach(() => {
    approvalPromptStore.__testReset();
  });

  // The region holds the title with its whole warning word beside the page keys, every option row
  // and spare rows; the facts can page beside the Confirm row, so the panel is not blank.
  it.each([
    {
      actionClass: 'destructive',
      actionDescription: 'delete src/legacy/old-module.ts',
      word: 'Destructive',
      cols: 29,
      region: 7,
    },
    {
      actionClass: 'sensitive_change',
      actionDescription: 'write .github/workflows/release.yml',
      word: 'Change',
      cols: 25,
      region: 8,
    },
  ] as const)(
    'paints the whole warning word, the Confirm row and the Deny row for $actionClass at $cols columns in $region rows',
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
