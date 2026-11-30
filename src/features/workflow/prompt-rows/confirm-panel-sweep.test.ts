import { describe, expect, it } from 'vitest';
import { formatCustomRunnerDisclosure } from '../../../engine/runners/custom/disclosure.js';
import type { ActionClass } from '../../../core/schemas/enums.js';
import {
  formatApprovalActionDescription,
  getApprovalConfirmLabel,
  getConfirmOptions,
  IRREVERSIBLE_NOTE,
  isIrreversibleActionClass,
} from './approval.js';
import { fitConfirmPanel, ownConfirmFrame, ROW_PAGE_CELLS } from './confirm-panel.js';
import { wrapPathAwareText } from './measure.js';

const TRUST = `${formatCustomRunnerDisclosure({
  executable: '"tools/review-bot"',
  argv: ['"--diff"'],
  contract: 'direct',
  cwd: 'Project directory',
  stage: 'None',
  environment: ['"REVIEW_BOT_TOKEN"'],
  environmentAccess: 'Declared environment references only',
  filesystem: 'Not an OS sandbox; the process can access files available to the current user',
  network: 'Network access is not restricted',
  result: 'Reviewed workspace diff; it writes directly into the project directory',
})}\n\nExact confirmation stores an owner-only reusable receipt.`;

const REQUESTS: readonly { actionClass: ActionClass; actionDescription: string }[] = [
  { actionClass: 'destructive', actionDescription: '.splitbrief/state.json' },
  { actionClass: 'destructive', actionDescription: 'delete src/legacy/old-module.ts' },
  { actionClass: 'package_change', actionDescription: 'write package.json' },
  { actionClass: 'sensitive_change', actionDescription: 'write .github/workflows/release.yml' },
  {
    actionClass: 'sensitive_change',
    actionDescription:
      'write src/features/workflow/components/approval-prompt/confirm-panel-long-name.key',
  },
  {
    actionClass: 'write_out_of_scope',
    actionDescription: 'write src/features/workflow/prompt-rows/confirm-panel.ts',
  },
  { actionClass: 'runner_trust', actionDescription: TRUST },
];
// The panel paints its own box across the chrome content width, or across a page too small for
// its card, so every paint width from 1 to 160 cells reaches it.
const PAINT_WIDTHS = Array.from({ length: 160 }, (_, index) => 1 + index);
const ROWS = Array.from({ length: 41 }, (_, index) => index);

/** The facts in the order they page beside an option, each wrapped to `width`. */
function factPages(actionClass: ActionClass, actionDescription: string, width: number): string[] {
  return [
    ...formatApprovalActionDescription(actionDescription).split('\n'),
    getApprovalConfirmLabel(actionClass),
    ...(isIrreversibleActionClass(actionClass) ? [IRREVERSIBLE_NOTE] : []),
  ].flatMap((fact) => wrapPathAwareText(fact, width).split('\n'));
}

const samePages = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((page, index) => page === right[index]);

// A card takes the panel only where every line of it fits, so a clipped panel always paints in
// its own box.
describe('every clipped confirm panel', () => {
  it.each(REQUESTS)(
    '$actionClass "$actionDescription" keeps a readable page beside an option, never asks without the facts, and keeps no blank row while an option is hidden',
    ({ actionClass, actionDescription }) => {
      const narrow: string[] = [];
      const blind: string[] = [];
      const blank: string[] = [];
      const counted: string[] = [];
      const optionCount = getConfirmOptions(actionClass).length;
      for (const paintWidth of PAINT_WIDTHS) {
        const frame = ownConfirmFrame(paintWidth);
        for (const boxRows of ROWS) {
          const fit = fitConfirmPanel({ actionClass, actionDescription, frame, boxRows });
          if (fit.options === 0) continue;
          const at = `${frame.width} cells x ${boxRows} rows`;
          const pages = fit.subject.length === 0 ? fit.scroll?.lines : undefined;
          if (pages !== undefined) {
            let width = frame.width;
            while (
              width >= ROW_PAGE_CELLS &&
              !samePages(factPages(actionClass, actionDescription, width), pages)
            ) {
              width -= 1;
            }
            if (width < ROW_PAGE_CELLS) narrow.push(`${at}: ${JSON.stringify(pages.slice(0, 6))}`);
          }
          const { beside } = fit;
          if (
            (pages === undefined) !== (beside === undefined) ||
            (beside !== undefined &&
              (beside.width < ROW_PAGE_CELLS ||
                beside.rows[0] !== true ||
                !samePages(factPages(actionClass, actionDescription, beside.width), pages ?? [])))
          ) {
            counted.push(`${at}: pages ${JSON.stringify(pages)} beside ${JSON.stringify(beside)}`);
          }
          if (fit.subject.length === 0 && !fit.label && fit.scroll === undefined) {
            blind.push(`${at}: ${fit.options} option rows with no facts`);
          }
          const gap = fit.gaps.title || fit.gaps.options || fit.gaps.legend;
          if (gap && fit.options < optionCount) blank.push(`${at}: a blank row, an option hidden`);
          if (fit.mark?.slot === 'title' && fit.titleRows !== 1) {
            counted.push(`${at}: the mark rides on a title counted at ${fit.titleRows} rows`);
          }
        }
      }
      expect(
        {
          narrow: narrow.length,
          blind: blind.length,
          blank: blank.length,
          counted: counted.length,
        },
        [
          ...narrow.slice(0, 8),
          ...blind.slice(0, 4),
          ...blank.slice(0, 4),
          ...counted.slice(0, 4),
        ].join('\n'),
      ).toEqual({ narrow: 0, blind: 0, blank: 0, counted: 0 });
    },
  );
});
