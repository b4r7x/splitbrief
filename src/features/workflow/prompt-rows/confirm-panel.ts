import { markEnd, planListRows } from '../../../components/list-row/plan.js';
import { getTerminalCellWidth } from '../../../utils/display-text/width.js';
import { SOFT_SEP } from '../../../core/separators.js';
import { fitKeyLegend, legendSegments } from '../../../components/key-legend.js';
import { PAGE_PAIR } from '../../../core/keybindings/scroll.js';
import { inlineMenuPageKeys } from '../inline-menu/keys.js';
import type { OverlayCard } from '../../../components/overlays/panel.js';
import type { TieredApprovalRequest } from '../../../core/approval/types.js';
import type { ActionClass } from '../../../core/schemas/enums.js';
import type { ApprovalPromptState } from '../../../stores/prompts/approval.js';
import { ELLIPSIS, truncateTerminalDisplayText } from '../../../utils/display-text/truncate.js';
import { countNoun } from '../../../utils/pluralize.js';
import { wrapHard } from '../../../utils/display-text/wrap.js';
import { getChromeContentWidth } from '../layout/chrome-rows.js';
import { FACT_INDENT } from '../recovery/prompt-text.js';
import {
  getConfirmOptions,
  chooseLegends,
  CONFIRM_QUESTION,
  CONFIRM_REASON_OPTIONAL,
  CONFIRM_REASON_HINTS,
  approvalTitle,
  getApprovalConfirmLabel,
  isIrreversibleActionClass,
  IRREVERSIBLE_NOTE,
  BORDER_ROWS,
  CARD_PADDING_ROWS,
  formatApprovalActionDescription,
  PANEL_GAP_ROWS,
} from './approval.js';
import { wrappedRows, approvalBoxTextWidth, wrapPathAwareText, pathAwareRows } from './measure.js';

/** The list's mark beside the opening option, for the options under it. */
const LIST_MORE_MARK = '  ↓ more';
/** The list's widest mark: beside a middle option, for the options above and under it. */
const LIST_SCROLL_MARK = '  ↑↓ more';
/** A mark beside the option row keeps the cells of its widest form: both page keys of a page. */
const OPTION_MARK_WIDTH = getTerminalCellWidth(PAGE_PAIR);
/**
 * A page beside an option narrower than this breaks most path parts, such as `.splitbrief/` or
 * `package.json`, into unreadable pieces. So the title gives way first, then an option row other
 * than the first carries no page. Beside a first row with less room, the facts take rows, or the
 * panel paints no option row.
 */
export const ROW_PAGE_CELLS = 12;

/**
 * The title as it rides on an option row, with the space after it: whole while a page of `page`
 * cells still fits in `room`, else its first words with `…`, never fewer than the first, which is
 * the warning word.
 */
function titleBesideOption(title: string, room: number, page: number): string {
  const words = title.split(' ');
  let kept = words.length;
  let head = title;
  while (kept > 1 && getTerminalCellWidth(head) + 1 + page > room) {
    kept -= 1;
    head = `${words.slice(0, kept).join(' ')}${ELLIPSIS}`;
  }
  return `${head} `;
}

interface ConfirmPanelRows {
  title: number;
  /** The label and the irreversible note as they wrap, one entry per row. */
  label: string[];
  note: string[];
  options: number[];
  /** The rows of the opening option, the one that confirms. */
  opening: number;
  /** The cells of the opening option with its whole name. */
  openingCells: number;
  /** The cells the list's mark takes beside the opening option, for the rows it hides. */
  openingMarkCells: number;
  /** The rows the reason step takes beyond the option rows, for its question and optional line. */
  reasonExtra: number;
  /** The taller legend: the choose step's or the reason step's. */
  legend: number;
  /** The taller step under the options gap: the options and the legend, or the reason step. */
  core: number;
}

