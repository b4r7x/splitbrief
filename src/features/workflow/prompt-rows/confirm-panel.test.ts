import { describe, expect, it } from 'vitest';
import {
  confirmMark,
  confirmPanelMinRows,
  fitConfirmPanel,
  getApprovalPromptRows,
  ownConfirmFrame,
  ROW_PAGE_CELLS,
} from './confirm-panel.js';
import { getChromeContentWidth } from '../layout/chrome-rows.js';
import { SOFT_SEP } from '../../../core/separators.js';
import { planListRows } from '../../../components/list-row/plan.js';
import { getTerminalCellWidth } from '../../../utils/display-text/width.js';
import {
  CARD_PADDING_ROWS,
  CONFIRM_QUESTION,
  CONFIRM_REASON_OPTIONAL,
  getApprovalConfirmLabel,
  getConfirmOptions,
  IRREVERSIBLE_NOTE,
  isIrreversibleActionClass,
  PANEL_GAP_ROWS,
} from './approval.js';
import { wrappedRows } from './measure.js';
import type { ActionClass } from '../../../core/schemas/enums.js';

describe('fitConfirmPanel', () => {
  const actionDescription = ['A: one', `B: ${'word '.repeat(30).trim()}`, 'C: three'].join('\n');
  const request = {
    tier: 'confirm',
    actionClass: 'runner_trust',
    actionDescription,
    phase: 'planning',
  } as const;
  const fullRows = getApprovalPromptRows({ status: 'pending', request, resolve: () => {} }, 60);
  const fitIn = (boxRows: number) =>
    fitConfirmPanel({
      actionClass: 'runner_trust',
      actionDescription,
      frame: ownConfirmFrame(getChromeContentWidth(60)),
      boxRows,
    });

  it('sheds blank rows first, keeping the one above the options longest', () => {
    expect(fitIn(fullRows - 1)).toMatchObject({
      framed: true,
      gaps: { title: false, options: true, legend: true },
    });
    expect(fitIn(fullRows - 2)).toMatchObject({
      framed: true,
      gaps: { title: false, options: true, legend: false },
      subject: expect.arrayContaining(['A: one', 'C: three']),
      hidden: 0,
    });
    expect(fitIn(fullRows - 3)).toMatchObject({
      framed: true,
      gaps: { title: false, options: false, legend: false },
      hidden: 0,
    });
  });

  it('then drops the border, before any text', () => {
    expect(fitIn(fullRows - 5)).toMatchObject({
      framed: false,
      titleRows: 1,
      gaps: { title: false, options: false, legend: false },
      label: true,
      subject: expect.arrayContaining(['A: one', 'C: three']),
      hidden: 0,
      options: 2,
      legend: true,
    });
  });

  it('in a card gives back its padding, then its title gap, before the panel blank rows', () => {
    const frame = {
      width: 30,
      kind: 'card',
      card: { title: `Tool preparation${SOFT_SEP}Needs you`, density: 'roomy' },
    } as const;
    // Every blank row in view: the panel's own, the card's padding rows and its title gap.
    const cardRows = confirmPanelMinRows(request, frame) + PANEL_GAP_ROWS + CARD_PADDING_ROWS + 1;
    const fitCard = (boxRows: number) =>
      fitConfirmPanel({ actionClass: 'runner_trust', actionDescription, frame, boxRows });
    expect(fitCard(cardRows)).toMatchObject({
      framed: false,
      card: { padding: true, titleGap: true },
      gaps: { title: true, options: true, legend: true },
      hidden: 0,
    });
    expect(fitCard(cardRows).subject.every((line) => line.length <= 30)).toBe(true);
    expect(fitCard(cardRows - 1)).toMatchObject({
      card: { padding: false, titleGap: true },
      gaps: { title: true, options: true, legend: true },
      hidden: 0,
    });
    expect(fitCard(cardRows - 3)).toMatchObject({
      card: { padding: false, titleGap: false },
      gaps: { title: true, options: true, legend: true },
      hidden: 0,
    });
    expect(fitCard(cardRows - 6)).toMatchObject({
      card: { padding: false, titleGap: false },
      gaps: { title: false, options: false, legend: false },
      label: true,
      hidden: 0,
    });
    // The card keeps its border and title row, so the panel's own box takes the rest.
    expect(fitCard(cardRows - 6).bodyRows).toBe(cardRows - 6 - 3);
  });

  it('counts every row of a card title that wraps', () => {
    const card = (title: string) =>
      ({ width: 30, kind: 'card', card: { title, density: 'roomy' } }) as const;
    const short = card('Needs you');
    const wrapping = card(`Tool preparation${SOFT_SEP}Needs you${SOFT_SEP}runner trust`);
    expect(confirmPanelMinRows(request, wrapping)).toBe(confirmPanelMinRows(request, short) + 1);
    const boxRows = confirmPanelMinRows(request, wrapping);
    // The border and both title rows stay the card's; the panel takes the rest.
    expect(
      fitConfirmPanel({ actionClass: 'runner_trust', actionDescription, frame: wrapping, boxRows })
        .bodyRows,
    ).toBe(boxRows - 4);
  });

  it('drops the irreversible note, then the label, keeps the file over both, and counts them', () => {
    const destructive = (boxRows: number) =>
      fitConfirmPanel({
        actionClass: 'destructive',
        actionDescription: '.splitbrief/state.json',
        frame: ownConfirmFrame(getChromeContentWidth(120)),
        boxRows,
      });
    expect(destructive(8)).toMatchObject({ framed: false, note: true, label: true, hidden: 0 });
    expect(destructive(8).mark).toBeUndefined();
    expect(destructive(7)).toMatchObject({
      note: false,
      label: true,
      hidden: 1,
      mark: { slot: 'title' },
    });
    expect(destructive(6)).toMatchObject({
      note: false,
      label: false,
      subject: ['.splitbrief/state.json'],
      hidden: 2,
      mark: { slot: 'title' },
      gaps: { options: false, legend: false },
    });
  });

  it('drops the label before any disclosure line and lets the title count it', () => {
    expect(fitIn(9)).toMatchObject({
      label: false,
      subject: expect.arrayContaining(['A: one', 'C: three']),
      hidden: 1,
      mark: { slot: 'title' },
    });
  });

  it('cuts whole lines from the bottom, counts them on a row under them, and keeps a blank row above the options', () => {
    expect(fitIn(8)).toMatchObject({
      titleRows: 1,
      label: true,
      subject: ['A: one'],
      hidden: 4,
      mark: { slot: 'row' },
      gaps: { options: true, legend: false },
      options: 2,
      legend: true,
    });
  });

  it('lets the title carry the count when a count row and its blank row leave no line, and gives a free row to the label', () => {
    expect(fitIn(6)).toMatchObject({
      label: true,
      subject: ['A: one'],
      hidden: 4,
      mark: { slot: 'title' },
      gaps: { options: false, legend: false },
    });
  });

  it('gives the last free row to the first line, lets the title carry the count, then drops the legend and the row of the first line before the other options', () => {
    expect(fitIn(5)).toMatchObject({
      label: false,
      subject: ['A: one'],
      hidden: 5,
      mark: { slot: 'title' },
      legend: true,
    });
    expect(fitIn(4)).toMatchObject({
      titleRows: 1,
      label: false,
      subject: ['A: one'],
      hidden: 5,
      mark: { slot: 'title' },
      options: 2,
      legend: false,
    });
    expect(fitIn(3)).toMatchObject({
      titleRows: 1,
      subject: [],
      options: 2,
      legend: false,
      mark: { slot: 'title' },
    });
  });

  it('keeps the title over the first line, and in one row puts the facts and the title beside the first option', () => {
    expect(fitIn(2)).toMatchObject({
      titleRows: 1,
      subject: [],
      options: 1,
      legend: false,
      mark: { slot: 'title' },
      scroll: { start: 0, height: 1 },
    });
    // At 60 columns one row leaves no readable page beside Confirm and its list mark.
    expect(
      fitConfirmPanel({
        actionClass: 'runner_trust',
        actionDescription,
        frame: ownConfirmFrame(getChromeContentWidth(61)),
        boxRows: 1,
      }),
    ).toMatchObject({
      titleRows: 0,
      subject: [],
      options: 1,
      legend: false,
      mark: { slot: 'option' },
      scroll: { start: 0, height: 1 },
    });
  });

  const longPath =
    'write src/features/workflow/components/approval-prompt/confirm-panel-long-name.tsx';
  const fitLongPath = (boxRows: number) =>
    fitConfirmPanel({
      actionClass: 'write_out_of_scope',
      actionDescription: longPath,
      frame: ownConfirmFrame(getChromeContentWidth(60)),
      boxRows,
    });

  it.each([3, 5, 6])('keeps the path beside the verb in a panel of %i rows', (boxRows) => {
    expect(fitLongPath(boxRows)).toMatchObject({
      subject: ['write src/features/workflow/components/approval-promp…'],
      hidden: 2,
    });
  });

  it('pages the path in parts that fit beside the widest option in a panel of 2 rows', () => {
    expect(fitLongPath(2)).toMatchObject({
      titleRows: 1,
      subject: [],
      scroll: {
        lines: [
          'write',
          'src/features/',
          'workflow/',
          'components/app',
          'roval-prompt/c',
          'onfirm-panel-l',
          'ong-name.tsx',
          'confirm file',
          'write',
        ],
      },
      hidden: 8,
    });
  });

  it('shows the end of the path on the second row of a panel of 7 rows', () => {
    expect(fitLongPath(7)).toMatchObject({
      subject: [
        'write src/features/workflow/components/approval-prompt',
        '/confirm-panel-long-name.tsx',
      ],
      hidden: 1,
    });
  });

  it('keeps the path segments whole when the whole line fits', () => {
    expect(fitLongPath(8)).toMatchObject({
      subject: [
        'write',
        'src/features/workflow/components/approval-prompt/',
        'confirm-panel-long-name.tsx',
      ],
      hidden: 1,
    });
  });
});

