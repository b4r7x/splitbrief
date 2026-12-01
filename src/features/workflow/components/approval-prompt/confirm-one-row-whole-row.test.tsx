import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { listRowLead } from '../../../../components/list-row/lead.js';
import type { TieredApprovalRequest } from '../../../../core/approval/types.js';
import { SOFT_SEP } from '../../../../core/separators.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../../lib/terminal/typeahead-grace.js';
import { approvalPromptStore, openApprovalPrompt } from '../../../../stores/prompts/approval.js';
import { terminalSizeStore } from '../../../../stores/ui/terminal-size.js';
import { getTerminalCellWidth } from '../../../../utils/display-text/width.js';
import { getChromeContentWidth } from '../../layout/chrome-rows.js';
import { getConfirmOptions } from '../../prompt-rows/approval.js';
import {
  fitConfirmPanel,
  ownConfirmFrame,
  textOfFirstFact,
} from '../../prompt-rows/confirm-panel.js';
import { FACT_INDENT } from '../../recovery/prompt-text.js';
import { ApprovalPrompt } from './prompt.js';

const DOWN = '\u001b[B';
const BAR = listRowLead('active');
const LIST_MARK = /(?:↑↓|↑|↓)(?: more)?/u;
/** The blank cells between a row's text and the list's mark, as the list draws them. */
const MARK_GAP = 2;

const REQUESTS: TieredApprovalRequest[] = (
  [
    { actionClass: 'destructive', actionDescription: '.splitbrief/state.json' },
    { actionClass: 'destructive', actionDescription: 'delete src/legacy/old-module.ts' },
    { actionClass: 'package_change', actionDescription: 'write package.json' },
    { actionClass: 'sensitive_change', actionDescription: 'write .github/workflows/release.yml' },
    {
      actionClass: 'write_out_of_scope',
      actionDescription: 'write src/features/workflow/prompt-rows/confirm-panel.ts',
    },
    { actionClass: 'runner_trust', actionDescription: 'run tools/review-bot --diff' },
  ] as const
).map((request) => ({ tier: 'confirm', phase: 'implementing', ...request }));

const fitAt = (request: TieredApprovalRequest, cols: number) =>
  fitConfirmPanel({
    actionClass: request.actionClass,
    actionDescription: request.actionDescription,
    frame: ownConfirmFrame(getChromeContentWidth(cols)),
    boxRows: 1,
  });

// Every width from 60 to 120 columns where a region of one row paints the option row with the
// title riding on it.
const CASES = REQUESTS.flatMap((request) =>
  Array.from({ length: 61 }, (_, index) => 60 + index)
    .filter((cols) => {
      const fit = fitAt(request, cols);
      return fit.options === 1 && fit.titleRows === 0;
    })
    .map((cols) => ({
      request,
      cols,
      name: `${request.actionClass} "${request.actionDescription}"`,
    })),
);

describe('the selected row of a confirm panel in one row', () => {
  beforeEach(() => {
    resetAllStores();
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    approvalPromptStore.__testReset();
  });

  it.each(CASES)(
    '$name at $cols columns shows its whole text when it and the list mark fit in the list',
    async ({ request, cols }) => {
      const fit = fitAt(request, cols);
      const { width } = ownConfirmFrame(getChromeContentWidth(cols));
      const options = getConfirmOptions(request.actionClass);
      terminalSizeStore.__testReset({ cols, rows: 12, isSmall: true });
      void openApprovalPrompt(request);
      const ui = renderFeature(<ApprovalPrompt clampedBoxRows={1} />, { cols, rows: 12 });
      try {
        await flushEffects();
        vi.advanceTimersByTime(PROMPT_TYPEAHEAD_GRACE_MS + 30);
        for (const [index, option] of options.entries()) {
          const frame = stripAnsiStyles(ui.lastFrame());
          const row = frame.split('\n').find((line) => line.includes(BAR)) ?? '';
          const state = `option ${index} in:\n${frame}`;
          expect(row, state).toContain(option.name);
          // The row as the panel composes it: the option, the title riding on it and the action.
          const rowTitle = fit.rowTitles[index] ?? '';
          const action = fit.beside?.rows[index] ? textOfFirstFact(request) : '';
          const text =
            rowTitle === '' && action === ''
              ? option.name
              : `${option.name}${SOFT_SEP}${rowTitle}${action}`;
          const listMark = LIST_MARK.exec(row);
          expect(listMark, state).not.toBeNull();
          const mark = listMark?.[0] ?? '';
          const pageMark = row.slice((listMark?.index ?? 0) + mark.length).trim();
          const listWidth = width - getTerminalCellWidth(`${FACT_INDENT}${pageMark}`);
          const lead = row.indexOf(option.name) - row.indexOf(BAR);
          const cells = lead + getTerminalCellWidth(text) + MARK_GAP + getTerminalCellWidth(mark);
          if (cells <= listWidth) expect(row, state).toContain(text);
          ui.stdin.write(DOWN);
          await flushEffects();
        }
      } finally {
        ui.unmount();
      }
    },
  );
});