function confirmPanelRows(actionClass: ActionClass, width: number): ConfirmPanelRows {
  const options = getConfirmOptions(actionClass);
  const lines = planListRows(options, { width });
  const [whole] = planListRows(options, { width: Number.POSITIVE_INFINITY });
  const optionRows = options.map((_, i) => lines.filter((line) => line.row === i).length);
  const chooseLegend = Math.max(
    ...chooseLegends(actionClass).map((legend) =>
      wrappedRows(fitKeyLegend(legendSegments(legend), width).text, width),
    ),
  );
  const chooseAnswer = optionRows.reduce((rows, optionRow) => rows + optionRow, 0);
  const reason = options.some((option) => option.key === 'r');
  const reasonAnswer = reason
    ? wrappedRows(CONFIRM_QUESTION, width) + 1 + wrappedRows(CONFIRM_REASON_OPTIONAL, width)
    : 0;
  const reasonLegend = reason ? wrappedRows(CONFIRM_REASON_HINTS, width) : 0;
  return {
    title: wrappedRows(approvalTitle(actionClass), width),
    label: wrapHard(getApprovalConfirmLabel(actionClass), width).split('\n'),
    note: isIrreversibleActionClass(actionClass)
      ? wrapHard(IRREVERSIBLE_NOTE, width).split('\n')
      : [],
    options: optionRows,
    opening: lines.filter((line) => line.row === 0).length,
    openingCells: whole?.cells ?? 0,
    openingMarkCells: whole ? getTerminalCellWidth(LIST_MORE_MARK) + markEnd(whole) : 0,
    reasonExtra: Math.max(0, reasonAnswer - chooseAnswer),
    legend: Math.max(chooseLegend, reasonLegend),
    core: Math.max(chooseAnswer + chooseLegend, reasonAnswer + reasonLegend),
  };
}

/**
 * Where the confirm panel paints. On the workflow screen it draws its own heavy box inside the
 * gutter (`box`). On a page it is the body of a titled overlay card (`card`), whose blank rows are
 * the panel's to give back. `width` is the width every line of text wraps to.
 */
export type ConfirmFrame =
  | Readonly<{ width: number; kind: 'box' }>
  | Readonly<{ width: number; kind: 'card'; card: OverlayCard }>;

type ConfirmSubject = Pick<TieredApprovalRequest, 'actionClass' | 'actionDescription'>;

export function ownConfirmFrame(paintWidth: number): Extract<ConfirmFrame, { kind: 'box' }> {
  return { width: approvalBoxTextWidth(paintWidth), kind: 'box' };
}

export function textOfFirstFact(request: ConfirmSubject) {
  return formatApprovalActionDescription(request.actionDescription).split('\n')[0] ?? '';
}

/** The blank rows an overlay card keeps: its padding rows and the row under its title. */
export interface CardSpacing {
  padding: boolean;
  titleGap: boolean;
}

const NO_CARD_SPACING: CardSpacing = { padding: false, titleGap: false };

/** The rows an overlay card keeps around its body: its border, its title and the blank rows kept. */
function cardRows(frame: ConfirmFrame, spacing: CardSpacing): number {
  if (frame.kind === 'box') return 0;
  return (
    BORDER_ROWS +
    wrappedRows(frame.card.title, frame.width) +
    (spacing.padding ? CARD_PADDING_ROWS : 0) +
    (spacing.titleGap ? 1 : 0)
  );
}

export interface ConfirmPanelFit {
  framed: boolean;
  card: CardSpacing;
  /** The rows the panel's own box takes: the region less the card's rows around it. */
  bodyRows: number;
  /** The rows the title paints, none when it rides on the option rows. */
  titleRows: number;
  /**
   * With no row for the title, the title as it rides on each option row, empty on a row where it
   * leaves no whole page; with a title row, none.
   */
  rowTitles: string[];
  /**
   * With the facts paging beside the options: the cells of a page, and the option rows that carry
   * it, from the first. A row with fewer cells than `ROW_PAGE_CELLS` carries none.
   */
  beside?: { width: number; rows: boolean[] };
  /** The blank rows kept: under the title, above the options, above the legend. */
  gaps: { title: boolean; options: boolean; legend: boolean };
  label: boolean;
  subject: string[];
  /** The cut rows of text, or in the one-row pager the pages not in view. */
  hidden: number;
  scroll?: { lines: string[]; start: number; height: number };
  /**
   * Where the cut mark paints, the cells its longer forms have there, and the cells any form may
   * take: on the title row, those the whole warning word leaves. Set with every pager.
   */
  mark?: { slot: 'title' | 'row' | 'option'; width: number; room: number };
  note: boolean;
  /** How many option rows paint, from the first. */
  options: number;
  /** The reason step paints its question and the optional line under its reason row. */
  question: boolean;
  legend: boolean;
}

