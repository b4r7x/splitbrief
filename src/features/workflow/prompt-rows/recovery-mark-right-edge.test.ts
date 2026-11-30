import { expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'ink';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { RecoveryMenuPanel } from '../components/recovery-menu.js';
import { EMPTY_BRIEFS } from '../../../core/run-view/briefs.js';
import { buildDependencyBlockedRecoveryIssue } from '../../../engine/orchestrator/recovery/builders/brief-blocked.js';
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
};

const ALL = ['menu, empty', 'menu, typed', 'correction, empty', 'correction, typed'] as const;
const CORRECTION = ['correction, empty', 'correction, typed'] as const;
const MENU = ['menu, empty', 'menu, typed'] as const;

/** Panels that show a list mark and a page key on two action rows, the selected action alone. */
const panels = (
  [
    ['long question', 'Skip brief', 46, 3, ALL],
    ['long question', 'Skip brief', 46, 4, ALL],
    ['long question', 'Skip brief', 47, 3, MENU],
    ['long question', 'Skip brief', 47, 4, ALL],
    ['long question', 'Decide for me', 54, 2, CORRECTION],
    ['long question', 'Decide for me', 55, 2, CORRECTION],
    ['short question', 'Skip brief', 46, 3, ALL],
    ['short question', 'Skip brief', 46, 4, ALL],
    ['short question', 'Skip brief', 47, 3, MENU],
    ['short question', 'Skip brief', 47, 4, ALL],
    ['short question', 'Decide for me', 54, 2, CORRECTION],
    ['short question', 'Decide for me', 55, 2, CORRECTION],
    ['four-action dependency', 'Skip brief', 42, 3, ALL],
    ['four-action dependency', 'Skip brief', 42, 4, ALL],
    ['four-action dependency', 'Skip brief', 43, 3, ALL],
    ['four-action dependency', 'Skip brief', 43, 4, ALL],
    ['two-action dependency', 'Skip brief', 42, 3, ALL],
    ['two-action dependency', 'Skip brief', 42, 4, ALL],
    ['two-action dependency', 'Skip brief', 43, 3, ALL],
    ['two-action dependency', 'Skip brief', 43, 4, ALL],
    ['two-action dependency', 'Skip brief', 44, 2, ALL],
    ['two-action dependency', 'Skip brief', 49, 2, ALL],
    ['two-action dependency', 'Skip brief', 62, 2, ALL],
  ] as const
).flatMap(([halt, action, cols, boxRows, focuses]) =>
  focuses.map((focus) => ({ halt, action, cols, boxRows, focus })),
);

const LIST_MARK = /[↑↓]+(?: more)?(?: · tab)?$/u;
const PAGE_KEY = /\b(?:pgup\/pgdn|pgup|pgdn)(?: (?:question|details))?$/u;

it.each(panels)(
  'ends the list mark and the page key in one column with $action selected on a $boxRows-row panel of the $halt halt at $cols columns ($focus composer)',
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
    const listMarkRows = body.filter((row) => LIST_MARK.test(row));
    const pageKeyRows = body.filter((row) => PAGE_KEY.test(row));
    expect(listMarkRows, panel).not.toHaveLength(0);
    expect(pageKeyRows, panel).not.toHaveLength(0);
    const ends = new Set([...listMarkRows, ...pageKeyRows].map(getTerminalCellWidth));
    expect([...ends], panel).toHaveLength(1);
  },
);
