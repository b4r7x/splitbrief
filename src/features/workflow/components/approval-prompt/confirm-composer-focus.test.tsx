import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { flushEffects, renderFeature, tick } from '#testing/helpers/ink.js';
import { glyph } from '../../../../lib/glyphs.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../../lib/terminal/typeahead-grace.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { ApprovalPrompt } from './prompt.js';
import { approvalPromptStore, openApprovalPrompt } from '../../../../stores/prompts/approval.js';
import { overlayStore } from '../../../../stores/ui/overlay.js';
import { composerLiveStore } from '../../../../stores/ui/composer-live.js';
import { createDraftDocument } from '../../../../core/composer/document.js';
import { terminalSizeStore } from '../../../../stores/ui/terminal-size.js';
import { approvalTitle } from '../../prompt-rows/approval.js';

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

describe('a short confirm panel that leaves the keys in the composer', () => {
  const actions = [
    { actionClass: 'destructive', actionDescription: '.splitbrief/state.json' },
    { actionClass: 'package_change', actionDescription: 'write package.json' },
  ] as const;
  const cases = actions
    .flatMap((action) =>
      [62, 80].flatMap((cols) => [1, 2, 3].map((height) => ({ ...action, cols, height }))),
    )
    // One row at 62 columns leaves no readable page beside Confirm and the warning word of a
    // destructive action, so that panel paints no option row.
    .filter(
      ({ actionClass, cols, height }) =>
        !(actionClass === 'destructive' && cols === 62 && height === 1),
    );

  it.each(cases)(
    '$actionClass at $cols columns in $height rows names the key that leads to its cut facts',
    async ({ actionClass, actionDescription, cols, height }) => {
      terminalSizeStore.__testReset({ cols, rows: 12, isSmall: true });
      composerLiveStore.setDraft(createDraftDocument('keep the old lockfile'));
      void openApprovalPrompt({
        tier: 'confirm',
        actionClass,
        actionDescription,
        phase: 'implementing',
      });
      const ui = renderFeature(<ApprovalPrompt clampedBoxRows={height} focused={false} queues />, {
        cols,
        rows: 12,
      });
      try {
        await flushEffects();
        const frame = stripAnsiStyles(ui.lastFrame() ?? '');
        expect(frame).toContain(approvalTitle(actionClass).split(' ')[0]);
        expect(frame).toMatch(CUT_MARK);
        expect(frame, `no key in:\n${frame}`).toMatch(KEY_TO_THE_FACTS);
      } finally {
        ui.unmount();
      }
    },
  );
});

describe('a short confirm panel in its reason step', () => {
  it.each(
    [62, 80]
      .flatMap((cols) => [1, 2, 3].map((height) => ({ cols, height })))
      // A destructive action in one row at 62 columns paints no option row, as above.
      .filter(({ cols, height }) => !(cols === 62 && height === 1)),
  )(
    'at $cols columns in $height rows names the key that leads to its cut facts before ⏎ confirms',
    async ({ cols, height }) => {
      terminalSizeStore.__testReset({ cols, rows: 12, isSmall: true });
      void openApprovalPrompt({
        tier: 'confirm',
        actionClass: 'destructive',
        actionDescription: '.splitbrief/state.json',
        phase: 'implementing',
      });
      const ui = renderFeature(<ApprovalPrompt clampedBoxRows={height} />, { cols, rows: 12 });
      try {
        await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
        // The first r selects the reason row when it is out of view; the next one opens the step.
        for (const _ of [1, 2]) {
          if (stripAnsiStyles(ui.lastFrame() ?? '').includes(glyph('prompt'))) break;
          ui.stdin.write('r');
          await flushEffects();
        }
        const frame = stripAnsiStyles(ui.lastFrame() ?? '');
        expect(frame).toContain(glyph('prompt'));
        expect(frame).toMatch(CUT_MARK);
        expect(frame, `no key in:\n${frame}`).toMatch(KEY_TO_THE_FACTS);
      } finally {
        ui.unmount();
      }
    },
  );
});