/**
 * A region that cannot show the first option row with the whole warning word paints nothing. So
 * does a region that shows the facts neither on rows, under a title row that keeps the whole
 * warning word beside every form of their mark, nor in a page of `ROW_PAGE_CELLS` cells or more
 * beside the first option.
 */
const NO_ROWS: ConfirmPanelFit = {
  framed: false,
  card: NO_CARD_SPACING,
  bodyRows: 0,
  titleRows: 0,
  rowTitles: [],
  gaps: { title: false, options: false, legend: false },
  label: false,
  subject: [],
  hidden: 0,
  note: false,
  options: 0,
  question: false,
  legend: false,
};

/**
 * What a region of `boxRows` keeps of the panel. The option rows are the answer and the title is
 * the warning the answer decides, so they stay longest. A card gives way first by its own blank
 * rows: its padding rows, then the row under its title; it keeps its border and title. Then the
 * panel gives way by its blank rows: the one under the title, then the one above the legend, then
 * the one above the options, so the facts run into the keys last. A framed panel with no spare row
 * has no blank row. A region too short for the framed panel without its blank rows drops the border
 * and is filled in this order: the first option row, the title, the other option rows (all of them
 * or none, because the list marks the options it cannot show), the rows the reason step's question
 * and optional line take beyond the option rows. When the facts then keep neither a row nor a
 * readable page beside the first option, the question gives way to them. Then come the first line
 * of the action cut to one row with `…` at the cut, the legend, the disclosure, the label, the
 * irreversible note, the blank row above the options, the blank row above the legend. When the
 * facts keep neither under the title at its own rows or at one row, the mark on the title row
 * first drops its `…` where it would cut the warning word, then the legend takes only the rows the
 * facts leave, and after it the opening option paints alone, with the list's mark for the rows it
 * hides; a region where they still keep neither paints nothing. So the panel never asks without
 * its warning or its facts: the facts take rows only under a title row that keeps the whole warning
 * word beside every form of the mark their cut brings. Otherwise the facts page one row at a time
 * beside the first option, and with no row for the title, the title rides on that row too, cut at
 * a word when the facts need the cells, down to its first word beside the first option. A page
 * there keeps `ROW_PAGE_CELLS` cells or more. A title that wraps keeps its rows while its mark does
 * not ride on it. Otherwise it paints one row, cut with `…` at its end, and the rows it leaves go
 * to the fill. The first option row
 * confirms, so it paints only with its whole name and the whole warning word in view: on the title
 * row beside every form its mark takes, or beside that option with a page. A region that cannot
 * show both paints nothing, so no key confirms there. The label restates the title, so it gives
 * way before any disclosure line. The disclosure gives way from the bottom, a whole line at a time,
 * because the first lines name what runs. A row under the kept lines counts the cut rows, with a
 * blank row under it, as `clipPromptBodyRows` keeps the facts off the keys. With fewer than three rows for the text, or with every disclosure line in view and only
 * the label or the note cut, the title carries the count, so no row holds the count alone. A row
 * the whole lines leave free goes to the label. Every cut comes with a pager and a `mark` slot, so
 * the cut facts stay one key away. The reason step takes the option rows' place in the same panel
 * height: its reason row always, its question and optional line only with the rows the fill gave
 * them, and its legend on the same terms as the options' legend.
 */
