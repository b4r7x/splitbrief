import { afterEach, describe, expect, it } from 'vitest';
import { flushEffects, renderFeature, tick } from '#testing/helpers/ink.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { glyph } from '../../../../lib/glyphs.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../../lib/terminal/typeahead-grace.js';
import { approvalPromptStore, openApprovalPrompt } from '../../../../stores/prompts/approval.js';
import { terminalSizeStore } from '../../../../stores/ui/terminal-size.js';
import { ApprovalPrompt } from './prompt.js';

const CONFIRM_ROW = /\by {2}Confirm(?! with)/u;
const REASON_OPTION_ROW = /\br {2}Confirm w/u;
const DENY_ROW = /\bx {2}Deny\b/u;
const PAGE_KEYS = { pgdn: '\u001b[6~', pgup: '\u001b[5~' } as const;
const FACT_ROWS = ['write', 'package.json', 'write package.json'];

afterEach(() => {
  approvalPromptStore.__testReset();
  terminalSizeStore.reset();
});

type Ui = ReturnType<typeof renderFeature>;
const frameOf = (ui: Ui) => stripAnsiStyles(ui.lastFrame() ?? '');

/** Whether `text` is on screen, or the page keys the panel names reach it. */
async function reaches(ui: Ui, text: string): Promise<boolean> {
  for (const key of ['pgdn', 'pgup'] as const) {
    let frame = frameOf(ui);
    while (!frame.includes(text) && new RegExp(`\\b${key}\\b`, 'u').test(frame)) {
      ui.stdin.write(PAGE_KEYS[key]);
      await flushEffects();
      const next = frameOf(ui);
      if (next === frame) break;
      frame = next;
    }
    if (frame.includes(text)) return true;
  }
  return false;
}

/**
 * The warning paints on one row with the file name on whole rows under it, and the label it cuts
 * stays one named page key away.
 */
async function warningAndFile(ui: Ui) {
  const frame = frameOf(ui);
  const rows = frame.split('\n').map((row) => row.trim());
  const titleAt = rows.findIndex((row) => row.startsWith('Change'));
  return {
    frame,
    oneTitleRow: titleAt >= 0 && rows.filter((row) => row.startsWith('Change')).length === 1,
    factUnderTitle: FACT_ROWS.includes(rows[titleAt + 1] ?? ''),
    file: rows.includes('package.json') || rows.includes('write package.json'),
    label: await reaches(ui, 'manifest'),
  };
}

// The title wraps at these widths, and the region holds the file name and every option row
// under a title cut to one row with its page mark.
describe('a package manifest write under a title that wraps', () => {
  const open = (cols: number) => {
    terminalSizeStore.__testReset({ cols, rows: 24, isSmall: true });
    void openApprovalPrompt({
      tier: 'confirm',
      actionClass: 'package_change',
      actionDescription: 'write package.json',
      phase: 'implementing',
    });
    return renderFeature(<ApprovalPrompt clampedBoxRows={7} />, { cols, rows: 24 });
  };

  it.each([22, 23])(
    'keeps the file name on whole rows under a one-row warning, every option row and the page key to the label at %i columns in 7 rows',
    async (cols) => {
      const ui = open(cols);
      try {
        await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
        await flushEffects();
        const choose = await warningAndFile(ui);
        expect(
          {
            oneTitleRow: choose.oneTitleRow,
            factUnderTitle: choose.factUnderTitle,
            file: choose.file,
            confirm: CONFIRM_ROW.test(choose.frame),
            reasonOption: REASON_OPTION_ROW.test(choose.frame),
            deny: DENY_ROW.test(choose.frame),
            label: choose.label,
          },
          choose.frame,
        ).toEqual({
          oneTitleRow: true,
          factUnderTitle: true,
          file: true,
          confirm: true,
          reasonOption: true,
          deny: true,
          label: true,
        });
      } finally {
        ui.unmount();
      }
    },
  );

  it.each([22, 23])(
    'keeps the file name on whole rows under a one-row warning and the page key to the label in the reason step at %i columns in 7 rows',
    async (cols) => {
      const ui = open(cols);
      try {
        await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
        await flushEffects();
        ui.stdin.write('r');
        await flushEffects();
        const reason = await warningAndFile(ui);
        expect(
          {
            oneTitleRow: reason.oneTitleRow,
            factUnderTitle: reason.factUnderTitle,
            file: reason.file,
            reasonRow: reason.frame
              .split('\n')
              .some((row) => row.trim().startsWith(`${glyph('prompt')} `)),
            label: reason.label,
          },
          reason.frame,
        ).toEqual({
          oneTitleRow: true,
          factUnderTitle: true,
          file: true,
          reasonRow: true,
          label: true,
        });
      } finally {
        ui.unmount();
      }
    },
  );
});
