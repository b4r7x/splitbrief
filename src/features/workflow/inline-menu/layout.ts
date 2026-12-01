import { computeListDisplayWindow } from '../../../components/pickers/scroll-window.js';
import { getScrollViewportContentWidth } from '../../../components/scrollbar.js';
import { planListRows, type ListRowModel } from '../../../components/list-row/plan.js';
import { getChromeContentWidth } from '../layout/chrome-rows.js';
import { getTerminalCellWidth } from '../../../utils/display-text/width.js';

export function inlineMenuLayout(
  rows: readonly { label: string; consequence: string }[],
  cols: number,
) {
  const width = getChromeContentWidth(cols);
  const innerWidth = Math.max(1, width - 4);
  const items = rows.map(
    (row): ListRowModel => ({
      name: row.label,
      description: row.consequence,
      keepWhole: 'label',
      wrapName: true,
    }),
  );
  const nameColumnLimit = Math.max(0, ...rows.map((row) => getTerminalCellWidth(row.label)));
  const lines = planListRows(items, { width: innerWidth });
  return {
    width,
    innerWidth,
    items,
    lines,
    nameColumnLimit,
    bodyRows: lines.length,
    height: lines.length + 4,
  };
}

export function fitInlineMenuFrame(
  layout: ReturnType<typeof inlineMenuLayout>,
  boxHeight: number,
  listRows: number,
) {
  const scrolling = listRows < layout.bodyRows;
  const width = scrolling
    ? getScrollViewportContentWidth(layout.innerWidth, 'padding')
    : layout.innerWidth;
  const lines = scrolling
    ? planListRows(layout.items, { width, nameColumnLimit: layout.nameColumnLimit })
    : layout.lines;
  const lists = layout.items.map((item, selected) => {
    const plan = (lines: typeof layout.lines) => ({
      lines,
      window: computeListDisplayWindow({
        items: lines,
        rowBudget: listRows,
        selectedIndex: lines.findIndex((line) => line.row === selected),
      }),
    });
    const full = plan(lines);
    if (!scrolling || full.window.requiredRows <= listRows) return full;

    const compact = planListRows([item], { width, nameColumnLimit: width });
    const first = lines.findIndex((line) => line.row === selected);
    const last = lines.findLastIndex((line) => line.row === selected);
    return compact.length < last - first + 1
      ? plan([
          ...lines.slice(0, first),
          ...compact.map((line) => ({ ...line, row: selected })),
          ...lines.slice(last + 1),
        ])
      : full;
  });
  return {
    height: boxHeight - listRows + Math.max(0, ...lists.map(({ window }) => window.height)),
    lists,
  };
}

/**
 * What a box of `boxHeight` rows paints around `bodyRows` action rows. The actions go first. The
 * border needs 3 spare rows, and the rows inside it go to the title, the legend and then the extra
 * rows, so no spare row stays empty. When the actions do not fit, the list scrolls.
 */
export function inlineMenuChrome(boxHeight: number, bodyRows: number) {
  const spareRows = boxHeight - bodyRows;
  const framed = spareRows >= 3;
  const innerRows = spareRows - (framed ? 2 : 0);
  return {
    framed,
    titled: innerRows >= 1,
    legend: innerRows >= 2,
    listRows: Math.min(bodyRows, boxHeight),
    extraRows: Math.max(0, innerRows - 2),
  };
}