export function fitConfirmPanel(input: {
  actionClass: ActionClass;
  actionDescription: string;
  frame: ConfirmFrame;
  boxRows: number;
}): ConfirmPanelFit {
  const { frame } = input;
  const rows = confirmPanelRows(input.actionClass, frame.width);
  const warning = approvalTitle(input.actionClass);
  const warningWord = warning.split(' ')[0] ?? warning;
  if (frame.width < Math.max(rows.openingCells, getTerminalCellWidth(warningWord))) return NO_ROWS;
  const descriptionLines = formatApprovalActionDescription(input.actionDescription).split('\n');
  const lines = descriptionLines.map((fact) => {
    const parts = wrapPathAwareText(fact, frame.width).split('\n');
    // Keep the final words of a disclosure together when the last line would hold one word alone.
    const last = parts.at(-1);
    const previous = parts.at(-2);
    if (last && previous && !last.includes(' ')) {
      const split = previous.lastIndexOf(' ');
      const pair = previous.slice(split + 1) + ' ' + last;
      if (split > 0 && getTerminalCellWidth(pair) <= frame.width) {
        parts[parts.length - 2] = previous.slice(0, split);
        parts[parts.length - 1] = pair;
      }
    }
    return parts;
  });
  const subjectRows = lines.flat();
  const minRows = confirmPanelMinRows(input, frame);
  const spare = input.boxRows - minRows;
  if (spare >= 0) {
    const card = {
      titleGap: frame.kind === 'card' && spare >= 4,
      padding: frame.kind === 'card' && spare >= 4 + CARD_PADDING_ROWS,
    };
    return {
      framed: frame.kind === 'box',
      card,
      // A card's body takes every row the card leaves, so its legend stands on the card's last
      // row. A box holds its own blank rows only.
      bodyRows:
        frame.kind === 'card'
          ? input.boxRows - cardRows(frame, card)
          : minRows + Math.min(spare, PANEL_GAP_ROWS),
      titleRows: rows.title,
      rowTitles: [],
      gaps: { title: spare >= PANEL_GAP_ROWS, options: spare >= 1, legend: spare >= 2 },
      label: true,
      subject: subjectRows,
      hidden: 0,
      note: true,
      options: rows.options.length,
      question: true,
      legend: true,
    };
  }
  for (const givesWay of GIVE_WAY_TO_FACTS) {
    const fill = (title: number) => {
      const fillWith = (parts: GiveWay[]) =>
        fitClippedPanel(input, { ...rows, title }, { descriptionLines, lines }, parts);
      const withQuestion = fillWith(givesWay);
      return withQuestion.options > 0 ? withQuestion : fillWith(['question', ...givesWay]);
    };
    const whole = fill(rows.title);
    const fit =
      rows.title > 1 && (whole.titleRows === 0 || whole.mark?.slot === 'title') ? fill(1) : whole;
    if (fit.options > 0) return fit;
  }
  return NO_ROWS;
}

type GiveWay = 'question' | 'ellipsis' | 'legend' | 'options';

/**
 * The parts that give way to the facts while the facts keep neither rows nor a page under the
 * title at either height, one more at each step: none, then the `…` of the mark on the title row,
 * then the legend, then the other option rows.
 */
const GIVE_WAY_TO_FACTS: GiveWay[][] = [
  [],
  ['ellipsis'],
  ['ellipsis', 'legend'],
  ['ellipsis', 'legend', 'options'],
];

/**
 * The fill of a region too short for the framed panel, with the title at `rows.title` rows, as
 * `fitConfirmPanel` orders it. With `question` in `givesWay` the question does not paint, with
 * `ellipsis` the mark on the title row drops its `…` where it would cut the warning word, with
 * `options` only the opening option paints, and with `legend` the legend takes only the rows the
 * facts leave.
 */
