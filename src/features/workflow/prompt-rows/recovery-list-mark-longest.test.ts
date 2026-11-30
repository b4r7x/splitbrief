import { expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'ink';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { RecoveryMenuPanel } from '../components/recovery-menu.js';
import { EMPTY_BRIEFS } from '../../../core/run-view/briefs.js';
import { PLAN_CORRECTION_GOES_AGAIN } from '../../../core/recovery/causes.js';
import { buildDependencyBlockedRecoveryIssue } from '../../../engine/orchestrator/recovery/builders/brief-blocked.js';
import { buildPlanSessionHaltRecoveryIssue } from '../../../engine/orchestrator/recovery/builders/planner.js';
import { buildRetryExhaustedRecoveryIssue } from '../../../engine/orchestrator/recovery/builders/retry.js';
import { getTerminalCellWidth } from '../../../utils/display-text/width.js';
import { getChromeContentWidth } from '../layout/chrome-rows.js';
import { recoveryMenuRows } from '../recovery/menu-label.js';
import { fitRecoveryMenu } from './recovery.js';

const QUESTION = `${'greet.ts needs a locale table, but the brief names no locale source. '.repeat(4)}Which file holds the locales?`;
const task = makeTask({ id: 'T001', title: 'Read a stored stop' });
const brief = { id: task.id, title: task.title, status: 'pending' as const };
const briefs = {
  ...EMPTY_BRIEFS,
  tasks: [brief],
  taskMap: new Map([[brief.id, brief]]),
  currentTask: 1,
  totalTasks: 1,
};
const questionHalt = (question: string) =>
  buildRetryExhaustedRecoveryIssue({
    id: 'rec-question',
    task,
    phase: 'implementing',
    attempts: 3,
    question,
    allowRetryOverride: true,
    createdAt: '2026-10-11T00:00:00.000Z',
  });
const dependencyHalt = buildDependencyBlockedRecoveryIssue({
  id: 'rec-dependency',
  task,
  blockedByTasks: [makeTask({ id: 'T002', title: 'Prepare the locale source', status: 'skipped' })],
  createdAt: '2026-10-11T00:00:00.000Z',
});
const halts = {
  'long question': questionHalt(QUESTION),
  'short question': questionHalt('Which file holds the locales?'),
  'four-action dependency': {
    ...dependencyHalt,
    availableActions: questionHalt(QUESTION).availableActions,
  },
  'two-action dependency': dependencyHalt,
  'plan questions': buildPlanSessionHaltRecoveryIssue({
    id: 'rec-plan-questions',
    reason: 'plan-questions-exhausted',
    phase: 'planning',
    message: 'The planner asked a third round of questions; a session takes 2.',
    details: [
      'Which store keeps the greeting?',
      'Should the CLI print a trailing newline?',
      'Which locale is the default?',
      PLAN_CORRECTION_GOES_AGAIN,
    ],
    createdAt: '2026-10-11T00:00:00.000Z',
  }),
};

const ALL = ['menu, empty', 'menu, typed', 'correction, empty', 'correction, typed'] as const;
const CORRECTION = ['correction, empty', 'correction, typed'] as const;
const MENU = ['menu, empty', 'menu, typed'] as const;

/**
 * One action selected alone with a list mark, where the cut mark frees cells of the panel after the
 * list mark is planned: the end cells of every marked row (the cut mark on another row) or the badge
 * on the list mark's row. An unfocused panel without a key legend names tab after its list mark.
 */
const panels = (
  [
    ['four-action dependency', 'Skip brief', 42, 3, MENU],
    ['four-action dependency', 'Skip brief', 42, 4, ALL],
    ['four-action dependency', 'Skip brief', 43, 3, MENU],
    ['four-action dependency', 'Skip brief', 43, 4, ALL],
    ['two-action dependency', 'Skip brief', 42, 3, MENU],
    ['two-action dependency', 'Skip brief', 42, 4, ALL],
    ['short question', 'Skip brief', 42, 5, ALL],
    ['short question', 'Skip brief', 42, 6, ALL],
    ['four-action dependency', 'Skip brief', 42, 5, ALL],
    ['four-action dependency', 'Skip brief', 43, 5, ALL],
    ['two-action dependency', 'Skip brief', 42, 5, ALL],
    ['four-action dependency', 'Skip brief', 42, 2, MENU],
    ['four-action dependency', 'Skip brief', 58, 2, MENU],
    ['four-action dependency', 'Skip brief', 58, 3, MENU],
    ['four-action dependency', 'Skip brief', 58, 4, ALL],
    ['four-action dependency', 'Skip brief', 59, 2, MENU],
    ['four-action dependency', 'Skip brief', 59, 4, CORRECTION],
    ['four-action dependency', 'Skip brief', 60, 2, MENU],
    ['four-action dependency', 'Skip brief', 60, 4, CORRECTION],
    ['four-action dependency', 'Skip brief', 61, 2, MENU],
    ['four-action dependency', 'Skip brief', 61, 4, CORRECTION],
    ['four-action dependency', 'Skip brief', 62, 2, MENU],
    ['two-action dependency', 'Skip brief', 41, 2, MENU],
    ['two-action dependency', 'Skip brief', 58, 2, MENU],
    ['two-action dependency', 'Skip brief', 58, 4, CORRECTION],
    ['two-action dependency', 'Skip brief', 59, 2, MENU],
    ['two-action dependency', 'Skip brief', 59, 4, CORRECTION],
    ['two-action dependency', 'Skip brief', 60, 2, MENU],
    ['two-action dependency', 'Skip brief', 60, 4, CORRECTION],
    ['two-action dependency', 'Skip brief', 61, 2, MENU],
    ['two-action dependency', 'Skip brief', 61, 4, CORRECTION],
    ['four-action dependency', 'Skip brief', 40, 2, MENU],
    ['four-action dependency', 'Skip brief', 41, 2, MENU],
    ['four-action dependency', 'Skip brief', 43, 2, MENU],
    ['two-action dependency', 'Skip brief', 40, 2, MENU],
    ['two-action dependency', 'Skip brief', 42, 2, MENU],
    ['plan questions', 'Send a correction', 46, 2, MENU],
    ['plan questions', 'Send a correction', 47, 2, MENU],
    ...[57, 58, 59, 60, 61].flatMap((cols) => [
      ['long question', 'Try again', cols, 2, CORRECTION] as const,
      ['long question', 'Try again', cols, 3, CORRECTION] as const,
    ]),
    ...[56, 57, 58, 59, 60].flatMap((cols) => [
      ['short question', 'Try again', cols, 2, CORRECTION] as const,
      ['short question', 'Try again', cols, 3, CORRECTION] as const,
    ]),
    ...[65, 66, 67, 68, 69].map(
      (cols) => ['plan questions', 'Send a correction', cols, 2, CORRECTION] as const,
    ),
  ] as const
).flatMap(([halt, action, cols, boxRows, focuses]) =>
  focuses.map((focus) => ({ halt, action, cols, boxRows, focus })),
);

const LIST_MARK = / ([↑↓]+)( more)?( · tab)?(?= {2}… |$)/u;
const PAGE_KEY = /\b(?:pgup\/pgdn|pgup|pgdn)(?: (?:question|details))?$/u;

it.each(panels)(
  'shows the longest list mark that fits its row with $action selected on a $boxRows-row panel of the $halt halt at $cols columns ($focus composer)',
  ({ halt, action, cols, boxRows, focus }) => {
    const issue = halts[halt];
    const actions = recoveryMenuRows(issue, briefs, false);
    const selected = actions.findIndex((item) => item.name === action);
    const focused = focus.startsWith('menu');
    const width = getChromeContentWidth(cols);
    const fit = fitRecoveryMenu({
      issue,
      width,
      boxRows,
      actions,
      selected,
      focused,
      reviewNone: false,
      stepReadsNone: false,
      commandDraft: false,
      composerEmpty: focus.endsWith('empty'),
      offset: 0,
    });
    const panel = stripAnsiStyles(
      renderToString(
        createElement(RecoveryMenuPanel, { fit, width, height: boxRows, selected, focused }),
        { columns: width },
      ),
    );
    const rows = panel.split('\n').map((row) => row.trimEnd());
    const body = fit.legend === undefined ? rows : rows.slice(0, -1);
    const tabForm = !focused && fit.legend === undefined ? ' · tab' : '';
    const marks = body.flatMap((row) => {
      const match = LIST_MARK.exec(row);
      if (match === null) return [];
      const [, arrows = '', more = '', tab = ''] = match;
      const shown = arrows + more + tab;
      const before = row.slice(0, match.index + 1);
      const room = before.length - before.trimEnd().length - 1 + getTerminalCellWidth(shown);
      const longest = [`${arrows} more${tabForm}`, `${arrows} more`, arrows].find(
        (mark) => getTerminalCellWidth(mark) <= room,
      );
      return [{ row, shown, longest }];
    });
    expect(marks, panel).toHaveLength(1);
    expect(
      marks.map(({ shown }) => shown),
      panel,
    ).toEqual(marks.map(({ longest }) => longest));
    const pageKeyRows = body.filter((line) => PAGE_KEY.test(line));
    expect(pageKeyRows, panel).not.toHaveLength(0);
    const ends = new Set(
      [...pageKeyRows, ...marks.map(({ row }) => row)].map(getTerminalCellWidth),
    );
    expect([...ends], panel).toHaveLength(1);
  },
);
