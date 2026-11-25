import { describe, expect, it } from 'vitest';
import { computeListDisplayWindow } from './scroll-window.js';

/** Items of `parts` rows each, flattened to one slot per row, as planListRows gives them. */
function lines(items: number, parts: number) {
  return Array.from({ length: items * parts }, (_, slot) => ({
    row: Math.floor(slot / parts),
    part: slot % parts,
  }));
}

function shownParts(items: number, parts: number, rowBudget: number, selectedRow: number) {
  const all = lines(items, parts);
  const { visibleSlots } = computeListDisplayWindow({
    items: all,
    selectedIndex: all.findIndex((line) => line.row === selectedRow),
    rowBudget,
  });
  return visibleSlots.flatMap((slot) =>
    slot.kind === 'item' && slot.item.row === selectedRow ? [slot.item.part] : [],
  );
}

describe('a list window shows the selected item whole when the budget holds it', () => {
  it.each([
    { items: 4, parts: 2, rowBudget: 4, selectedRow: 1 },
    { items: 4, parts: 2, rowBudget: 4, selectedRow: 2 },
    { items: 3, parts: 3, rowBudget: 5, selectedRow: 1 },
  ])('$items items of $parts rows, budget $rowBudget, row $selectedRow selected', (input) => {
    expect(shownParts(input.items, input.parts, input.rowBudget, input.selectedRow)).toEqual(
      Array.from({ length: input.parts }, (_, part) => part),
    );
  });
});