function fitClippedPanel(
  input: Parameters<typeof fitConfirmPanel>[0],
  rows: ConfirmPanelRows,
  facts: { descriptionLines: string[]; lines: string[][] },
  givesWay: GiveWay[],
): ConfirmPanelFit {
  const { frame } = input;
  const { descriptionLines, lines } = facts;
  const subjectRows = lines.flat();
  const warning = approvalTitle(input.actionClass);
  const warningWord = warning.split(' ')[0] ?? warning;
  const otherRows = rows.options.slice(1).reduce((total, optionRow) => total + optionRow, 0);
  const bodyRows = input.boxRows - cardRows(frame, NO_CARD_SPACING);
  if (bodyRows < rows.opening) return NO_ROWS;
  let room = bodyRows - rows.opening;
  const title = room >= rows.title;
  if (title) room -= rows.title;
  const options = !givesWay.includes('options') && room >= otherRows ? rows.options.length : 1;
  // One option row in view carries the list's mark for the rows it hides.
  if (options === 1 && frame.width < rows.openingCells + rows.openingMarkCells) {
    return NO_ROWS;
  }
  if (options > 1) room -= otherRows;
  const question = !givesWay.includes('question') && options > 1 && room >= rows.reasonExtra;
  if (question) room -= rows.reasonExtra;
  const legendFirst = !givesWay.includes('legend');
  const actionRows = title && room >= 1 ? 1 : 0;
  room -= actionRows;
  let legend = legendFirst && room >= rows.legend;
  if (legend) room -= rows.legend;
  room += actionRows;
  const textRoom = Math.max(0, room);
  // A count on its own row keeps a blank row under it, so it does not run into the options.
  const countRow = subjectRows.length > textRoom && textRoom >= 3;
  const lineRoom = countRow ? textRoom - 2 : textRoom;
  const subject: string[] = [];
  let cutRows: string[] | null = null;
  for (const line of lines) {
    if (subject.length + line.length > lineRoom) {
      if (subject.length === 0) {
        const hardRows = wrapHard(descriptionLines[0] ?? '', frame.width).split('\n');
        const kept = hardRows.slice(0, lineRoom);
        if (kept.length > 0 && kept.length < hardRows.length) {
          kept[kept.length - 1] = truncateTerminalDisplayText(
            hardRows.slice(kept.length - 1).join(''),
            frame.width,
          );
        }
        subject.push(...kept);
        cutRows = [...hardRows.slice(kept.length), ...lines.slice(1).flat()];
      }
      break;
    }
    subject.push(...line);
  }
  while (subject.at(-1)?.trim() === '') subject.pop();
  const label = rows.label.length <= lineRoom - subject.length;
  const hiddenFacts =
    (label ? 0 : rows.label.length) +
    (cutRows ?? subjectRows.slice(subject.length)).filter((row) => row.trim() !== '').length;
  const markRow = countRow && hiddenFacts > 0 && (label || subject.length > 0);
  const factRows = (label ? rows.label.length : 0) + subject.length;
  const note = room - factRows - (markRow ? 2 : 0) >= rows.note.length;
  const rowHidden = hiddenFacts + (note ? 0 : rows.note.length);
  // The pager holds rows, so a page is never taller than the rows the fit gave it.
  const rowScroll = {
    lines: [...rows.label, ...subjectRows, ...rows.note],
    start: label ? 0 : rows.label.length,
    height: factRows + (note ? rows.note.length : 0),
  };
  // A mark on the title row takes its longer forms beside the whole warning, and any form only
  // beside the whole warning word.
  const titleMark = {
    width: frame.width - getTerminalCellWidth(warning + FACT_INDENT),
    room: frame.width - getTerminalCellWidth(FACT_INDENT + warningWord + ELLIPSIS),
  };
  // Every form the mark of `scroll` takes on the title row keeps the warning word whole.
  const keepsWord = (scroll: NonNullable<ConfirmPanelFit['scroll']>, hidden: number) =>
    pageMarks(
      scroll,
      hidden,
      givesWay.includes('ellipsis') ? titleMark : { ...titleMark, room: Number.POSITIVE_INFINITY },
    ).every((mark) => getTerminalCellWidth(mark) <= titleMark.room);
  // The facts take rows only under a title row that keeps the whole warning word beside every
  // form of the mark their cut brings; otherwise they page beside the opening option.
  const onRows =
    title && subject.length > 0 && (markRow || rowHidden === 0 || keepsWord(rowScroll, rowHidden));
  let hidden = rowHidden;
  let scroll: ConfirmPanelFit['scroll'];
  let beside: ConfirmPanelFit['beside'];
  let rowTitles: string[] = [];
  if (onRows) {
    room -= factRows + (markRow ? 1 : 0) + (note ? rows.note.length : 0);
    if (hidden > 0) scroll = rowScroll;
  } else {
    // The facts page beside the option in view. With every option row in view, only the opening
    // option, the one that confirms, carries them, beside a list with no mark. In a list of one
    // row, every page fits beside every option row that keeps `ROW_PAGE_CELLS` cells for it and
    // its list mark; a row with fewer carries no page and no mark. With the title and the mark on
    // the row too, the opening option sets the page by the title it keeps whole beside
    // `ROW_PAGE_CELLS`, and each option row then keeps the longest title that leaves a whole page,
    // down to none beside an option too wide for it. The opening option keeps its name and a page
    // of `ROW_PAGE_CELLS` cells or more, and with no title row at least the warning word, or the
    // panel paints nothing. With no title row, the option row ends at its list mark.
    const optionLines = planListRows(getConfirmOptions(input.actionClass), {
      width: frame.width,
      end: title,
    });
    const roomBeside = (row: number, listMark: string) =>
      frame.width -
      Math.max(
        ...optionLines
          .filter((line) => line.row === row)
          .map((line) => line.cells + (listMark ? markEnd(line) : 0)),
      ) -
      getTerminalCellWidth(SOFT_SEP + listMark);
    const listed = options > 1;
    const openingRoom = roomBeside(0, listed ? '' : title ? LIST_SCROLL_MARK : LIST_MORE_MARK);
    const rooms = [
      openingRoom,
      ...(listed
        ? []
        : rows.options.slice(1).map((_, index) => roomBeside(index + 1, LIST_SCROLL_MARK))),
    ];
    // With no title row, the mark of the pages rides on the option row that carries a page.
    const pageMark = title ? 0 : getTerminalCellWidth(FACT_INDENT) + OPTION_MARK_WIDTH;
    const opening = openingRoom - pageMark;
    const openingPage = title
      ? opening
      : opening - getTerminalCellWidth(titleBesideOption(warning, opening, ROW_PAGE_CELLS));
    if (openingPage < ROW_PAGE_CELLS) return NO_ROWS;
    const carries = rooms.map((room, row) => row === 0 || room - pageMark >= ROW_PAGE_CELLS);
    const factWidth = Math.min(
      openingPage,
      ...rooms.slice(1).flatMap((room, index) => (carries[index + 1] ? [room - pageMark] : [])),
    );
    if (!title) {
      rowTitles = rooms.map((room, row) => {
        const page = carries[row] ? pageMark + factWidth : 0;
        const rowTitle = titleBesideOption(warning, room, page);
        return row === 0 || getTerminalCellWidth(rowTitle) + page <= room ? rowTitle : '';
      });
    }
    const pages = [
      ...descriptionLines,
      getApprovalConfirmLabel(input.actionClass),
      ...(rows.note.length > 0 ? [IRREVERSIBLE_NOTE] : []),
    ].flatMap((fact) => wrapPathAwareText(fact, factWidth).split('\n'));
    scroll = { lines: pages, start: 0, height: 1 };
    hidden = pages.length - 1;
    beside = { width: factWidth, rows: carries };
  }
  if (!legendFirst) {
    legend = room >= rows.legend;
    if (legend) room -= rows.legend;
  }
  const markSlot = onRows && markRow ? 'row' : title ? 'title' : 'option';
  const markCells =
    markSlot === 'row'
      ? { width: frame.width, room: frame.width }
      : markSlot === 'title'
        ? titleMark
        : { width: OPTION_MARK_WIDTH, room: OPTION_MARK_WIDTH };
  // The warning word is whole on the title row, beside every form a mark there takes, or beside
  // the opening option, or the panel paints nothing.
  if (scroll && markSlot === 'title' && !keepsWord(scroll, hidden)) {
    return NO_ROWS;
  }
  return {
    framed: false,
    card: NO_CARD_SPACING,
    bodyRows,
    titleRows: title ? rows.title : 0,
    rowTitles,
    ...(beside && { beside }),
    gaps: { title: false, options: room >= 1, legend: room >= 2 },
    label: onRows && label,
    subject: onRows ? subject : [],
    hidden,
    ...(scroll && {
      scroll,
      mark: { slot: markSlot, ...markCells },
    }),
    note: onRows && note,
    options,
    question,
    legend,
  };
}

