import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { ApprovalPrompt } from './prompt.js';
import { approvalPromptStore, openApprovalPrompt } from '../../../../stores/prompts/approval.js';
import { overlayStore } from '../../../../stores/ui/overlay.js';
import { composerLiveStore } from '../../../../stores/ui/composer-live.js';
import { createDraftDocument } from '../../../../core/composer/document.js';
import { terminalSizeStore } from '../../../../stores/ui/terminal-size.js';

const CUT_MARK = /…/u;
const KEY_TO_THE_FACTS = /\btab\b|\bpg(?:up|dn)\b/u;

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

// Five rows hold the title, one fact and the three options, so the legend that names tab has no row.
describe('a five-row confirm panel that leaves the keys in the composer', () => {
  it.each([60, 80])('at %i columns names the key that leads to its cut facts', async (cols) => {
    terminalSizeStore.__testReset({ cols, rows: 14, isSmall: true });
    composerLiveStore.setDraft(createDraftDocument('keep the old lockfile'));
    void openApprovalPrompt({
      tier: 'confirm',
      actionClass: 'destructive',
      actionDescription: '.splitbrief/state.json',
      phase: 'implementing',
    });
    const ui = renderFeature(<ApprovalPrompt clampedBoxRows={5} focused={false} queues />, {
      cols,
      rows: 14,
    });
    try {
      await flushEffects();
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toContain('Destructive action:');
      expect(frame, `no cut in:\n${frame}`).toMatch(CUT_MARK);
      expect(frame, `no key in:\n${frame}`).toMatch(KEY_TO_THE_FACTS);
    } finally {
      ui.unmount();
    }
  });
});
