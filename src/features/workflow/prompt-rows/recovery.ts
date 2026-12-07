import type { RecoveryIssue } from '../../../core/schemas/recovery/schemas.js';
import type { RecoveryAction } from '../../../core/schemas/enums.js';
import {
  isAskedDetail,
  isPlannerCannotDetail,
  isRecoveryQuestion,
} from '../../../core/recovery/causes.js';
import {
  hiddenFoldWords,
  countPromptBodyRows,
  promptBodyRows,
  type PromptBodyLine,
} from './body.js';
import { FACT_INDENT, recoveryPromptSummaryRows } from '../recovery/prompt-text.js';
import { getChromeContentWidth } from '../layout/chrome-rows.js';
import { getTerminalCellWidth } from '../../../utils/display-text/width.js';
import {
  markEnd,
  planListRows,
  type ListLine,
  type ListRowModel,
} from '../../../components/list-row/plan.js';
import { LIST_ROW_END } from '../../../components/list-row/fit.js';
import { recoveryMenuActionLabel, recoveryMenuRows } from '../recovery/menu-label.js';
import { computeListDisplayWindow } from '../../../components/pickers/scroll-window.js';
import { fitKeyLegend } from '../../../components/key-legend.js';
import { PAGE_DOWN, PAGE_PAIR } from '../../../core/keybindings/scroll.js';
import { inlineMenuKeys, inlineMenuLegend, inlineMenuPageKeys } from '../inline-menu/keys.js';
import { ELLIPSIS } from '../../../utils/display-text/truncate.js';
import { wrapHard } from '../../../utils/display-text/wrap.js';
import { SOFT_SEP } from '../../../core/separators.js';
import { clamp } from '../../../utils/math.js';
import { correctionActionFor } from '../recovery/actions.js';
import { PROMPT_COMMAND_LEGEND } from './approval.js';
import { runViewStore } from '../../../stores/workflow/run-view.js';
import { MIN_TEXT_WIDTH } from './measure.js';

const RECOVERY_PROMPT_HORIZONTAL_CHROME = 4;
const RECOVERY_PROMPT_BORDER_ROWS = 2;
const RECOVERY_PROMPT_SEPARATOR_ROWS = 1;
const RECOVERY_PROMPT_LEGEND_ROWS = 1;

/** Full height for the inline picker, including the scrollable action list. */
export function getRecoveryPromptRows(issue: RecoveryIssue, cols: number): number {
  // The menu renders inside the screen frame, so its text measure is the framed width.
  const width = Math.max(
    MIN_TEXT_WIDTH,
    getChromeContentWidth(cols) - RECOVERY_PROMPT_HORIZONTAL_CHROME,
  );
  const summaryRows = Math.max(
    1,
    countPromptBodyRows(recoveryPromptSummaryRows(issue, width), width),
  );
  const view = runViewStore.get();
  const actions = recoveryMenuRows(issue, view.briefs, view.reviewNone, view.workspaceKind);
  const actionRows = Math.max(1, planListRows(actions, { width }).length);
  return (
    RECOVERY_PROMPT_BORDER_ROWS +
    summaryRows +
    RECOVERY_PROMPT_SEPARATOR_ROWS +
    actionRows +
    RECOVERY_PROMPT_LEGEND_ROWS
  );
}

interface RecoveryMenuInput {
  issue: RecoveryIssue;
  width: number;
  boxRows: number;
  actions: ReturnType<typeof recoveryMenuRows>;
  selected: number;
  offset: number;
  pageOwner?: RecoveryAction | null;
  focused: boolean;
  reviewNone: boolean;
  stepReadsNone: boolean;
  commandDraft: boolean;
  composerEmpty: boolean;
  pagingDisabled?: boolean | undefined;
  completionOpen?: boolean | undefined;
}

function rowText(row: PromptBodyLine): string {
  if (row.kind === 'headline') return row.row.text;
  if (row.kind === 'facts-line' || row.kind === 'message-line') return row.text;
  return '';
}