/**
 * Every form the cut mark of `scroll` takes: at the opening, and on a page in view at the top, at
 * the bottom and between them, where the pager reaches a page there.
 */
function pageMarks(
  scroll: NonNullable<ConfirmPanelFit['scroll']>,
  hidden: number,
  cells: { width: number; room: number },
): string[] {
  const last = Math.max(0, scroll.lines.length - scroll.height);
  const keyAt = (start: number) =>
    inlineMenuPageKeys({ kind: 'inline', start, pageSize: scroll.height, last }, true)?.label;
  const between =
    scroll.start > 0 && scroll.start < last
      ? [scroll.start]
      : scroll.height < last
        ? [scroll.height]
        : [];
  return [
    { start: scroll.start, paged: false },
    ...[0, last, ...between].map((start) => ({ start, paged: true })),
  ].flatMap(({ start, paged }) => {
    const key = keyAt(start);
    return key === undefined ? [] : [confirmMark({ hidden, paged, key, ...cells })];
  });
}

/**
 * The cut mark in the longest form that fits its slot: the count with the page key and its verb,
 * the count with the key in `width` cells, then `…` with the key in `room` cells, then the key
 * alone. A page in view drops the count, which no longer holds.
 */
export function confirmMark(input: {
  hidden: number;
  paged: boolean;
  key: string;
  width: number;
  room: number;
}): string {
  const { key, width } = input;
  const fits = (form: string) => getTerminalCellWidth(form) <= width;
  const count = `${ELLIPSIS} ${countNoun(input.hidden, 'more line')}`;
  const scroll = `${key} scroll`;
  if (input.paged) return fits(scroll) ? scroll : key;
  const cut = `${ELLIPSIS} ${key}`;
  return (
    [`${count}${SOFT_SEP}${scroll}`, `${count}${SOFT_SEP}${key}`].find(fits) ??
    (getTerminalCellWidth(cut) <= input.room ? cut : key)
  );
}

