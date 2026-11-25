import { expect, it } from 'vitest';
import { makeTask } from '#testing/helpers/factories/task.js';
import { EMPTY_BRIEFS } from '../../../core/run-view/briefs.js';
import { buildRetryExhaustedRecoveryIssue } from '../../../engine/orchestrator/recovery/builders/retry.js';
import { getChromeContentWidth } from '../layout/chrome-rows.js';
import { recoveryMenuRows } from '../recovery/menu-label.js';
import { fitRecoveryMenu } from './recovery.js';

const QUESTION = `${'greet.ts needs a locale table, but the brief names no locale source. '.repeat(4)}Which file holds the locales?`;

it('review F1: Skip brief at 60x18 leaves the whole question and the headline above it', () => {
  const task = makeTask({ id: 'T001', title: 'Read a stored stop' });
  const issue = buildRetryExhaustedRecoveryIssue({
    id: 'rec-question',
    task,
    phase: 'implementing',
    attempts: 3,
    question: QUESTION,
    allowRetryOverride: true,
    createdAt: '2026-10-11T00:00:00.000Z',
  });
  const brief = { id: 'T001', title: task.title, status: 'pending' as const };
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
  const skip = actions.findIndex((action) => action.name === 'Skip brief');
  expect(actions[skip]?.description).toBe('undoes brief file changes and ends with nothing built');

  // The 60x18 run screen gives the halt panel 11 rows: 1 headline, 7 question rows, the 2 rows
  // Skip brief takes at the panel's width (its mark fits after "with nothing built") and the legend.
  const fit = fitRecoveryMenu({
    issue,
    width: getChromeContentWidth(60),
    boxRows: 11,
    actions,
    selected: skip,
    offset: 0,
    focused: true,
    reviewNone: false,
    stepReadsNone: false,
    commandDraft: false,
    composerEmpty: true,
  });
  const summary = fit.summary.rows
    .map((row) =>
      row.kind === 'headline'
        ? row.row.text
        : row.kind === 'facts-line' || row.kind === 'message-line'
          ? row.text
          : '',
    )
    .join(' ')
    .replace(/\s+/gu, ' ');
  const items = fit.actionWindow.flatMap((slot) => (slot.kind === 'item' ? [slot.item] : []));

  expect(items.every((item) => item.row === skip)).toBe(true);
  expect(summary).toContain('Needs you · T001 needs your answer');
  expect(summary).toContain(`Question: ${QUESTION}`);
});
