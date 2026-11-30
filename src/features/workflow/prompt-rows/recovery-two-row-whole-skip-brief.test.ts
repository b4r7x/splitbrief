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

const compact = (text: string): string => text.replace(/[\s▌|]+/gu, '');

/** The words of the Skip brief rows, without the list mark and the page mark at their ends. */
function skipBriefWords(panel: string): string {
  const rows = panel.split('\n');
  const start = rows.findIndex((row) => row.includes('Skip brief'));
  return compact(
    rows
      .slice(start)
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

it.each([
  { halt: 'long question', cols: 51 },
  { halt: 'short question', cols: 51 },
  { halt: 'four-action dependency', cols: 51 },
  { halt: 'two-action dependency', cols: 50 },
  { halt: 'two-action dependency', cols: 51 },
] as const)(
  'shows the whole Skip brief consequence beside its list mark on a two-row panel of the $halt halt at $cols columns',
  ({ halt, cols }) => {
    const issue = halts[halt];
    const actions = recoveryMenuRows(issue, briefs, false);
    const selected = actions.findIndex((action) => action.name === 'Skip brief');
    expect(selected).toBeGreaterThanOrEqual(0);
    const width = getChromeContentWidth(cols);
    const fit = fitRecoveryMenu({
      issue,
      width,
      boxRows: 2,
      actions,
      selected,
      focused: true,
      reviewNone: false,
      stepReadsNone: false,
      commandDraft: false,
      composerEmpty: true,
      offset: 0,
    });
    const panel = stripAnsiStyles(
      renderToString(
        createElement(RecoveryMenuPanel, { fit, width, height: 2, selected, focused: true }),
        { columns: width },
      ),
    );
    expect(panel, panel).toMatch(/[↑↓]/u);
    expect(skipBriefWords(panel), panel).toContain(
      compact('s  Skip brief  undoes brief file changes and ends with nothing built'),
    );
  },
);
