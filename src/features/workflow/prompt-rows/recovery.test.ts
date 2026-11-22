import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import {
  makeContractRecoveryIssue,
  makeRecoveryIssue,
} from '#testing/helpers/factories/recovery.js';
import { renderFeature } from '#testing/helpers/ink.js';
import { PLAN_CORRECTION_GOES_AGAIN } from '../../../core/recovery/causes.js';
import { EMPTY_BRIEFS } from '../../../core/run-view/briefs.js';
import { RecoveryMenu } from '../components/recovery-menu.js';
import { fitRecoveryMenu, getRecoveryPromptRows } from './recovery.js';
import { clipPromptBodyRows, countPromptBodyRows, promptBodyRows } from './body.js';
import { recoveryPromptSummaryRows } from '../recovery/prompt-text.js';
import { planListRows } from '../../../components/list-row/plan.js';
import { recoveryMenuRows } from '../recovery/menu-label.js';
import { getChromeContentWidth } from '../layout/chrome-rows.js';
import { clampWorkflowPromptRows } from '../layout/rect.js';

const LONG_TEXT = `${'greet.ts needs a locale table, but the brief names no locale source. '.repeat(4)}Which file?`;
const CONTRACT_ERRORS = [
  'The check command contains a shell operator. Choose a single command.',
  'Wrong or missing value in verdict.',
];

function contractMenu(seat: 'planner' | 'reviewer', details: string[], cols: number, rows: number) {
  const issue = makeContractRecoveryIssue(seat, details);
  const clampedBoxRows = clampWorkflowPromptRows({
    rows,
    inputRows: 3,
    feedbackRows: 1,
    promptRows: getRecoveryPromptRows(issue, cols),
  });
  const onResolve = vi.fn();
  const ui = renderFeature(
    createElement(RecoveryMenu, {
      issue,
      width: getChromeContentWidth(cols),
      clampedBoxRows,
      focused: true,
      onFocusChange: () => {},
      onResolve,
    }),
    { cols, rows },
  );
  const summary = stripAnsiStyles(ui.lastFrame())
    .split('\n')
    .map((line) => (line.split(/[│|]/u)[1] ?? line).trim());
  return { ui, summary, issue, clampedBoxRows, onResolve };
}

describe('getRecoveryPromptRows', () => {
  it.each([36, 126])('ignores empty detail lines at %s columns', (cols) => {
    const issue = makeRecoveryIssue({ details: ['First\n\nsecond'] });
    const withoutEmptyLine = makeRecoveryIssue({ ...issue, details: ['First\nsecond'] });
    expect(getRecoveryPromptRows(issue, cols)).toBe(getRecoveryPromptRows(withoutEmptyLine, cols));
  });

  it.each([
    [36, 30, 7, 16],
    [126, 120, 5, 12],
  ])('measures the rendered summary at %s columns', (cols, width, summaryRows, rows) => {
    const issue = makeRecoveryIssue();
    expect(getRecoveryPromptRows(issue, cols)).toBe(rows);
    expect(countPromptBodyRows(recoveryPromptSummaryRows(issue, width), width)).toBe(summaryRows);
  });

  it.each([
    [36, 14],
    [126, 9],
  ])('measures a wrapping fact-free headline at %s columns', (cols, rows) => {
    const issue = makeRecoveryIssue({
      reason: 'seat-protocol-error',
      seat: 'review',
      message:
        'REVIEW answer needs repair because the answer did not include any usable evidence from the required checks for this brief',
      taskId: undefined,
      taskTitle: undefined,
      files: [],
      affectedTaskIds: [],
      details: [],
    });
    expect(getRecoveryPromptRows(issue, cols)).toBe(rows);
  });
});