describe('a confirm panel in a short region', () => {
  const ACTIONS = [
    ['destructive', '.splitbrief/state.json'],
    [
      'sensitive_change',
      'write src/features/workflow/components/approval-prompt/confirm-panel-long-name.key',
    ],
    ['package_change', 'write package.json'],
    ['write_out_of_scope', 'write src/app.ts'],
    ['runner_trust', ['Executable: "/usr/bin/node"', 'Arguments: "review.mjs"'].join('\n')],
  ] as const;
  const solid = (text: string) => text.replace(/\s+/gu, '');
  const cases = ACTIONS.flatMap(([actionClass, actionDescription]) =>
    [60, 80].flatMap((cols) => {
      const frame = ownConfirmFrame(getChromeContentWidth(cols));
      const min = confirmPanelMinRows({ actionClass, actionDescription }, frame);
      return Array.from({ length: min - 1 }, (_, index) => ({
        actionClass,
        actionDescription,
        cols,
        boxRows: index + 1,
        frame,
      }));
    }),
  );

  it.each(cases)(
    '$actionClass at $cols columns in $boxRows rows keeps the warning and marks and pages every cut line',
    ({ actionClass, actionDescription, boxRows, frame }) => {
      const fit = fitConfirmPanel({ actionClass, actionDescription, frame, boxRows });
      // A region with no readable page beside the warning word and Confirm paints no option row.
      if (fit.options === 0) {
        expect(fit.scroll).toBeUndefined();
        expect(fit.mark).toBeUndefined();
        return;
      }
      if (boxRows >= 2) expect(fit.titleRows).toBeGreaterThan(0);
      const facts = [
        getApprovalConfirmLabel(actionClass),
        ...actionDescription.split('\n'),
        ...(isIrreversibleActionClass(actionClass) ? [IRREVERSIBLE_NOTE] : []),
      ];
      const shown = solid(
        [
          fit.label ? getApprovalConfirmLabel(actionClass) : '',
          ...fit.subject,
          fit.note && isIrreversibleActionClass(actionClass) ? IRREVERSIBLE_NOTE : '',
        ].join(''),
      );
      const cut = facts.filter((fact) => !shown.includes(solid(fact)));
      expect(fit.hidden > 0).toBe(cut.length > 0);
      if (cut.length === 0) return;
      expect(fit.mark).toBeDefined();
      const pages = solid(fit.scroll?.lines.join('') ?? '');
      for (const fact of cut) expect(pages).toContain(solid(fact));
    },
  );
});

