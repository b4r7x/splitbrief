import { afterEach, beforeEach, expect, it } from 'vitest';
import { makeTask } from '#testing/helpers/factories/task.js';
import { buildRetryExhaustedRecoveryIssue } from '../../src/engine/orchestrator/recovery/builders/retry.js';
import { runViewStore } from '../../src/stores/workflow/run-view.js';
import { getTerminalCellWidth } from '../../src/utils/display-text/width.js';
import { panelProblems } from './panel-cut-rule.js';

const ACTION = '▌ s  Skip brief  undoes brief file changes and ends with nothing built ↑↓';
const CUT_ACTION = '▌ s  Skip brief  undoes brief file changes and ends with nothing… ↑↓';
const BOTH_PROBLEMS = [
  expect.stringMatching(/^facts hidden with no mark: /u),
  'actions hidden with no ↓ more: "r Try again", "d Decide for me", "a End run"',
];

beforeEach(() => {
  const task = makeTask({ id: 'T001', title: 'Read a stored stop' });
  const brief = { id: task.id, title: task.title, status: 'pending' as const };
  runViewStore.__testReset({
    halt: {
      issue: buildRetryExhaustedRecoveryIssue({
        id: 'rec-question',
        task,
        phase: 'implementing',
        attempts: 3,
        question: 'Which file holds the locales?',
        allowRetryOverride: true,
        createdAt: '2026-10-11T00:00:00.000Z',
      }),
      at: { kind: 'brief', taskId: task.id, attempt: 3 },
    },
    briefs: {
      tasks: [brief],
      taskMap: new Map([[brief.id, brief]]),
      currentTask: 1,
      totalTasks: 1,
    },
  });
});

afterEach(() => runViewStore.__testReset());

/** A workflow frame with the panel rows between the dividers and the composer under them. */
function frame(cols: number, panel: readonly string[]): string[] {
  const divider = '─'.repeat(cols);
  return [
    ' ● Plan → ✗ Build → ○ Review',
    divider,
    ...panel.map((row) => ` ${row}`),
    divider,
    ` ╭${'─'.repeat(cols - 4)}╮`,
  ];
}

/** The columns that leave the row no free cell: one gutter cell on each side. */
const fullCols = (row: string): number => getTerminalCellWidth(row) + 2;

it.each(['pgdn', 'pgup', 'pgup/pgdn'])(
  'counts a bare %s and a bare ↑↓ as the marks of a full one-row panel with the selected action whole',
  (key) => {
    const row = `${key} ${ACTION}`;
    expect(panelProblems(frame(fullCols(row), [row]), fullCols(row))).toEqual([]);
  },
);

it.each([
  { place: 'before the selected action', row: `pgdn  ${ACTION}` },
  { place: 'at the row end', row: `pgdn ${ACTION}` },
])('keeps both problems when the one row has a free cell $place', ({ row }) => {
  const cols = fullCols(`pgdn ${ACTION}`) + 1;
  expect(panelProblems(frame(cols, [row]), cols)).toEqual(BOTH_PROBLEMS);
});

it('keeps both problems on a two-row panel with a bare pgdn and a bare ↑↓', () => {
  const row = `pgdn ${ACTION}`;
  const cols = fullCols(row);
  expect(panelProblems(frame(cols, ['Needs you · T001 needs your answer', row]), cols)).toEqual(
    BOTH_PROBLEMS,
  );
});

it('keeps both problems when the full one row cuts the selected action', () => {
  const row = `pgup/pgdn ${CUT_ACTION}`;
  expect(panelProblems(frame(fullCols(row), [row]), fullCols(row))).toEqual(BOTH_PROBLEMS);
});
