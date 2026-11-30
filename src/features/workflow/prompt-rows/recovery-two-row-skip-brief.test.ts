import { expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'ink';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { RecoveryMenuPanel } from '../components/recovery-menu.js';
import { EMPTY_BRIEFS } from '../../../core/run-view/briefs.js';
import { buildRetryExhaustedRecoveryIssue } from '../../../engine/orchestrator/recovery/builders/retry.js';
import { getChromeContentWidth } from '../layout/chrome-rows.js';
import { recoveryMenuRows } from '../recovery/menu-label.js';
import { fitRecoveryMenu } from './recovery.js';

const LONG_QUESTION = `${'greet.ts needs a locale table, but the brief names no locale source. '.repeat(4)}Which file holds the locales?`;
const SKIP_BRIEF = 2;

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
          .replace(/ +[↑↓]+(?: more)?$/u, ''),
      )
      .join(''),
  );
}

it.each([50, 51].flatMap((cols) => ['long', 'short'].map((length) => ({ cols, length }))))(
  'keeps "ends with nothing" of the Skip brief consequence on a two-row panel at $cols columns with the $length question',
  ({ cols, length }) => {
    const task = makeTask({ id: 'T001', title: 'Read a stored stop' });
    const issue = buildRetryExhaustedRecoveryIssue({
      id: 'rec-question',
      task,
      phase: 'implementing',
      attempts: 3,
      question: length === 'long' ? LONG_QUESTION : 'Which file holds the locales?',
      allowRetryOverride: true,
      createdAt: '2026-10-11T00:00:00.000Z',
    });
    const brief = { id: task.id, title: task.title, status: 'pending' as const };
    const actions = recoveryMenuRows(
      issue,
      {
        ...EMPTY_BRIEFS,
        tasks: [brief],
        taskMap: new Map([[brief.id, brief]]),
        currentTask: 1,
        totalTasks: 1,
      },
      false,
    );
    expect(actions[SKIP_BRIEF]?.name).toBe('Skip brief');
    const width = getChromeContentWidth(cols);
    const fit = fitRecoveryMenu({
      issue,
      width,
      boxRows: 2,
      actions,
      selected: SKIP_BRIEF,
      focused: true,
      reviewNone: false,
      stepReadsNone: false,
      commandDraft: false,
      composerEmpty: true,
      offset: 0,
    });
    const panel = stripAnsiStyles(
      renderToString(
        createElement(RecoveryMenuPanel, {
          fit,
          width,
          height: 2,
          selected: SKIP_BRIEF,
          focused: true,
        }),
        { columns: width },
      ),
    );
    expect(skipBriefWords(panel), panel).toContain(
      compact('s  Skip brief  undoes brief file changes and ends with nothing'),
    );
  },
);
