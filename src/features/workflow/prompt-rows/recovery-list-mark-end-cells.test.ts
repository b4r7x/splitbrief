import { expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'ink';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { RecoveryMenuPanel } from '../components/recovery-menu.js';
import { EMPTY_BRIEFS } from '../../../core/run-view/briefs.js';
import { buildDependencyBlockedRecoveryIssue } from '../../../engine/orchestrator/recovery/builders/brief-blocked.js';
import { buildRetryExhaustedRecoveryIssue } from '../../../engine/orchestrator/recovery/builders/retry.js';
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

const LIST_MARK = / ↑↓ *$/mu;

/**
 * Two-row panels where Skip brief needs more cells than its rows have. The words are the ones the
 * panel showed before the rows kept end cells after the list mark; the marks are the ones it shows.
 */
const panels = [
  ...(['long question', 'short question'] as const).flatMap((halt) =>
    (
      [
        [43, 's  Skip brief  undoes brief file changes and ends'],
        [44, 's  Skip brief  undoes brief file changes and ends wit'],
        [48, 's  Skip brief  undoes brief file changes and ends with nothing'],
        [49, 's  Skip brief  undoes brief file changes and ends with nothing'],
        [50, 's  Skip brief  undoes brief file changes and ends with nothing b'],
      ] as const
    ).map(([cols, words]) => ({ halt, cols, words, marks: [LIST_MARK] })),
  ),
  {
    halt: 'four-action dependency' as const,
    cols: 50,
    words: 's  Skip brief  undoes brief file changes and ends with nothing b',
    marks: [LIST_MARK],
  },
  ...(
    [
      [44, 's  Skip brief  undoes brief file changes and'],
      [49, 's  Skip brief  undoes brief file changes and ends'],
    ] as const
  ).map(([cols, words]) => ({
    halt: 'two-action dependency' as const,
    cols,
    words,
    marks: [/ ↓ *$/mu, / … pgdn *$/mu],
  })),
].flatMap((panel) =>
  [true, false].flatMap((focused) =>
    [true, false].map((composerEmpty) => ({
      ...panel,
      focused,
      composerEmpty,
      focus: `${focused ? 'menu' : 'correction'}, ${composerEmpty ? 'empty' : 'typed'} composer`,
    })),
  ),
);

const compact = (text: string): string => text.replace(/[\s▌|]+/gu, '');

/** The panel's words, without the list mark, the page mark, the badge and the cut at the row ends. */
function panelWords(rows: readonly string[]): string {
  return compact(
    rows
      .map((row) =>
        row
          .trimEnd()
          .replace(/ +[↑↓]+(?: more)?$/u, '')
          .replace(/ +(?:… +)?(?:\d+ more lines? )?(?:pgup\/pgdn|pgup|pgdn)(?: question)?$/u, '')
          .replace(/ +[↑↓]+(?: more)?$/u, '')
          .replace(/ {2,}recommended$/u, '')
          .replace(/…$/u, ''),
      )
      .join(''),
  );
}

it.each(panels)(
  'shows "$words" of Skip brief beside its list mark on a 2-row panel of the $halt halt at $cols columns ($focus)',
  ({ halt, cols, words, marks, focused, composerEmpty }) => {
    const issue = halts[halt];
    const actions = recoveryMenuRows(issue, briefs, false);
    const selected = actions.findIndex((item) => item.name === 'Skip brief');
    const width = getChromeContentWidth(cols);
    const fit = fitRecoveryMenu({
      issue,
      width,
      boxRows: 2,
      actions,
      selected,
      focused,
      reviewNone: false,
      stepReadsNone: false,
      commandDraft: false,
      composerEmpty,
      offset: 0,
    });
    const panel = stripAnsiStyles(
      renderToString(
        createElement(RecoveryMenuPanel, { fit, width, height: 2, selected, focused }),
        { columns: width },
      ),
    );
    const body = panel.split('\n');
    expect(body, panel).toHaveLength(2);
    expect(panelWords(body), panel).toContain(compact(words));
    for (const mark of marks) expect(panel).toMatch(mark);
  },
);
