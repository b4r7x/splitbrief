import { afterEach, describe, expect, it } from 'vitest';
import { flushEffects, renderFeature, tick } from '#testing/helpers/ink.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import type { TieredApprovalResponse } from '../../../../core/approval/types.js';
import { glyph } from '../../../../lib/glyphs.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../../lib/terminal/typeahead-grace.js';
import { approvalPromptStore, openApprovalPrompt } from '../../../../stores/prompts/approval.js';
import { terminalSizeStore } from '../../../../stores/ui/terminal-size.js';
import { ApprovalPrompt } from './prompt.js';

const ENTER = '\r';
const CONFIRM_ROW = /\by {2}Confirm\b/u;
const PAGE_KEYS = { pgdn: '\u001b[6~', pgup: '\u001b[5~' } as const;
const STATES = [
  {
    actionClass: 'write_out_of_scope',
    actionDescription: 'write src/features/workflow/prompt-rows/confirm-panel.ts',
    fact: 'confirm-panel',
    cols: 28,
    region: 4,
  },
  {
    actionClass: 'package_change',
    actionDescription: 'write package.json',
    fact: 'package.json',
    cols: 28,
    region: 4,
  },
  {
    actionClass: 'destructive',
    actionDescription: 'delete src/legacy/old-module.ts',
    fact: 'old-module',
    cols: 29,
    region: 8,
  },
] as const;

afterEach(() => {
  approvalPromptStore.__testReset();
  terminalSizeStore.reset();
});

type Ui = ReturnType<typeof renderFeature>;
const frameOf = (ui: Ui) => stripAnsiStyles(ui.lastFrame() ?? '');
const inReasonStep = (ui: Ui) =>
  frameOf(ui)
    .split('\n')
    .some((row) => row.trim().startsWith(`${glyph('prompt')} `));

/**
 * Whether the fact is on screen, or the page keys the panel names reach it: each named key is
 * pressed while the panel still names it and still changes.
 */
async function reachesFact(ui: Ui, fact: string): Promise<boolean> {
  for (const key of ['pgdn', 'pgup'] as const) {
    let frame = frameOf(ui);
    while (!frame.includes(fact) && new RegExp(`\\b${key}\\b`, 'u').test(frame)) {
      ui.stdin.write(PAGE_KEYS[key]);
      await flushEffects();
      const next = frameOf(ui);
      if (next === frame) break;
      frame = next;
    }
    if (frame.includes(fact)) return true;
  }
  return false;
}

function openAt(
  state: Omit<(typeof STATES)[number], 'cols'> & { cols: number },
  onAnswer: (answer: TieredApprovalResponse) => void,
): Ui {
  terminalSizeStore.__testReset({ cols: state.cols, rows: 24, isSmall: true });
  void openApprovalPrompt({
    tier: 'confirm',
    actionClass: state.actionClass,
    actionDescription: state.actionDescription,
    phase: 'implementing',
  }).then(onAnswer);
  return renderFeature(<ApprovalPrompt clampedBoxRows={state.region} />, {
    cols: state.cols,
    rows: 24,
  });
}

// The region holds the title and every option row, but no readable page beside Confirm.
describe('a narrow confirm panel that holds the title and every option row', () => {
  it.each(STATES)(
    'confirms $actionClass on ⏎ at $cols columns in $region rows with the file in view or a page key that reaches it',
    async (state) => {
      let answer: TieredApprovalResponse | undefined;
      const ui = openAt(state, (value) => {
        answer = value;
      });
      try {
        await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
        await flushEffects();
        const frame = frameOf(ui);
        const reached = await reachesFact(ui, state.fact);
        ui.stdin.write(ENTER);
        await flushEffects();
        await flushEffects();
        expect(
          { confirms: answer?.decision === 'confirm', reached },
          `⏎ must confirm, and only with "${state.fact}" in view or one named page key away:\n${frame}`,
        ).toEqual({ confirms: true, reached: true });
      } finally {
        ui.unmount();
      }
    },
  );

  it.each(STATES)(
    'confirms $actionClass with a typed reason at $cols columns in $region rows with the file in view or a page key that reaches it',
    async (state) => {
      let answer: TieredApprovalResponse | undefined;
      const ui = openAt(state, (value) => {
        answer = value;
      });
      try {
        await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
        await flushEffects();
        // `r` opens the reason step from its row in view, and moves the highlight to it otherwise.
        for (let press = 0; press < 2 && !inReasonStep(ui); press += 1) {
          ui.stdin.write('r');
          await flushEffects();
        }
        for (const key of ['o', 'k']) {
          ui.stdin.write(key);
          await flushEffects();
        }
        const frame = frameOf(ui);
        const reached = await reachesFact(ui, state.fact);
        ui.stdin.write(ENTER);
        await flushEffects();
        await flushEffects();
        expect(
          { confirms: answer?.decision === 'confirm', reason: answer?.reason, reached },
          `⏎ must confirm the typed reason, and only with "${state.fact}" in view or one named page key away:\n${frame}`,
        ).toEqual({ confirms: true, reason: 'ok', reached: true });
      } finally {
        ui.unmount();
      }
    },
  );
});

// Narrower, the Confirm row and its list mark leave the row no cells, so the panel paints no option
// row and ⏎ answers nothing.
describe('a confirm panel too narrow for the Confirm row', () => {
  it.each([
    { ...STATES[0], cols: 23 },
    { ...STATES[1], cols: 26 },
  ])(
    'paints no option row for $actionClass at $cols columns in $region rows, and ⏎ answers nothing',
    async (state) => {
      let answer: TieredApprovalResponse | undefined;
      const ui = openAt(state, (value) => {
        answer = value;
      });
      try {
        await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
        await flushEffects();
        const frame = frameOf(ui);
        ui.stdin.write(ENTER);
        await flushEffects();
        await flushEffects();
        expect(
          { confirmRow: CONFIRM_ROW.test(frame), answer, status: approvalPromptStore.get().status },
          frame,
        ).toEqual({ confirmRow: false, answer: undefined, status: 'pending' });
      } finally {
        ui.unmount();
      }
    },
  );
});