/** The fewest rows that keep every line of the panel in view: no blank row, no count. */
export function confirmPanelMinRows(
  request: Pick<TieredApprovalRequest, 'actionClass' | 'actionDescription'>,
  frame: ConfirmFrame,
): number {
  const rows = confirmPanelRows(request.actionClass, frame.width);
  return (
    (frame.kind === 'box' ? BORDER_ROWS : cardRows(frame, NO_CARD_SPACING)) +
    rows.title +
    rows.label.length +
    pathAwareRows(formatApprovalActionDescription(request.actionDescription), frame.width) +
    rows.note.length +
    rows.core
  );
}

/**
 * Whether a card can take the question in a region of `regionRows`: every line of it in view and
 * every key of its legends whole. The card is narrower than the panel's own box, so a legend sheds
 * a key in the card that the box still shows.
 */
export function confirmCardFits(
  request: Pick<TieredApprovalRequest, 'actionClass' | 'actionDescription'>,
  frame: Extract<ConfirmFrame, { kind: 'card' }>,
  regionRows: number,
): boolean {
  return (
    chooseLegends(request.actionClass).every(
      (legend) => fitKeyLegend(legendSegments(legend), frame.width).text === legend,
    ) && confirmPanelMinRows(request, frame) <= regionRows
  );
}

/** The rows the panel's own box takes, every blank row and disclosure line in view. */
export function getConfirmPanelRows(
  request: TieredApprovalRequest,
  frame: Extract<ConfirmFrame, { kind: 'box' }>,
): number {
  return confirmPanelMinRows(request, frame) + PANEL_GAP_ROWS;
}

export function getApprovalPromptRows(state: ApprovalPromptState, cols: number): number {
  if (state.status !== 'pending') return 0;
  return getConfirmPanelRows(state.request, ownConfirmFrame(getChromeContentWidth(cols)));
}
