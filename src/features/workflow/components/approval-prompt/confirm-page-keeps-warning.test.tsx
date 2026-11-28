import { afterEach, describe, expect, it } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { flushEffects, renderFeature, tick } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../../lib/terminal/typeahead-grace.js';
import { approvalPromptStore, openApprovalPrompt } from '../../../../stores/prompts/approval.js';
import { terminalSizeStore } from '../../../../stores/ui/terminal-size.js';
import { ApprovalPrompt } from './prompt.js';

const WARNING = 'Destructive action:';
const PAGE_UP = '\x1b[5~';

describe('a destructive write approval at 38 columns, where its label takes two rows', () => {
  afterEach(() => {
    approvalPromptStore.__testReset();
  });

  it.each([
    { step: 'the choose step', keys: [] },
    { step: 'the reason step', keys: ['r'] },
  ])(
    'keeps its warning on screen after pgup turns to the page of the label in $step',
    async ({ keys }) => {
      resetAllStores();
      terminalSizeStore.__testReset({ cols: 38, rows: 24, isSmall: true });
      void openApprovalPrompt({
        tier: 'confirm',
        actionClass: 'destructive',
        actionDescription: 'write package.json',
        phase: 'implementing',
      });
      const ui = renderFeature(<ApprovalPrompt clampedBoxRows={7} />, { cols: 38, rows: 24 });
      const frame = () => stripAnsiStyles(ui.lastFrame() ?? '');
      await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
      for (const key of keys) {
        ui.stdin.write(key);
        await flushEffects();
      }
      expect(frame()).toContain(WARNING);
      expect(frame()).toContain('pgup');

      ui.stdin.write(PAGE_UP);
      await flushEffects();
      expect(frame()).toContain('Write to a protected project');
      expect(frame(), '⏎ confirms here, so the warning must be on screen').toContain(WARNING);
      ui.unmount();
    },
  );
});