describe('fitRecoveryMenu', () => {
  it.each([
    { label: 'PLAN', seat: 'planner', errors: 'one error', details: CONTRACT_ERRORS.slice(0, 1) },
    { label: 'PLAN', seat: 'planner', errors: 'several errors', details: CONTRACT_ERRORS },
    {
      label: 'REVIEW',
      seat: 'reviewer',
      errors: 'one error',
      details: CONTRACT_ERRORS.slice(0, 1),
    },
    { label: 'REVIEW', seat: 'reviewer', errors: 'several errors', details: CONTRACT_ERRORS },
  ] as const)(
    'shows the whole $label contract headline at 80 columns with $errors',
    ({ seat, details }) => {
      const { ui, summary, issue, clampedBoxRows } = contractMenu(seat, details, 80, 24);
      ui.unmount();

      expect(summary.slice(1, 3).join(' ')).toBe(`Seat down · ${issue.message}`);
      expect(summary[3]).toBe('');
      expect(summary.slice(4, 4 + details.length)).toEqual(details);
      expect(summary).toHaveLength(clampedBoxRows);
      expect(summary.some((line) => line.includes('End run'))).toBe(true);
    },
  );

  it('keeps the headline, the first fact, the cut count and selection at 60×18', async () => {
    const { ui, summary, issue, onResolve } = contractMenu(
      'reviewer',
      [
        'Wrong or missing value in verdict.',
        ...Array.from({ length: 4 }, (_, i) => `Error ${i + 2}.`),
      ],
      60,
      18,
    );
    try {
      expect.soft(summary.slice(1, 3).join(' ')).toBe(`Seat down · ${issue.message}`);
      expect
        .soft(summary.slice(3, 5))
        .toEqual(['Wrong or missing value in verdict.', '… 4 more lines']);
      ui.stdin.write('\u001b[B');
      await vi.waitFor(() =>
        expect(stripAnsiStyles(ui.lastFrame())).toMatch(/(?:▌|\|) a {2}End run/u),
      );
      ui.stdin.write('\r');
      await vi.waitFor(() => expect(onResolve).toHaveBeenCalledExactlyOnceWith('a'));
    } finally {
      ui.unmount();
    }
  });

  function fitMenu(issue: ReturnType<typeof makeRecoveryIssue>, width: number, boxRows: number) {
    const actionLines = planListRows(recoveryMenuRows(issue, EMPTY_BRIEFS, false), {
      width: Math.max(1, width - 4),
    });
    return fitRecoveryMenu({ issue, width, boxRows, actionLines });
  }

  function layout(width: number, boxRows: number) {
    const { summary, ...rest } = fitMenu(makeRecoveryIssue(), width, boxRows);
    return rest;
  }

  it('marks clipped contract text and facts beside the only summary row', () => {
    const issue = makeContractRecoveryIssue('reviewer', [
      'Wrong or missing value in verdict.',
      'The response is missing its evidence.',
    ]);
    const fit = fitMenu(issue, getChromeContentWidth(80), 3);
    const summary = clipPromptBodyRows(
      promptBodyRows(fit.summary, fit.innerWidth),
      fit.summaryRows,
    );

    expect(fit).toMatchObject({ summaryRows: 1, listRows: 2 });
    expect(summary).toEqual([
      expect.objectContaining({ kind: 'headline', mark: '… 3 more lines' }),
    ]);
  });

  it.each([
    [36, 5],
    [80, 3],
    [126, 3],
  ])('gives every row a place on a panel of its full height at %s columns', (cols, listRows) => {
    const issue = makeRecoveryIssue();
    const width = getChromeContentWidth(cols);
    const fit = fitMenu(issue, width, getRecoveryPromptRows(issue, cols));
    const summary = recoveryPromptSummaryRows(issue, width - 4);
    expect(fit).toEqual({
      innerWidth: width - 4,
      framed: true,
      summary,
      summaryRows: countPromptBodyRows(summary, width - 4),
      legend: true,
      divided: true,
      listRows,
    });
  });

  it.each([
    [1, { framed: false, summaryRows: 0, legend: false, divided: false, listRows: 1 }],
    [2, { framed: false, summaryRows: 1, legend: false, divided: false, listRows: 1 }],
    [3, { framed: false, summaryRows: 1, legend: false, divided: false, listRows: 2 }],
    [4, { framed: false, summaryRows: 1, legend: true, divided: false, listRows: 2 }],
    [5, { framed: false, summaryRows: 1, legend: true, divided: false, listRows: 3 }],
    [6, { framed: true, summaryRows: 1, legend: true, divided: false, listRows: 2 }],
    [8, { framed: true, summaryRows: 2, legend: true, divided: false, listRows: 3 }],
    [9, { framed: true, summaryRows: 2, legend: true, divided: true, listRows: 3 }],
  ])(
    'keeps the action rows before the summary and the chrome on a %s-row panel',
    (boxRows, kept) => {
      expect(layout(76, boxRows)).toEqual({ innerWidth: 72, ...kept });
    },
  );

  it('shows every action of a 4-action halt with a long summary on an 8-row panel', () => {
    const issue = makeRecoveryIssue({
      availableActions: ['retry-same-worker', 'switch-seat', 'skip-current-task', 'end-run'],
      details: [
        'npm test failed in src/auth/session.test.ts',
        'Expected the session to expire after 30 minutes',
        'Received a session that never expires',
        'Implementer said: I changed the expiry, but the clock is frozen in the test',
      ],
    });
    const { summary, ...fit } = fitMenu(issue, 56, 8);

    expect(fit).toEqual({
      innerWidth: 52,
      framed: true,
      summaryRows: 1,
      legend: true,
      divided: false,
      listRows: 4,
    });
  });

  it.each([
    ['Planner said: ', 4, 8],
    ['Planner said: ', 4, 9],
    [PLAN_CORRECTION_GOES_AGAIN, 3, 8],
  ] as const)(
    'gives up the border before the row that starts with %s on a %i-action halt of %i rows',
    (asked, actions, boxRows) => {
      const issue = makeRecoveryIssue({
        details:
          asked === PLAN_CORRECTION_GOES_AGAIN
            ? [`Last error: ${LONG_TEXT}`, asked]
            : [`${asked}${LONG_TEXT}`, 'Last error: blocked', 'Attempts: 2'],
        availableActions:
          actions === 4
            ? ['retry-same-worker', 'decide-for-me', 'skip-current-task', 'end-run']
            : ['retry-same-worker', 'skip-current-task', 'end-run'],
      });
      const fit = fitMenu(issue, 76, boxRows);
      const shown = clipPromptBodyRows(
        promptBodyRows(fit.summary, fit.innerWidth),
        fit.summaryRows,
      );

      expect(fit).toMatchObject({ framed: false, legend: true, listRows: actions });
      expect(
        shown.some((row) => row.kind === 'facts-line' && row.text.trimStart().startsWith(asked)),
      ).toBe(true);
    },
  );

  it.each([2, 5])('keeps a text width of one cell on a %s-column panel', (width) => {
    expect(layout(width, 12)).toEqual({
      innerWidth: 1,
      framed: true,
      summaryRows: 1,
      legend: true,
      divided: false,
      listRows: 8,
    });
  });
});
