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
const MENU = [true];
const CORRECTION = [false];
const BOTH = [true, false];

/**
 * The panels where the action shows whole and the page key fits once the end cells give way. The
 * 2-row panel at 47 columns with Skip brief is not one: there the action needs 3 rows, so it keeps
 * its words and the summary's page key gives way.
 */
const panels = [
  ...(['long question', 'short question'] as const).flatMap((halt) => [
    { halt, cols: 45, boxRows: 3, action: 'Skip brief', menu: CORRECTION },
    { halt, cols: 46, boxRows: 2, action: 'Decide for me', menu: MENU },
    { halt, cols: 46, boxRows: 3, action: 'Skip brief', menu: BOTH },
    { halt, cols: 46, boxRows: 4, action: 'Skip brief', menu: BOTH },
    { halt, cols: 47, boxRows: 2, action: 'Decide for me', menu: MENU },
    { halt, cols: 47, boxRows: 3, action: 'Skip brief', menu: MENU },
    { halt, cols: 47, boxRows: 4, action: 'Skip brief', menu: BOTH },
    { halt, cols: 55, boxRows: 2, action: 'Skip brief', menu: CORRECTION },
    { halt, cols: 56, boxRows: 2, action: 'Skip brief', menu: CORRECTION },
  ]),
  ...([55, 56] as const).map((cols) => ({
    halt: 'four-action dependency' as const,
    cols,
    boxRows: 2,
    action: 'Skip brief',
    menu: CORRECTION,
  })),
  ...([54, 55] as const).map((cols) => ({
    halt: 'two-action dependency' as const,
    cols,
    boxRows: 2,
    action: 'Skip brief',
    menu: CORRECTION,
  })),
].flatMap(({ menu, ...panel }) =>
  menu.flatMap((focused) =>
    [true, false].map((composerEmpty) => ({
      ...panel,
      focused,
      composerEmpty,
      focus: `${focused ? 'menu' : 'correction'}, ${composerEmpty ? 'empty' : 'typed'} composer`,
    })),
  ),
);

const compact = (text: string): string => text.replace(/[\s▌|]+/gu, '');

/** The panel's words, without the list mark, the page mark and the badge at the row ends. */
function panelWords(rows: readonly string[]): string {
  return compact(
    rows
      .map((row) =>
        row
          .trimEnd()
          .replace(/ +[↑↓]+(?: more)?$/u, '')
          .replace(/ +(?:… +)?(?:\d+ more lines? )?(?:pgup\/pgdn|pgup|pgdn)(?: question)?$/u, '')
          .replace(/ +[↑↓]+(?: more)?$/u, '')
          .replace(/ {2,}recommended$/u, ''),
      )
      .join(''),
  );
}

it.each(panels)(
  'names the page key beside the whole $action on a $boxRows-row panel of the $halt halt at $cols columns ($focus)',
  ({ halt, cols, boxRows, action, focused, composerEmpty }) => {
    const issue = halts[halt];
    const actions = recoveryMenuRows(issue, briefs, false);
    const selected = actions.findIndex((item) => item.name === action);
    const item = actions[selected];
    if (item === undefined) throw new Error(`The ${halt} halt has no ${action} action`);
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
      composerEmpty,
      offset: 0,
    });
    const panel = stripAnsiStyles(
      renderToString(
        createElement(RecoveryMenuPanel, { fit, width, height: boxRows, selected, focused }),
        { columns: width },
      ),
    );
    const body = panel.split('\n').slice(0, fit.legend === undefined ? boxRows : boxRows - 1);
    expect(body.join('\n'), panel).toMatch(/\bpgdn\b/u);
    expect(body.join('\n'), panel).toMatch(/[↑↓]/u);
    expect(panelWords(body), panel).toContain(
      compact(`${item.key ?? ''}${item.name}${item.description ?? ''}`),
    );
  },
);