function isHeadline(row: PromptBodyLine): boolean {
  return row.kind === 'headline' || row.kind === 'message-line';
}

function isQuestionRow(row: PromptBodyLine, issue: RecoveryIssue): boolean {
  return (
    row.kind === 'facts-line' &&
    (isRecoveryQuestion(row.text.trimStart()) || issue.reason === 'plan-questions-exhausted')
  );
}

/**
 * The lines of the selected action that the panel shows alone. The first plan that fits the body
 * and leaves room for the list mark beside a line wins: its full-width lines (its lines in the full
 * list when those take fewer rows), then its lines wrapped to keep the mark cells and the end cells,
 * then its full-width lines without end cells, then its lines wrapped to keep the mark cells
 * without end cells. With none, the full-width lines stay.
 */
export function planSelectedAction(
  actions: readonly ListRowModel[],
  selected: number,
  picked: ListLine[],
  width: number,
  bodyRows: number,
): ListLine[] {
  const action = actions[selected];
  if (action === undefined) return picked;
  const alone = (measure: number, end = true) =>
    planListRows([action], { width: measure, end }).map((line) => ({ ...line, row: selected }));
  const ungrouped = alone(width);
  const lines = ungrouped.length <= picked.length ? ungrouped : picked;
  const arrows = (selected > 0 ? '↑' : '') + (selected < actions.length - 1 ? '↓' : '');
  const markCells = 1 + getTerminalCellWidth(arrows);
  const holdsMark = (plan: ListLine[]) =>
    plan.length <= bodyRows && plan.some((line) => line.cells + markEnd(line) + markCells <= width);
  if (holdsMark(lines)) return lines;
  for (const [measure, end] of [
    [width - markCells - LIST_ROW_END, true],
    [width, false],
    [width - markCells, false],
  ] as const) {
    const plan = alone(measure, end);
    if (holdsMark(plan)) return plan;
  }
  return lines;
}

