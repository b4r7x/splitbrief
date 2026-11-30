import { expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'ink';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { RecoveryMenuPanel } from '../components/recovery-menu.js';
import { EMPTY_BRIEFS } from '../../../core/run-view/briefs.js';
import { buildDependencyBlockedRecoveryIssue } from '../../../engine/orchestrator/recovery/builders/brief-blocked.js';
import { buildRetryExhaustedRecoveryIssue } from '../../../engine/orchestrator/recovery/builders/retry.js';
import { LIST_ROW_GAP } from '../../../components/list-row/fit.js';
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
const halts = {
  'long question': buildRetryExhaustedRecoveryIssue({
    id: 'rec-question',
    task,
    phase: 'implementing',
    attempts: 3,
    question: QUESTION,
    allowRetryOverride: true,
    createdAt: '2026-10-11T00:00:00.000Z',
  }),
  dependency: buildDependencyBlockedRecoveryIssue({
    id: 'rec-dependency',
    task,
    blockedByTasks: [
      makeTask({ id: 'T002', title: 'Prepare the locale source', status: 'skipped' }),
    ],
    createdAt: '2026-10-11T00:00:00.000Z',
  }),
};

/**
 * Short panels without a key legend while the input holds focus. The selected action keeps its
 * `recommended` badge right before the list mark, and blank cells stand between its words and the
 * badge.
 */
const panels = (
  [
    ['long question', 'Try again', 42, 3],
    ['dependency', 'Skip brief', 98, 2],
    ['dependency', 'Skip brief', 102, 2],
  ] as const
).flatMap(([halt, action, cols, boxRows]) =>
  [true, false].map((composerEmpty) => ({ halt, action, cols, boxRows, composerEmpty })),
);

const BADGE_AND_MARK = /\S( +)recommended ([↑↓]+)( more)?( · tab)?(?= {2}… |$)/u;

it.each(panels)(
  'shows the longest list mark its row holds beside the recommended badge while the input has focus, with $action selected on a $boxRows-row panel of the $halt halt at $cols columns (empty composer: $composerEmpty)',
  ({ halt, action, cols, boxRows, composerEmpty }) => {
    const issue = halts[halt];
    const actions = recoveryMenuRows(issue, briefs, false);
    const selected = actions.findIndex((item) => item.name === action);
    const width = getChromeContentWidth(cols);
    const fit = fitRecoveryMenu({
      issue,
      width,
      boxRows,
      actions,
      selected,
      focused: false,
      reviewNone: false,
      stepReadsNone: false,
      commandDraft: false,
      composerEmpty,
      offset: 0,
    });
    const panel = stripAnsiStyles(
      renderToString(
        createElement(RecoveryMenuPanel, { fit, width, height: boxRows, selected, focused: false }),
        { columns: width },
      ),
    );
    expect(fit.legend, panel).toBeUndefined();
    const marks = panel.split('\n').flatMap((line) => {
      const match = BADGE_AND_MARK.exec(line.trimEnd());
      if (match === null) return [];
      const [, gap = '', arrows = '', more = '', tab = ''] = match;
      const shown = arrows + more + tab;
      // The badge keeps its gap after the words; every blank cell beyond it can hold the mark.
      const room = getTerminalCellWidth(shown) + gap.length - LIST_ROW_GAP;
      const longest = [`${arrows} more · tab`, `${arrows} more`, arrows].find(
        (mark) => getTerminalCellWidth(mark) <= room,
      );
      return [{ shown, longest }];
    });
    expect(marks, panel).toHaveLength(1);
    expect(
      marks.map(({ shown }) => shown),
      panel,
    ).toEqual(marks.map(({ longest }) => longest));
  },
);
