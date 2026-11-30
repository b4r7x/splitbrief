import { expect, it } from 'vitest';
import { makeKey } from '#testing/helpers/factories/key.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { aloneActionLines } from '#testing/helpers/recovery-action-rows.js';
import { planListRows } from '../../../components/list-row/plan.js';
import { EMPTY_BRIEFS } from '../../../core/run-view/briefs.js';
import { buildRetryExhaustedRecoveryIssue } from '../../../engine/orchestrator/recovery/builders/retry.js';
import { getChromeContentWidth } from '../layout/chrome-rows.js';
import { clampWorkflowPromptRows } from '../layout/rect.js';
import { recoveryMenuRows } from '../recovery/menu-label.js';
import { recoveryPromptSummaryRows } from '../recovery/prompt-text.js';
import { type PromptBodyLine, promptBodyRows } from './body.js';
import { fitRecoveryMenu } from './recovery.js';

const LONG_QUESTION = `${'greet.ts needs a locale table, but the brief names no locale source. '.repeat(4)}Which file holds the locales?`;
const SHORT_QUESTION = 'Which file holds the locales?';
const VIEWPORTS = [
  [60, 12],
  [60, 18],
  [80, 11],
  [80, 24],
  [100, 20],
] as const;
const ACTIONS = ['Try again', 'Decide for me', 'Skip brief', 'End run'];

const cases = VIEWPORTS.flatMap(([cols, rows]) =>
  ACTIONS.flatMap((name) => [
    { cols, rows, name, length: 'long', question: LONG_QUESTION },
    { cols, rows, name, length: 'short', question: SHORT_QUESTION },
  ]),
);

function text(row: PromptBodyLine): string {
  if (row.kind === 'headline') return row.row.text;
  if (row.kind === 'facts-grid-pair') return `${row.left} ${row.right}`;
  if (row.kind === 'blank') return '';
  return row.text;
}

function compact(words: string): string {
  return words.replace(/\s+/gu, '');
}

it.each(cases)(
  'allocates $cols×$rows to $name and the $length question',
  ({ cols, rows, name, question }) => {
    const task = makeTask({ id: 'T001', title: 'Read a stored stop' });
    const issue = buildRetryExhaustedRecoveryIssue({
      id: 'rec-question',
      task,
      phase: 'implementing',
      attempts: 3,
      question,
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
    expect(actions.map((action) => action.name)).toEqual(ACTIONS);
    const selected = ACTIONS.indexOf(name);
    const width = getChromeContentWidth(cols);
    const innerWidth = width - 4;
    const fullActions = planListRows(actions, { width: innerWidth });
    const fullSummary = promptBodyRows(recoveryPromptSummaryRows(issue, innerWidth), innerWidth);
    const boxRows = clampWorkflowPromptRows({
      rows,
      inputRows: 3,
      feedbackRows: 0,
      promptRows: fullActions.length + fullSummary.length + 4,
    });
    const input = {
      issue,
      width,
      boxRows,
      actions,
      selected,
      focused: true,
      reviewNone: false,
      stepReadsNone: false,
      commandDraft: false,
      composerEmpty: true,
    };
    const fit = fitRecoveryMenu({ ...input, offset: 0 });
    const bodyRows = boxRows - (fit.framed ? 2 : 0) - Number(fit.legend !== undefined);
    const picked = fit.actionWindow.flatMap((slot) =>
      slot.kind === 'item' && slot.item.row === selected ? [slot] : [],
    );
    const fullPicked = fullActions.filter((line) => line.row === selected);
    const shownAlone = fit.actionWindow.every(
      (slot) => slot.kind !== 'item' || slot.item.row === selected,
    );
    const selectedLines = shownAlone
      ? aloneActionLines(actions, selected, innerWidth, bodyRows)
      : fullPicked;
    const words = (lines: typeof fullActions) =>
      compact(lines.map((line) => line.name + line.description).join(''));
    expect.soft(words(picked.map((slot) => slot.item))).toBe(words(fullPicked));
    expect.soft(picked.every((slot) => slot.clippedRows === undefined)).toBe(true);
    expect
      .soft(picked.map((slot) => slot.item.trailing))
      .toEqual(selectedLines.map((line) => line.trailing));

    const summary = fit.summary.rows.map(text);
    const firstQuestion = fullSummary.find((row) => text(row).trimStart().startsWith('Question:'));
    if (firstQuestion === undefined) throw new Error('The saved halt has no question row');
    const questionStart = fullSummary.indexOf(firstQuestion);
    const questionRows = fullSummary
      .slice(questionStart)
      .findIndex(
        (row, index) => index > 0 && (row.kind !== 'facts-line' || row.continuation !== true),
      );
    if (bodyRows - selectedLines.length >= 2) {
      expect.soft(summary).toContain('Needs you · T001 needs your answer');
      const cutRow = (summary.at(-1) ?? '').trim();
      expect
        .soft(
          summary.includes(text(firstQuestion)) ||
            (fit.summary.inlineMark?.row === summary.length - 1 &&
              cutRow.includes(' ') &&
              text(firstQuestion).trim().startsWith(cutRow)),
          summary.join('\n'),
        )
        .toBe(true);
    }
    if (1 + questionRows + selectedLines.length <= bodyRows) {
      expect.soft(compact(summary.join(''))).toContain(compact(`Question: ${question}`));
    }

    const summaryCut = fullSummary.some(
      (row) => row.kind !== 'blank' && !summary.includes(text(row)),
    );
    const actionsCut =
      fit.actionWindow.filter((slot) => slot.kind === 'item').length < fullActions.length;
    if (summaryCut || actionsCut) {
      expect.soft(summary.every((row) => row.trim().length > 0)).toBe(true);
      expect.soft(summary.length + fit.actionWindow.length + Number(fit.divided)).toBe(bodyRows);
    }
    if (summaryCut) {
      expect
        .soft(
          [
            ...summary,
            fit.summary.inlineMark?.text,
            ...fit.actionWindow.map((slot) => (slot.kind === 'item' ? slot.cutMark : '')),
            fit.legend,
          ].join(' '),
        )
        .toContain('pgdn');
      const next = fit.keys.page?.read('', makeKey({ pageDown: true }));
      expect(next).toBeGreaterThan(0);
      if (next === undefined || next === null) return;
      const page = fitRecoveryMenu({ ...input, offset: next });
      expect.soft(page.summary.rows.map(text)).not.toEqual(summary);
      const previous = page.keys.page?.read('', makeKey({ pageUp: true }));
      expect.soft(previous).toBe(0);
      expect
        .soft(fitRecoveryMenu({ ...input, offset: previous ?? next }).summary.rows)
        .toEqual(fit.summary.rows);
    }
  },
);