/** The panel's content, chrome and key hints share one row budget. */
export function fitRecoveryMenu(input: RecoveryMenuInput) {
  const { issue, width, boxRows, actions, selected, focused } = input;
  const innerWidth = Math.max(MIN_TEXT_WIDTH, width - RECOVERY_PROMPT_HORIZONTAL_CHROME);
  const fullActions = planListRows(actions, { width: innerWidth });
  const fullSummary = promptBodyRows(recoveryPromptSummaryRows(issue, innerWidth), innerWidth);
  const headlineCount = fullSummary.filter(isHeadline).length;
  const question =
    issue.reason === 'plan-questions-exhausted' || issue.details.some(isRecoveryQuestion);
  const questionStart = fullSummary.findIndex((row) => isQuestionRow(row, issue));
  let questionEnd = questionStart < 0 ? 0 : questionStart + 1;
  while (questionEnd > 0) {
    const row = fullSummary[questionEnd];
    if (
      row?.kind !== 'facts-line' ||
      (row.continuation !== true &&
        !isRecoveryQuestion(row.text.trimStart()) &&
        issue.reason !== 'plan-questions-exhausted')
    )
      break;
    questionEnd++;
  }
  const questionCount = questionStart < 0 ? 0 : questionEnd - questionStart;
  // A plan-questions halt asks its questions, and they already lead its facts.
  const asked = issue.reason !== 'plan-questions-exhausted' && issue.details.some(isAskedDetail);
  const legendRows = boxRows >= 4 ? RECOVERY_PROMPT_LEGEND_ROWS : 0;
  const priorityRows = headlineCount + (asked || question ? Math.max(1, questionCount) : 0);
  const fullHeight = fullActions.length + fullSummary.length + legendRows;
  const framed =
    (boxRows < fullHeight || boxRows >= fullHeight + RECOVERY_PROMPT_BORDER_ROWS) &&
    boxRows >=
      fullActions.length +
        legendRows +
        Math.min(fullSummary.length, priorityRows + 1) +
        RECOVERY_PROMPT_BORDER_ROWS;
  const bodyRows = Math.max(0, boxRows - legendRows - (framed ? RECOVERY_PROMPT_BORDER_ROWS : 0));
  const inline = bodyRows === 1;
  const correction = correctionActionFor(issue, input.stepReadsNone);
  const correctionLabel =
    correction === undefined
      ? undefined
      : recoveryMenuActionLabel(correction, issue, input.reviewNone);
  const pagingEnabled = !input.pagingDisabled && !input.completionOpen;
  const keysFor = (listRows: number, page?: ReturnType<typeof inlineMenuPageKeys>) =>
    inlineMenuKeys({
      focused,
      rowCount: actions.length,
      listRows,
      tabToComposer:
        correction !== undefined
          ? 'tab type a correction'
          : input.composerEmpty
            ? undefined
            : 'tab edit the words',
      composerAvailable: !input.completionOpen,
      composerHint: input.commandDraft
        ? { text: PROMPT_COMMAND_LEGEND }
        : correctionLabel === undefined
          ? { text: 'typing goes to the composer' }
          : input.composerEmpty
            ? undefined
            : {
                text: `⏎ ${correctionLabel} with the typed correction`,
                short: `⏎ ${correctionLabel}`,
              },
      page,
    });
  const picked = fullActions.filter((line) => line.row === selected);
  const action = actions[selected];
  const summaryKeyCells = pagingEnabled ? PAGE_DOWN.length + 1 : 0;
  const planInlineAction = (measure: number) =>
    action !== undefined
      ? planListRows([{ ...action, badge: undefined }], {
          width: measure,
          nameColumnLimit: width,
          end: false,
        })
      : [];
  const inlineActions = inline ? planInlineAction(width - summaryKeyCells) : [];
  const inlineAction = inlineActions[0];
  const summaryFloor = Math.min(Math.max(0, bodyRows - picked.length), priorityRows);
  const preferredListRows = Math.min(fullActions.length, Math.max(1, bodyRows - summaryFloor));
  const minimumSummary = Math.min(question ? 2 : 1, Math.max(0, bodyRows - picked.length));
  const listLimit = bodyRows - minimumSummary;
  const summaryContentRows = fullSummary.filter((row) => row.kind !== 'blank').length;
  const selectedOnly =
    actions.length > 1 &&
    (inline ||
      preferredListRows === 1 ||
      (question &&
        preferredListRows < fullActions.length &&
        picked.length + 1 >= preferredListRows &&
        bodyRows - picked.length <= summaryContentRows) ||
      listLimit <= picked.length);
  const entries =
    inlineAction === undefined
      ? selectedOnly
        ? planSelectedAction(actions, selected, picked, innerWidth, bodyRows)
        : fullActions
      : [{ ...inlineAction, row: selected }];
  const listBudget = selectedOnly
    ? Math.min(bodyRows, entries.length)
    : Math.min(listLimit, Math.max(preferredListRows, picked.length + Number(actions.length > 1)));
  const window = computeListDisplayWindow({
    items: entries,
    selectedIndex: entries.findIndex((line) => line.row === selected),
    rowBudget: listBudget,
  });
  const actionKeys = keysFor(window.contentRows);
  const pagerSubject = question ? 'question' : 'details';
  const actionHints = inlineMenuLegend(actionKeys).filter(
    ({ text }) => text !== actionKeys.tab.hint,
  );
  const focusedHints = [
    `${PAGE_PAIR} ${pagerSubject}`,
    ...actionHints.map(({ text }) => text),
  ].join(SOFT_SEP);
  const hintOnMark = !focused || !legendRows || getTerminalCellWidth(focusedHints) > innerWidth;
  const actionMeasure = inline ? width - summaryKeyCells : innerWidth;
  const summaryBudget = inline ? 1 : bodyRows - window.height;
  const visibleActions = window.visibleSlots.flatMap((slot) =>
    slot.kind === 'item' ? [slot.item.row] : [],
  );
  const hiddenAbove = (visibleActions[0] ?? selected) > 0;
  const hiddenBelow = (visibleActions.at(-1) ?? selected) < actions.length - 1;
  const hiddenActions = hiddenAbove || hiddenBelow || window.contentRows < fullActions.length;
  const arrows = (hiddenAbove ? '↑' : '') + (hiddenBelow ? '↓' : '');
  const backToActions = actionKeys.tab.owner === 'composer' && !legendRows;
  const moreMark = `${arrows} more`;
  const listMark = {
    text: arrows ? `${moreMark}${backToActions ? SOFT_SEP + 'tab' : ''}` : '',
    short: arrows,
  };
  const markCells = (text: string) => (text ? 1 + getTerminalCellWidth(text) : 0);
  let markSlot = -1;
  let actionMark = '';
  if (arrows && (selectedOnly || window.inlineIndicator !== undefined)) {
    // A row's end cells give way before the mark is forced onto the last row.
    for (const endGivesWay of [false, true]) {
      for (const [index, slot] of window.visibleSlots.entries()) {
        if (slot.kind !== 'item') continue;
        const room = actionMeasure - slot.item.cells - 1 - markEnd(slot.item);
        const mark = fitKeyLegend([listMark], endGivesWay ? room + slot.item.end : room).text;
        if (mark) {
          markSlot = index;
          actionMark = mark;
        }
      }
      if (markSlot >= 0) break;
    }
    if (markSlot < 0) {
      markSlot = window.visibleSlots.findLastIndex((slot) => slot.kind === 'item');
      actionMark = arrows;
    }
  }
  const actionMarkCells = markCells(actionMark);
  const inlineClipped =
    inlineAction !== undefined &&
    (inlineActions.length > 1 || inlineAction.cells + actionMarkCells > actionMeasure);
  const inlineCutCells = Number(inlineClipped);
  const inlineRoom = Math.max(1, actionMeasure - actionMarkCells - inlineCutCells);
  const fittedInlineAction = inlineClipped ? planInlineAction(inlineRoom)[0] : inlineAction;
  const inlineWidth = Math.min(fittedInlineAction?.cells ?? 0, inlineRoom) + inlineCutCells;
  const inlineCells = inlineWidth + actionMarkCells;
  const summaryRoom = Math.max(0, width - inlineCells);
  const divided =
    !inline && (summaryBudget > fullSummary.length || (!asked && !question && summaryBudget >= 5));
  const actionTails = window.visibleSlots.flatMap((slot, index) => {
    if (slot.kind !== 'item' || inline) return [];
    const room =
      innerWidth -
      slot.item.cells -
      markEnd(slot.item) -
      (index === markSlot ? actionMarkCells : 0);
    const badgeCells = slot.item.trailing
      ? getTerminalCellWidth(slot.item.trailingGap + slot.item.trailing)
      : 0;
    const shortListMark =
      backToActions && index === markSlot && actionMark.includes('tab') ? moreMark : undefined;
    return [
      {
        index,
        room,
        end: slot.item.end,
        badgeCells,
        shortListMark,
        listMarkCells: shortListMark === undefined ? 0 : actionMarkCells - markCells(shortListMark),
      },
    ];
  });
  const { actionCut, pageKeys, pageInLegend, reading, pageOffset, detailsPager, ...summary } =
    fitSummary({
      issue,
      fullSummary,
      height: Math.min(summaryBudget - Number(divided), fullSummary.length),
      width: inline ? summaryRoom - Number(summaryRoom > 1) : innerWidth,
      bodyRows,
      bodyWidth: inline ? width : innerWidth,
      inline,
      offset: input.offset,
      ownsPage: input.pageOwner === undefined || input.pageOwner === action?.action,
      headlineCount,
      question,
      questionCount,
      asked,
      hintOnMark,
      pagerSubject,
      pagingEnabled,
      focused,
      hiddenActions,
      actionTails,
    });

  const keys = keysFor(reading ? 0 : window.contentRows, pageKeys);
  const pageLegend =
    pageKeys === undefined || !pageInLegend
      ? []
      : [{ text: `${pageKeys.label} ${pagerSubject}`, short: pageKeys.label, dropOrder: 2 }];
  const legend = legendRows
    ? fitKeyLegend([...pageLegend, ...inlineMenuLegend(keys)], innerWidth).text
    : undefined;
  const markedWindow = reading
    ? []
    : window.visibleSlots.map((slot, index) => {
        if (slot.kind !== 'item') return slot;
        const cut = index === actionCut?.index ? actionCut : undefined;
        const scrollMark = index === markSlot ? (cut?.listMark ?? actionMark) : '';
        const cutMark = cut?.text ?? '';
        let item: ListLine = slot.item;
        if (fittedInlineAction !== undefined) {
          item = { ...fittedInlineAction, row: selected };
        } else if (cut?.dropBadge) {
          item = {
            ...slot.item,
            cells:
              slot.item.cells -
              getTerminalCellWidth(slot.item.trailingGap + slot.item.trailing) -
              slot.item.end,
            trailing: '',
            trailingGap: '',
          };
        }
        return {
          ...slot,
          item,
          ...(inlineClipped && { clippedRows: 1 }),
          width: inline ? inlineCells : innerWidth,
          scrollMark,
          cutMark,
        };
      });
  /** The cells a marked row leaves for its list mark after its words, end cells and cut mark. */
  const markRoom = (slot: Extract<(typeof markedWindow)[number], { kind: 'item' }>) =>
    slot.width -
    slot.item.cells -
    markEnd(slot.item) -
    Number(slot.clippedRows !== undefined) -
    getTerminalCellWidth(slot.cutMark);
  // The end cells after the marks give way before a row's words, on every marked row at once, so
  // the panel's marks end in one column. Each list mark then grows to the longest of its forms that
  // fits its row's mark room; the end cells never give way for a longer form.
  const endGivesWay = markedWindow.some(
    (slot) =>
      slot.kind === 'item' &&
      (slot.scrollMark || slot.cutMark) &&
      markRoom(slot) < markCells(slot.scrollMark),
  );
  const actionWindow = markedWindow.map((slot) => {
    if (slot.kind !== 'item' || !(slot.scrollMark || slot.cutMark)) return slot;
    const painted = endGivesWay
      ? {
          ...slot,
          item: {
            ...slot.item,
            cells: slot.item.cells - slot.item.end + markEnd(slot.item),
            end: 0,
          },
        }
      : slot;
    const longest =
      slot.scrollMark &&
      [listMark.text, moreMark, listMark.short].find(
        (mark) => markCells(mark) <= markRoom(painted),
      );
    return longest && getTerminalCellWidth(longest) > getTerminalCellWidth(slot.scrollMark)
      ? { ...painted, scrollMark: longest }
      : painted;
  });

  return {
    framed,
    divided,
    innerWidth,
    inline,
    summary,
    legend,
    keys,
    actionWindow,
    pageOffset,
    detailsPager,
  };
}

