import { expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'ink';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { RecoveryMenuPanel } from '../components/recovery-menu.js';
import { makeKey } from '#testing/helpers/factories/key.js';
import { aloneActionLines } from '#testing/helpers/recovery-action-rows.js';
import { planListRows } from '../../../components/list-row/plan.js';
import { buildDependencyBlockedRecoveryIssue } from '../../../engine/orchestrator/recovery/builders/brief-blocked.js';
import { buildPlanSessionHaltRecoveryIssue } from '../../../engine/orchestrator/recovery/builders/planner.js';
import { PLAN_CORRECTION_GOES_AGAIN } from '../../../core/recovery/causes.js';
import { clampWorkflowPromptRows } from '../layout/rect.js';
import { recoveryPromptSummaryRows } from '../recovery/prompt-text.js';
import { type PromptBodyLine, promptBodyRows } from './body.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { EMPTY_BRIEFS } from '../../../core/run-view/briefs.js';
import { buildRetryExhaustedRecoveryIssue } from '../../../engine/orchestrator/recovery/builders/retry.js';
import type { RecoveryAction } from '../../../core/schemas/enums.js';
import { getChromeContentWidth } from '../layout/chrome-rows.js';
import { recoveryMenuRows } from '../recovery/menu-label.js';
import { correctionActionFor } from '../recovery/actions.js';
import { fitRecoveryMenu, getRecoveryPromptRows } from './recovery.js';
import { navigateIndex } from '../../../utils/indexing.js';
import { PAGE_DOWN } from '../../../core/keybindings/scroll.js';

const PLANNER_QUESTIONS = [
  'Which store keeps the greeting?',
  'Should the CLI print a trailing newline?',
  'Which locale is the default?',
  'Does an empty name get an error or a default greeting?',
  'Should the greeting end with a full stop?',
  'Which exit code does a refused name give?',
  'Does the module export a default or a named function?',
  'Should the help text show an example?',
];
const QUESTION = `${'greet.ts needs a locale table, but the brief names no locale source. '.repeat(4)}Which file holds the locales?`;

it.each([
  { size: '60x9', boxRows: 2 },
  { size: '60x10', boxRows: 3 },
])(
  'Try again at $size names the page key of the cut question without a legend row',
  ({ boxRows }) => {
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
    const tryAgain = actions.findIndex((action) => action.name === 'Try again');
    expect(tryAgain).toBe(0);

    const fit = fitRecoveryMenu({
      issue,
      width: getChromeContentWidth(60),
      boxRows,
      actions,
      selected: tryAgain,
      offset: 0,
      focused: true,
      reviewNone: false,
      stepReadsNone: false,
      commandDraft: false,
      composerEmpty: true,
    });
    const painted = [
      fit.summary.inlineMark?.text ?? '',
      ...fit.summary.rows.map((row) =>
        row.kind === 'headline' ? row.row.text : 'text' in row ? row.text : '',
      ),
      ...fit.actionWindow.map((slot) =>
        slot.kind === 'item' ? `${slot.scrollMark} ${slot.cutMark}` : '',
      ),
      fit.legend ?? '',
    ].join('\n');

    expect(fit.legend).toBeUndefined();
    expect(fit.keys.page?.down).toBe(true);
    expect(painted).toContain('pgdn');
  },
);

type Fit = ReturnType<typeof fitRecoveryMenu>;
type Position = {
  selected: number;
  focused: boolean;
  offset: number;
  pageOwner: RecoveryAction | null;
  openedDetails: boolean;
  path: string;
};

const PAGE_KEYS = [
  ['pgup', makeKey({ pageUp: true })],
  ['pgdn', makeKey({ pageDown: true })],
] as const;
const LIST_MARK = /[↑↓]+(?= more|$| {2,}(?:…|pgup|pgdn))/gu;
const SUMMARY_MARK = /(?:^| {2})…(?: |$)/u;
const MARK_END =
  /(?:…|[↑↓]+(?: more(?: · tab)?)?|(?:pgup\/pgdn|pgup|pgdn)(?: (?:question|details))?)$/u;
const ZERO = { I1: 0, I2: 0, I3: 0, I4: 0, I5: 0, I6: 0, I7: 0, I8: 0 };
type Invariant = keyof typeof ZERO;

function summaryText(row: PromptBodyLine): string {
  if (row.kind === 'headline') return row.row.text;
  if (row.kind === 'facts-grid-pair') return row.left + ' ' + row.right;
  return row.kind === 'blank' ? '' : row.text;
}

function compact(text: string): string {
  return text.replace(/\s+/gu, '');
}

function actionContent(text: string): string {
  return compact(
    text
      .trim()
      .replace(/^[▌|]?\s*[a-z] {2}/u, '')
      .replace(
        / +(?:… +)?(?:\d+ more lines? )?(?:pgup\/pgdn|pgup|pgdn)(?: (?:details|question))?$/u,
        '',
      )
      .replace(/ +[↑↓]+(?: more(?: · tab)?)?$/u, '')
      .replace(/ +recommended$/u, '')
      .replace(/…$/u, ''),
  );
}

function painted(fit: Fit, width: number, height: number, { selected, focused }: Position) {
  const text = stripAnsiStyles(
    renderToString(createElement(RecoveryMenuPanel, { fit, width, height, selected, focused }), {
      columns: width,
    }),
  );
  const rows = text.split('\n').map((line) => (fit.framed ? line.slice(1, -1) : line));
  const end = height - Number(fit.framed);
  const body = rows.slice(Number(fit.framed), end - Number(fit.legend !== undefined));
  const actionStart = fit.inline ? 0 : fit.summary.height + Number(fit.divided);
  const inlinePrefix = fit.inline ? fit.summary.width + Number(fit.summary.width > 1) : 0;
  const list = fit.actionWindow.map((slot, index) => ({
    slot,
    row: body[actionStart + index]?.slice(inlinePrefix).trim() ?? '',
  }));
  const items = list.flatMap(({ slot, row }) =>
    slot.kind === 'item' && row ? [{ slot, row }] : [],
  );
  const listMarks = list.flatMap(({ row }) => row.match(LIST_MARK) ?? []).join('');
  const summaryRows = body
    .slice(0, fit.inline ? 1 : fit.summary.height)
    .map((row) => (fit.inline ? row.slice(0, inlinePrefix) : row).trim());
  const content = summaryRows
    .map((row) => row.replace(/\s*….*$|^pg(?:up|dn)(?:\/pgdn)?$/gu, ''))
    .join('');
  const legend = fit.legend === undefined ? '' : (rows[end - 1] ?? '');
  const opensDetails = fit.inline ? summaryRows[0] === 'pgdn' : summaryRows.length === 0;
  const lastSummaryRow = summaryRows.findLastIndex((row) => row !== '');
  const markOffCut = summaryRows.some(
    (row, index) => index !== lastSummaryRow && SUMMARY_MARK.test(row),
  );
  return { body, items, listMarks, text, content, legend, opensDetails, markOffCut };
}

const sweepTask = makeTask({ id: 'T001', title: 'Read a stored stop' });
const sweepBrief = { id: sweepTask.id, title: sweepTask.title, status: 'pending' as const };
const sweepBriefs = {
  ...EMPTY_BRIEFS,
  tasks: [sweepBrief],
  taskMap: new Map([[sweepBrief.id, sweepBrief]]),
  currentTask: 1,
  totalTasks: 1,
};
const questionHalt = (text: string) =>
  buildRetryExhaustedRecoveryIssue({
    id: 'rec-question',
    task: sweepTask,
    phase: 'implementing',
    attempts: 3,
    question: text,
    allowRetryOverride: true,
    createdAt: '2026-10-11T00:00:00.000Z',
  });
const dependencyHalt = buildDependencyBlockedRecoveryIssue({
  id: 'rec-dependency',
  task: sweepTask,
  blockedByTasks: [makeTask({ id: 'T002', title: 'Prepare the locale source', status: 'skipped' })],
  createdAt: '2026-10-11T00:00:00.000Z',
});
const planQuestionsHalt = buildPlanSessionHaltRecoveryIssue({
  id: 'rec-plan-questions',
  reason: 'plan-questions-exhausted',
  phase: 'planning',
  message: 'The planner asked a third round of questions; a session takes 2.',
  details: [...PLANNER_QUESTIONS, PLAN_CORRECTION_GOES_AGAIN],
  createdAt: '2026-10-11T00:00:00.000Z',
});

const sweepHalts = [
  { name: 'long', issue: questionHalt(QUESTION), actionCount: 4 },
  { name: 'short', issue: questionHalt('Which file holds the locales?'), actionCount: 4 },
  {
    name: 'dependency',
    issue: { ...dependencyHalt, availableActions: questionHalt(QUESTION).availableActions },
    actionCount: 4,
  },
  { name: 'two actions', issue: dependencyHalt, actionCount: 2 },
  { name: 'plan questions', issue: planQuestionsHalt, actionCount: 3 },
];

const sweepWidths = [...Array.from({ length: 31 }, (_, index) => 40 + index), 80, 100, 120, 160];

it.each(sweepHalts.flatMap((halt) => sweepWidths.map((cols) => ({ ...halt, cols }))))(
  'sweeps recovery panel marks, selection and row use on every reachable page of the $name halt at $cols columns',
  async ({ name, issue, actionCount, cols }) => {
    const heights = Array.from({ length: 13 }, (_, index) => index + 6);
    const counts = { ...ZERO };
    const examples = new Map<string, string>();
    let states = 0;

    const actions = recoveryMenuRows(issue, sweepBriefs, false);
    expect(actions).toHaveLength(actionCount);
    const initial = Math.max(
      0,
      actions.findIndex((action) => action.badge !== undefined),
    );
    const width = getChromeContentWidth(cols);
    const innerWidth = width - 4;
    const fullActions = planListRows(actions, { width: innerWidth });
    const frames = new Map<string, ReturnType<typeof painted>>();
    const fullSummary = promptBodyRows(recoveryPromptSummaryRows(issue, innerWidth), innerWidth);
    const summaryWords = compact(fullSummary.map(summaryText).join(''));
    const correctionAvailable = correctionActionFor(issue, false) !== undefined;
    const firstQuestion = fullSummary
      .filter((row) => row.kind === 'facts-line')
      .map(summaryText)
      .find(
        (line) =>
          issue.reason === 'plan-questions-exhausted' || line.trimStart().startsWith('Question:'),
      );
    const headlines = fullSummary
      .slice(
        0,
        Math.max(
          1,
          fullSummary.findIndex((row) => row.kind !== 'headline'),
        ),
      )
      .map((row) => summaryText(row).trim());
    for (const rows of heights) {
      for (const draft of [false, true]) {
        const boxRows = clampWorkflowPromptRows({
          rows,
          inputRows: draft ? 4 : 3,
          feedbackRows: 0,
          promptRows: getRecoveryPromptRows(issue, cols),
        });
        if (boxRows === 0) continue;
        const queue: Position[] = [];
        const seen = new Set<string>();
        const enqueue = (position: Position) => {
          const { selected, focused, offset, pageOwner, openedDetails } = position;
          const key = JSON.stringify([selected, focused, offset, pageOwner, openedDetails]);
          if (seen.has(key)) return;
          seen.add(key);
          queue.push(position);
        };
        enqueue({
          selected: initial,
          focused: !draft,
          offset: 0,
          pageOwner: null,
          openedDetails: false,
          path: 'open',
        });

        for (const position of queue) {
          const { selected, focused, offset, pageOwner, openedDetails, path } = position;
          const action = actions[selected];
          if (action === undefined) throw new Error('The recovery selection has no action');
          const input = {
            issue,
            width,
            boxRows,
            actions,
            selected,
            focused,
            offset,
            pageOwner,
            reviewNone: false,
            stepReadsNone: false,
            commandDraft: false,
            composerEmpty: !draft,
          };
          const fit = fitRecoveryMenu(input);
          const frameKey = JSON.stringify([
            boxRows,
            selected,
            focused,
            fit.framed,
            fit.divided,
            fit.inline,
            fit.summary,
            fit.legend,
            fit.actionWindow,
          ]);
          let frame = frames.get(frameKey);
          if (frame === undefined) {
            frame = painted(fit, width, boxRows, position);
            frames.set(frameKey, frame);
            // React drops a finished renderToString root from its schedule only in a
            // microtask; without this yield every render walks all the earlier roots.
            await Promise.resolve();
          }
          const bodyRows = boxRows - (fit.framed ? 2 : 0) - Number(fit.legend !== undefined);
          const effectiveOffset = fit.pageOffset;
          const fullPicked = fullActions.filter((line) => line.row === selected);
          const picked = frame.items.filter(({ slot }) => slot.item.row === selected);
          const shownAlone = frame.items.every(({ slot }) => slot.item.row === selected);
          const selectedRows = shownAlone
            ? aloneActionLines(actions, selected, innerWidth, bodyRows).length
            : fullPicked.length;
          // The rows of the first plan that holds the list mark when the body limit is left out.
          const rowsWithMark = aloneActionLines(actions, selected, innerWidth, Infinity).length;
          const words = (item: typeof action) => compact(item.name + (item.description ?? ''));
          const fullPickPainted =
            picked.map(({ row }) => actionContent(row)).join('') === words(action);
          const detailsOnly = frame.items.length === 0 && openedDetails;
          const summaryCut = compact(frame.content) !== summaryWords;
          states++;
          const check = (invariant: Invariant, passed: boolean) => {
            if (passed) return;
            counts[invariant]++;
            const label = `${name} ${cols}×${rows} ${draft ? 'draft' : 'empty'}`;
            const report = `${invariant} ${label} box ${boxRows} ${action.name} ${focused ? 'menu' : 'correction'} offset ${offset} via ${path}: ${JSON.stringify(frame.body)}`;
            if (!examples.has(invariant)) examples.set(invariant, report);
            if (
              invariant === 'I4' &&
              cols === 60 &&
              rows === 9 &&
              !draft &&
              name === 'long' &&
              action.name === 'Skip brief' &&
              path === 'open pgdn ↓ ↓'
            )
              examples.set('F1', report);
            if (
              invariant === 'I3' &&
              cols === 40 &&
              rows === 12 &&
              !draft &&
              name === 'long' &&
              action.name === 'Decide for me' &&
              path === 'open ↓'
            )
              examples.set('F2', report);
            if (
              invariant === 'I7' &&
              cols === 60 &&
              rows === 9 &&
              draft &&
              name === 'long' &&
              action.name === 'Skip brief' &&
              !focused &&
              offset === 0
            )
              examples.set('item 6', report);
          };

          const pageNames: readonly string[] = frame.text.match(/\bpg(?:up|dn)\b/gu) ?? [];
          const pageTargets = PAGE_KEYS.map(([label, key]) => ({
            label,
            named: pageNames.includes(label),
            next: fit.keys.page?.read('', key),
          }));
          const acts = (next: number | null | undefined) =>
            typeof next === 'number' && next !== effectiveOffset;
          const pageActs = pageTargets.some(({ next }) => acts(next));
          const summaryMarked =
            frame.body.some((row) => /\bpg(?:up|dn)\b/u.test(row)) ||
            (/\bpg(?:up|dn)\b/u.test(frame.legend) &&
              frame.body.some((row) => /… (?:\d+ more lines?|saved folder)/u.test(row)));
          const fillsBody =
            shownAlone &&
            (rowsWithMark > bodyRows || (fullPickPainted && selectedRows === bodyRows));
          check(
            'I1',
            (!summaryCut ||
              fillsBody ||
              (summaryMarked &&
                pageActs &&
                pageTargets.every(({ next, named }) => !acts(next) || named))) &&
              (fit.actionWindow.length === 0 || !frame.markOffCut),
          );

          const menuArrows = focused && fit.keys.select.live && actions.length > 1;
          const menuEnter = focused && fit.keys.confirm.live;
          const tabActs = fit.keys.tab.owner === (focused ? 'menu' : 'composer');
          check(
            'I2',
            pageTargets.every(({ next, named }) => !named || acts(next)) &&
              (!frame.legend.includes('↑↓') || menuArrows) &&
              (!frame.legend.includes('⏎') ||
                (focused ? menuEnter : draft && correctionAvailable)) &&
              (!/\btab\b/u.test(frame.text) || tabActs),
          );

          const first = frame.items[0]?.slot.item.row ?? selected;
          const last = frame.items.at(-1)?.slot.item.row ?? selected;
          check(
            'I3',
            frame.listMarks.includes('↑') === (!detailsOnly && first > 0) &&
              frame.listMarks.includes('↓') === (!detailsOnly && last < actions.length - 1),
          );
          const arrows = (selected > 0 ? '↑' : '') + (selected < actions.length - 1 ? '↓' : '');
          const actionRows = fit.inline
            ? planListRows([{ ...action, badge: undefined }], {
                width: width - PAGE_DOWN.length - 1 - (arrows ? 1 + arrows.length : 0),
                nameColumnLimit: width,
                end: false,
              }).length
            : fullPicked.length;
          check('I4', detailsOnly || actionRows > bodyRows || fullPickPainted);

          const actionsCut = actions.some(
            (item, index) =>
              frame.items
                .filter(({ slot }) => slot.item.row === index)
                .map(({ row }) => actionContent(row))
                .join('') !== words(item),
          );
          check(
            'I5',
            (!summaryCut && !actionsCut) ||
              (frame.body.length === bodyRows && frame.body.every((row) => row.trim() !== '')),
          );
          check(
            'I6',
            effectiveOffset !== 0 ||
              firstQuestion === undefined ||
              bodyRows - selectedRows < 2 ||
              (headlines
                .slice(0, fit.summary.height > headlines.length ? headlines.length : 1)
                .every((line, index) => frame.body[index]?.includes(line)) &&
                frame.body.some((row) => {
                  if (row.includes(firstQuestion.trim())) return true;
                  const shown = row.trim().replace(/ {2}….*$/u, '');
                  return (
                    SUMMARY_MARK.test(row) &&
                    shown.includes(' ') &&
                    firstQuestion.trim().startsWith(shown)
                  );
                })),
          );
          check(
            'I7',
            actions.every((item, index) => {
              const paintedRows = frame.items.filter(({ slot }) => slot.item.row === index);
              const lastRow = paintedRows.at(-1);
              if (lastRow === undefined) return true;
              return (
                paintedRows.every(
                  ({ row, slot }) =>
                    actionContent(row) === compact(slot.item.name + slot.item.description) ||
                    MARK_END.test(row),
                ) &&
                (paintedRows.map(({ row }) => actionContent(row)).join('') === words(item) ||
                  MARK_END.test(lastRow.row))
              );
            }),
          );
          check(
            'I8',
            !focused ||
              frame.items.length === 0 ||
              (menuEnter && (actions.length === 1 || menuArrows)),
          );

          for (const { label, next } of pageTargets) {
            if (typeof next !== 'number' || next === effectiveOffset) continue;
            enqueue({
              ...position,
              offset: next,
              pageOwner: next === 0 ? null : fit.detailsPager ? action.action : pageOwner,
              openedDetails:
                next > 0 && (openedDetails || (label === 'pgdn' && frame.opensDetails)),
              path: `${path} ${label}`,
            });
          }
          if (menuArrows) {
            for (const [dir, label] of [
              ['down', '↓'],
              ['up', '↑'],
            ] as const) {
              enqueue({
                ...position,
                selected: navigateIndex(dir, selected, actions.length),
                offset: effectiveOffset,
                pageOwner: null,
                openedDetails: false,
                path: `${path} ${label}`,
              });
            }
          }
          if (tabActs)
            enqueue({
              ...position,
              offset: effectiveOffset,
              pageOwner: effectiveOffset > 0 ? pageOwner : null,
              openedDetails: effectiveOffset > 0 && openedDetails,
              focused: !focused,
              path: `${path} Tab`,
            });
        }
      }
    }

    console.info(
      `Recovery sweep, ${name} halt, ${cols} columns: ${states} states, ${JSON.stringify(counts)}`,
    );
    expect(
      counts,
      [...examples].map(([name, example]) => `${name}: ${example}`).join('\n'),
    ).toEqual(ZERO);
  },
);