describe('the option rows of a short confirm panel', () => {
  const ACTIONS = [
    ['destructive', '.splitbrief/state.json'],
    ['package_change', 'write package.json'],
    [
      'write_out_of_scope',
      'write src/features/workflow/components/approval-prompt/confirm-panel-long-name.tsx',
    ],
    ['runner_trust', ['Executable: "/usr/bin/node"', 'Arguments: "review.mjs"'].join('\n')],
  ] as const;
  const regions = ACTIONS.flatMap(([actionClass, actionDescription]) =>
    [30, 40, 60, 80, 120].flatMap((cols) => {
      const frame = ownConfirmFrame(getChromeContentWidth(cols));
      const min = confirmPanelMinRows({ actionClass, actionDescription }, frame);
      return Array.from({ length: min }, (_, boxRows) => ({
        actionClass,
        actionDescription,
        cols,
        boxRows,
        frame,
      }));
    }),
  );

  // Only an option row in view confirms, so a region with no room for the first one paints none,
  // and has no page key and no mark either.
  it.each(regions)(
    '$actionClass at $cols columns in $boxRows rows paints an option row only where the first one fits',
    ({ actionClass, actionDescription, boxRows, frame }) => {
      const fit = fitConfirmPanel({ actionClass, actionDescription, frame, boxRows });
      const firstOption = planListRows(getConfirmOptions(actionClass), frame).filter(
        (line) => line.row === 0,
      ).length;
      expect(fit.options > 0).toBe(fit.bodyRows >= firstOption);
      if (fit.options > 0) return;
      expect(fit.scroll).toBeUndefined();
      expect(fit.mark).toBeUndefined();
    },
  );

  // The reason step takes the option rows' place, so a taller one needs its rows too.
  const answerRows = (actionClass: ActionClass, width: number) =>
    Math.max(
      planListRows(getConfirmOptions(actionClass), { width }).length,
      getConfirmOptions(actionClass).some((option) => option.key === 'r')
        ? wrappedRows(CONFIRM_QUESTION, width) + 1 + wrappedRows(CONFIRM_REASON_OPTIONAL, width)
        : 0,
    );
  const listed = regions.filter(
    ({ actionClass, frame, boxRows }) => boxRows === 1 + answerRows(actionClass, frame.width),
  );

  // The other options come before a row of its own for the first line, so a region that holds one
  // title row and every option paints Deny under the warning, with a readable page of the facts
  // beside Confirm. Where none fits there, the facts take rows: those of the reason step's
  // question, or those of the other options.
  it.each(listed)(
    '$actionClass at $cols columns in $boxRows rows keeps one title row and asks with the facts: every option beside a readable page, or the facts on rows',
    ({ actionClass, actionDescription, boxRows, frame }) => {
      const fit = fitConfirmPanel({ actionClass, actionDescription, frame, boxRows });
      expect(fit.titleRows).toBe(1);
      const opening = Math.max(
        ...planListRows(getConfirmOptions(actionClass), frame)
          .filter((line) => line.row === 0)
          .map((line) => line.cells),
      );
      const besideConfirm = frame.width - opening - getTerminalCellWidth(SOFT_SEP);
      if (besideConfirm < ROW_PAGE_CELLS) {
        expect(fit.beside).toBeUndefined();
        // Every option leaves a row for the facts under the title, or the opening option paints alone.
        const optionRows = planListRows(getConfirmOptions(actionClass), frame).length;
        expect(fit.options).toBe(
          1 + optionRows < boxRows ? getConfirmOptions(actionClass).length : 1,
        );
        expect(fit.subject.length).toBeGreaterThan(0);
        expect(fit.hidden === 0 || fit.mark?.slot === 'title').toBe(true);
        return;
      }
      expect(fit.options).toBe(getConfirmOptions(actionClass).length);
      expect(fit.subject).toEqual([]);
      expect(fit.mark).toMatchObject({ slot: 'title' });
      const pages = fit.scroll?.lines ?? [];
      const solid = (text: string) => text.replace(/\s+/gu, '');
      expect(solid(pages.join(''))).toContain(solid(actionDescription.split('\n')[0] ?? ''));
      for (const page of pages) {
        expect(getTerminalCellWidth(page)).toBeLessThanOrEqual(besideConfirm);
      }
    },
  );
});