type ActionTail = {
  index: number;
  room: number;
  end: number;
  badgeCells: number;
  shortListMark: string | undefined;
  listMarkCells: number;
};

type ActionCut = {
  index: number;
  text: string;
  dropBadge: boolean;
  listMark: string | undefined;
};

type SummaryPlan = {
  width: number;
  height: number;
  rows: PromptBodyLine[];
  pageKeys: ReturnType<typeof inlineMenuPageKeys>;
  inlineMark: { row: number; text: string } | undefined;
  actionCut: ActionCut | undefined;
  pageInLegend: boolean;
  reading: boolean;
  pageOffset: number;
  detailsPager: boolean;
};

function actionCutMark(tails: ActionTail[], text: string): ActionCut | undefined {
  const mark = FACT_INDENT + text;
  const cells = getTerminalCellWidth(mark);
  const tail =
    tails.find(({ room }) => room >= cells) ??
    tails.find(({ room, end }) => room + end >= cells) ??
    tails.find(({ room, end, listMarkCells }) => room + end + listMarkCells >= cells) ??
    tails.find(
      ({ room, end, listMarkCells, badgeCells }) =>
        room + end + listMarkCells + badgeCells >= cells,
    );
  if (tail === undefined) return undefined;
  return {
    index: tail.index,
    text: mark,
    dropBadge: tail.room + tail.end + tail.listMarkCells < cells,
    listMark: tail.room + tail.end < cells ? tail.shortListMark : undefined,
  };
}

