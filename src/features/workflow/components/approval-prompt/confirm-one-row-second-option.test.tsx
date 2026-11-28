import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { flushEffects, renderFeature, tick } from '#testing/helpers/ink.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../../lib/terminal/typeahead-grace.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { ApprovalPrompt } from './prompt.js';
import { approvalPromptStore, openApprovalPrompt } from '../../../../stores/prompts/approval.js';
import { overlayStore } from '../../../../stores/ui/overlay.js';
import { composerLiveStore } from '../../../../stores/ui/composer-live.js';
import { terminalSizeStore } from '../../../../stores/ui/terminal-size.js';

const ARROW_DOWN = '\u001b[B';
const PAGE_DOWN = '\u001b[6~';
const PAGE_KEY = /\bpg(?:up|dn)\b/u;
const CUT_BEFORE_THE_LIST_MARK = /…\s+↑↓ more/u;

beforeEach(() => {
  approvalPromptStore.__testReset();
  overlayStore.reset();
  composerLiveStore.reset();
});

afterEach(() => {
  approvalPromptStore.__testReset();
  overlayStore.reset();
  composerLiveStore.reset();
  terminalSizeStore.reset();
});

describe('a one-row confirm panel with its second option selected', () => {
  it('at 80 columns shows whole the page of facts that its page key turns to', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 12, isSmall: true });
    void openApprovalPrompt({
      tier: 'confirm',
      actionClass: 'destructive',
      actionDescription: '.splitbrief/state.json',
      phase: 'implementing',
    });
    const ui = renderFeature(<ApprovalPrompt clampedBoxRows={1} />, { cols: 80, rows: 12 });
    try {
      await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
      ui.stdin.write(ARROW_DOWN);
      await flushEffects();
      ui.stdin.write(PAGE_DOWN);
      await flushEffects();
      const row = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(row).toContain('Confirm with a reason');
      expect(row).toMatch(PAGE_KEY);
      expect(row, `the page is cut in:\n${row}`).not.toMatch(CUT_BEFORE_THE_LIST_MARK);
    } finally {
      ui.unmount();
    }
  });
});