describe('a confirm panel in one row', () => {
  const fitInOneRow = (actionClass: ActionClass, cols: number) =>
    fitConfirmPanel({
      actionClass,
      actionDescription: 'write src/app.ts',
      frame: ownConfirmFrame(getChromeContentWidth(cols)),
      boxRows: 1,
    });

  // At 80 columns the pages fit beside Confirm with a reason too, so that row keeps a shorter
  // title, or none. At 62 that row has no room for the mark of the pages and a readable page, so it
  // carries neither and keeps the longest title that fits it. The other rows page at
  // `ROW_PAGE_CELLS` cells or more.
  it.each([
    {
      actionClass: 'destructive',
      cols: 80,
      rowTitles: ['Destructive action: ', '', 'Destructive action: '],
    },
    {
      actionClass: 'sensitive_change',
      cols: 80,
      rowTitles: ['Change a CI or secret file: ', 'Change a CI… ', 'Change a CI or secret file: '],
    },
    {
      actionClass: 'runner_trust',
      cols: 80,
      rowTitles: ['Trust and run a configured… ', 'Trust and run a configured… '],
    },
    {
      actionClass: 'write_out_of_scope',
      cols: 80,
      rowTitles: ["Write outside the brief's… ", 'Write… ', "Write outside the brief's… "],
    },
    {
      actionClass: 'package_change',
      cols: 62,
      rowTitles: ['Change a… ', 'Change a package… ', 'Change a… '],
    },
  ] as const)(
    'rides $actionClass at $cols columns as $rowTitles: cut at a word for a whole page beside each option, down to the warning word beside the first',
    ({ actionClass, cols, rowTitles }) => {
      expect(fitInOneRow(actionClass, cols)).toMatchObject({
        titleRows: 0,
        rowTitles,
        mark: { slot: 'option' },
      });
    },
  );

  const PAGED = (
    [
      'destructive',
      'sensitive_change',
      'package_change',
      'write_out_of_scope',
      'runner_trust',
    ] as const
  ).flatMap((actionClass) => [68, 80].map((cols) => ({ actionClass, cols })));

  // Beside Confirm, its list mark and the mark of the pages leave fewer than `ROW_PAGE_CELLS`
  // cells, so no key may confirm there; a destructive action keeps its warning word there too.
  // One column more paints the option row.
  it.each([
    ['destructive', 64],
    ['sensitive_change', 59],
    ['package_change', 59],
    ['write_out_of_scope', 58],
    ['runner_trust', 58],
  ] as const)(
    'paints no option row for %s at %i columns, where Confirm leaves no readable page',
    (actionClass, cols) => {
      const fit = fitInOneRow(actionClass, cols);
      expect(fit).toMatchObject({
        titleRows: 0,
        rowTitles: [],
        subject: [],
        hidden: 0,
        options: 0,
      });
      expect(fit.scroll).toBeUndefined();
      expect(fit.mark).toBeUndefined();
      expect(fit.beside).toBeUndefined();
      expect(fitInOneRow(actionClass, cols + 1).options).toBe(1);
    },
  );

  it.each(PAGED)(
    'pages the path of $actionClass at $cols columns whole beside the title',
    ({ actionClass, cols }) => {
      expect(
        fitInOneRow(actionClass, cols).scroll?.lines.some((page) => page.includes('src/app.ts')),
      ).toBe(true);
    },
  );
});