/** The cells the cut mark has on the last row of a page, where the cut is. */
function cutMarkRoom(page: readonly PromptBodyLine[], width: number): number {
  const row = page.at(-1);
  return row === undefined || row.kind === 'blank' || row.kind === 'facts-grid-pair'
    ? 0
    : width - getTerminalCellWidth(rowText(row).trimEnd() + FACT_INDENT);
}

function fitSummary({
  issue,
  fullSummary,
  height,
  width,
  bodyRows,
  bodyWidth,
  inline,
  offset,
  ownsPage,
  headlineCount,
  question,
  questionCount,
  asked,
  hintOnMark,
  pagerSubject,
  pagingEnabled,
  focused,
  hiddenActions,
  actionTails,
}: {
  issue: RecoveryIssue;
  fullSummary: PromptBodyLine[];
  height: number;
  width: number;
  bodyRows: number;
  bodyWidth: number;
  inline: boolean;
  offset: number;
  ownsPage: boolean;
  headlineCount: number;
  question: boolean;
  questionCount: number;
  asked: boolean;
  hintOnMark: boolean;
  pagerSubject: string;
  pagingEnabled: boolean;
  focused: boolean;
  hiddenActions: boolean;
  actionTails: ActionTail[];
}): SummaryPlan {
  const fit: SummaryPlan = {
    width,
    height,
    rows: [],
    pageKeys: undefined,
    inlineMark: undefined,
    actionCut: undefined,
    pageInLegend: false,
    reading: false,
    pageOffset: 0,
    detailsPager: false,
  };
  if (bodyRows <= 0) return fit;
  if (!inline && !hiddenActions && fullSummary.length <= height)
    return { ...fit, rows: fullSummary };

  const questionPreview = !inline && height === 1 && question;
  const compactRows = (measure: number) => {
    const rows = promptBodyRows(
      recoveryPromptSummaryRows(issue, measure, asked ? Infinity : undefined),
      measure,
    ).filter((row) => row.kind !== 'blank');
    const endOfHeadline = rows.findLastIndex(isHeadline) + 1;
    if (height === 0 || questionPreview) return rows;
    if (question && height <= endOfHeadline) {
      const firstHeadline = Number(height > 1);
      return [
        ...rows.slice(0, firstHeadline),
        ...rows.slice(endOfHeadline),
        ...rows.slice(firstHeadline, endOfHeadline),
      ];
    }
    return rows;
  };
  const shortMark = (label: string) => (label ? `${ELLIPSIS} ${label}` : ELLIPSIS);
  const reserve = getTerminalCellWidth(FACT_INDENT + shortMark(pagingEnabled ? PAGE_PAIR : ''));
  const previewWidth = width - reserve;
  const actionOnly = height === 0 || (inline && previewWidth < 16);
  if (actionOnly) {
    if (!pagingEnabled) {
      return {
        ...fit,
        pageOffset: ownsPage ? offset : 0,
        actionCut: actionCutMark(actionTails, ELLIPSIS),
      };
    }
    fit.detailsPager = true;
    const rows = compactRows(bodyWidth - reserve);
    const last = Math.max(1, rows.length - bodyRows + 1);
    const start = ownsPage ? clamp(offset, 0, last) : 0;
    const pageKeys = inlineMenuPageKeys(
      { kind: 'inline', start, pageSize: 1, last, wrapAtEnd: true },
      focused,
    );
    if (start === 0) {
      const label = pageKeys?.label ?? '';
      if (inline) return { ...fit, pageKeys, rows: [{ kind: 'facts-line' as const, text: label }] };
      return {
        ...fit,
        pageKeys,
        rows: [],
        actionCut:
          actionCutMark(actionTails, shortMark(label)) ?? actionCutMark(actionTails, label),
      };
    }
    return {
      ...fit,
      width: bodyWidth,
      height: bodyRows,
      pageKeys,
      rows: rows.slice(start - 1, start - 1 + bodyRows),
      inlineMark: { row: 0, text: shortMark(pageKeys?.label ?? '') },
      reading: true,
      pageOffset: start,
    };
  }

  const summaryWidth =
    inline || (height === 1 && actionCutMark(actionTails, shortMark(PAGE_PAIR)) === undefined)
      ? Math.max(1, previewWidth)
      : width;
  const rows = compactRows(summaryWidth);
  if (rows.length <= height) return { ...fit, rows };

  const protectedRows = question
    ? questionCount + (height > questionCount ? headlineCount : 0)
    : headlineCount + Number(asked);
  const ownMark = !inline && height > Math.max(1, protectedRows);
  const room = height - Number(ownMark);
  const plannerCut =
    offset === 0 && !inline && issue.details.some(isPlannerCannotDetail) && room > headlineCount;
  const plannerRows = (budget: number) =>
    promptBodyRows(recoveryPromptSummaryRows(issue, width, budget - headlineCount), width).filter(
      (row) => row.kind !== 'blank',
    );
  const cutReason = plannerCut ? plannerRows(room) : rows;
  const plannerOnly = plannerCut && cutReason.length <= room;
  if (plannerOnly) return { ...fit, rows: ownMark ? plannerRows(height) : cutReason };

  const maxShortMark = shortMark(pagingEnabled ? PAGE_PAIR : '');
  const maxShortCells = getTerminalCellWidth(maxShortMark);
  const shortActionCut = actionCutMark(actionTails, maxShortMark);
  const actionHoldsShort = shortActionCut !== undefined && !shortActionCut.dropBadge;
  const needsMarkRow = (pageRows: PromptBodyLine[]) =>
    !actionHoldsShort && cutMarkRoom(pageRows, width) < maxShortCells;
  const pageSize =
    !ownMark && height > 1 && rows.some((_, index) => needsMarkRow(rows.slice(index, index + room)))
      ? room - 1
      : room;
  const last = Math.max(0, rows.length - (needsMarkRow(rows.slice(-room)) ? pageSize : room));
  const start = clamp(offset, 0, last);
  fit.pageOffset = start;
  const pageRows = start === 0 && plannerCut ? cutReason : rows;
  const pageKeys = inlineMenuPageKeys(
    pagingEnabled ? { kind: 'inline', start, pageSize, last, wrapAtEnd: hintOnMark } : undefined,
    focused,
  );
  const label = pageKeys?.label ?? '';
  const visible = pageRows.slice(start, start + room);
  const short = shortMark(label);
  const titled = label && focused && !inline ? `${short} ${pagerSubject}` : short;
  const cutText = (visibleCount: number, key: string) => {
    const hidden = hiddenFoldWords([
      ...pageRows.slice(0, start),
      ...pageRows.slice(start + visibleCount),
    ]);
    return `${ELLIPSIS} ${hidden}${key ? ` ${key}` : ''}`;
  };
  const markKey = label && focused && !inline ? `${label} ${pagerSubject}` : label;
  const mark = cutText(visible.length, markKey);
  const compactMark = cutText(visible.length, label);

  if (ownMark) {
    const count = hintOnMark ? mark : cutText(visible.length, '');
    const text = fitKeyLegend([{ text: count, short }], width - FACT_INDENT.length).text;
    return {
      ...fit,
      pageKeys,
      pageInLegend: !hintOnMark,
      rows: [...visible, { kind: 'facts-line', text: FACT_INDENT + text }],
    };
  }

  const headline = visible[0];
  if (
    questionPreview &&
    start === 0 &&
    headline?.kind === 'headline' &&
    headline.row.tone === 'attention'
  ) {
    const firstQuestion = rows.find((row) => isQuestionRow(row, issue));
    if (firstQuestion !== undefined) {
      const lead = rowText(headline) + FACT_INDENT;
      const questionText = rowText(firstQuestion).trimStart();
      const firstWords = questionText.split(' ', 2).join(' ');
      const spare = width - getTerminalCellWidth(lead + FACT_INDENT);
      const text = fitKeyLegend(
        [{ text: compactMark, short }],
        spare - getTerminalCellWidth(firstWords),
      ).text;
      if (text !== '') {
        const [preview = ''] = wrapHard(questionText, spare - getTerminalCellWidth(text)).split(
          '\n',
        );
        const suffix = FACT_INDENT + preview.trimEnd();
        const { row } = headline;
        return {
          ...fit,
          rows: [
            {
              kind: 'headline' as const,
              row: {
                ...row,
                text: row.text + suffix,
                parts: [...row.parts, { text: suffix, tone: 'text' as const }],
              },
            },
          ],
          pageKeys,
          inlineMark: { row: 0, text },
        };
      }
    }
  }

  const markRow = (text: string): PromptBodyLine => ({
    kind: 'facts-line',
    text: FACT_INDENT + text,
  });
  if (visible.length < room) {
    const text = fitKeyLegend([{ text: mark, short }], width - FACT_INDENT.length).text;
    return { ...fit, pageKeys, rows: [...visible, markRow(text)] };
  }

  const variants = [mark, compactMark, titled, short];
  const above = visible.slice(0, -1);
  const cutRow = visible.at(-1);
  const markedRows =
    cutRow?.kind === 'facts-line'
      ? [...above, { ...cutRow, text: cutRow.text.trimEnd() }]
      : visible;
  const cutRoom = cutMarkRoom(visible, width);
  for (const text of variants) {
    if (cutRoom >= getTerminalCellWidth(text))
      return { ...fit, pageKeys, rows: markedRows, inlineMark: { row: above.length, text } };
    if (!focused && text === mark) {
      const actionCut = actionCutMark(actionTails, text);
      if (actionCut !== undefined) return { ...fit, pageKeys, rows: visible, actionCut };
    }
  }
  const actionCuts = variants.flatMap((text) => actionCutMark(actionTails, text) ?? []);
  const besideBadge = actionCuts.find((cut) => !cut.dropBadge);
  if (besideBadge !== undefined) return { ...fit, pageKeys, rows: visible, actionCut: besideBadge };

  const kept =
    cutRow?.kind === 'facts-line'
      ? (
          wrapHard(cutRow.text, width - getTerminalCellWidth(FACT_INDENT + short)).split('\n')[0] ??
          ''
        ).trimEnd()
      : '';
  if (kept.trim() !== '')
    return {
      ...fit,
      pageKeys,
      rows: [...above, { kind: 'facts-line', text: kept }],
      inlineMark: { row: above.length, text: short },
    };
  const [actionCut] = actionCuts;
  if (actionCut !== undefined) return { ...fit, pageKeys, rows: visible, actionCut };
  return { ...fit, pageKeys, rows: [...above, markRow(short)] };
}