describe('the facts beside an option of a clipped confirm panel', () => {
  const fitAt = (
    actionClass: ActionClass,
    actionDescription: string,
    cols: number,
    boxRows: number,
  ) =>
    fitConfirmPanel({
      actionClass,
      actionDescription,
      frame: ownConfirmFrame(getChromeContentWidth(cols)),
      boxRows,
    });

  it('leave no option row beside an opening option that leaves no readable page', () => {
    const fit = fitAt('destructive', '.splitbrief/state.json', 31, 2);
    expect(fit).toMatchObject({ titleRows: 0, subject: [], options: 0 });
    expect(fit.scroll).toBeUndefined();
    expect(fit.mark).toBeUndefined();
    expect(fit.beside).toBeUndefined();
  });

  it("take the rows of the reason step's question before those of the other options", () => {
    const fit = fitAt('package_change', 'write package.json', 30, 6);
    expect(fit).toMatchObject({
      titleRows: 1,
      subject: ['write package.json'],
      options: 3,
      question: false,
    });
    expect(fit.beside).toBeUndefined();
  });

  // Confirm and the mark leave fewer than `ROW_PAGE_CELLS` cells beside the warning word, so the
  // facts take rows. First the mark on the title row drops its `…`, which would cut the warning
  // word, and names both page keys alone.
  it('take a row under a title whose mark drops its `…` when no readable page fits beside the first', () => {
    const fit = fitAt('destructive', 'delete src/legacy/old-module.ts', 29, 6);
    expect(fit).toMatchObject({
      titleRows: 1,
      subject: ['delete src/legacy/old-…'],
      options: 3,
      legend: true,
      hidden: 4,
      scroll: { start: 2, height: 1 },
      mark: { slot: 'title' },
    });
    expect(fit.beside).toBeUndefined();
    const mark = fit.mark ?? { width: 0, room: 0 };
    expect(confirmMark({ hidden: fit.hidden, paged: false, key: 'pgup/pgdn', ...mark })).toBe(
      'pgup/pgdn',
    );
  });

  // With no room for any mark beside the warning word, the facts take rows only whole, and the
  // legend gives way to them next.
  it('take the rows of the legend when no mark fits beside the warning word', () => {
    const fit = fitAt('destructive', '.splitbrief/state.json', 18, 11);
    expect(fit).toMatchObject({
      titleRows: 1,
      label: true,
      subject: ['.splitbrief/', 'state.json'],
      note: true,
      hidden: 0,
      options: 3,
      legend: false,
    });
    expect(fit.mark).toBeUndefined();
    expect(fit.beside).toBeUndefined();
  });

  // With no room for the facts beside the other option rows either, those rows give way, and the
  // opening option carries the list's mark for them.
  it('take the rows of the other options when the legend leaves them too few', () => {
    const fit = fitAt('destructive', '.splitbrief/state.json', 28, 4);
    expect(fit).toMatchObject({
      titleRows: 1,
      subject: ['.splitbrief/state.json'],
      options: 1,
      legend: false,
      hidden: 2,
      mark: { slot: 'title' },
    });
    expect(fit.scroll?.lines).toContain(IRREVERSIBLE_NOTE);
    expect(fit.beside).toBeUndefined();
  });

  it('page at the width of the opening option, beside every row that keeps a readable page only', () => {
    const fit = fitAt('destructive', '.splitbrief/state.json', 50, 2);
    expect(fit.beside?.rows).toEqual([true, false, true]);
    expect(fit.beside?.width).toBeGreaterThanOrEqual(ROW_PAGE_CELLS);
    expect(fit.scroll?.lines.slice(0, 2)).toEqual(['.splitbrief/', 'state.json']);
  });

  it.each([
    ['write src/features/workflow/prompt-rows/confirm-panel.ts', 'write src/features/workflow/pr…'],
    [
      'write src/features/workflow/components/approval-prompt/confirm-panel-long-name.key',
      'write src/features/workflow/co…',
    ],
  ])(
    'take the row a wrapped title leaves when its mark rides on one row: %s at 37 columns in 3 rows',
    (actionDescription, firstLine) => {
      expect(fitAt('write_out_of_scope', actionDescription, 37, 3)).toMatchObject({
        titleRows: 1,
        subject: [firstLine],
        options: 1,
        mark: { slot: 'title' },
        gaps: { title: false, options: false, legend: false },
      });
    },
  );
});
