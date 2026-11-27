import { describe, expect, it } from 'vitest';
import { items } from '#testing/helpers/scroll-items.js';
import { availableRows, keepInViewWindow, windowSlice } from './scroll-offset.js';
import { computeListDisplayWindow } from './scroll-window.js';

describe('availableRows', () => {
  it('subtracts chrome rows from terminal rows', () => {
    expect(availableRows({ rows: 40, chromeRows: 2 })).toBe(38);
  });

  it('uses the floor when chrome exceeds rows', () => {
    expect(availableRows({ rows: 6, chromeRows: 12, floor: 2 })).toBe(2);
  });

  it('normalizes negative row inputs and budgets', () => {
    expect(availableRows({ rows: -4, chromeRows: -2, floor: -1 })).toBe(0);
    expect(
      computeListDisplayWindow({
        items: ['alpha'],
        selectedIndex: 0,
        rowBudget: -3,
      }).visibleSlots,
    ).toEqual([]);
  });
});

describe('windowSlice', () => {
  it('returns the visible slice around the selected index', () => {
    const window = windowSlice({
      items,
      selectedIndex: 15,
      windowSize: 5,
    });

    expect(window.visibleSlice).toEqual([13, 14, 15, 16, 17]);
    expect(window.showScrollUp).toBe(true);
    expect(window.showScrollDown).toBe(true);
  });

  it('returns an empty window for a zero or negative row budget', () => {
    for (const windowSize of [0, -2]) {
      expect(windowSlice({ items, selectedIndex: 15, windowSize })).toEqual({
        scrollOffset: 0,
        visibleSlice: [],
        showScrollUp: false,
        showScrollDown: false,
      });
    }
  });
});

describe('keepInViewWindow', () => {
  const ones = (count: number) => Array.from({ length: count }, () => 1);
  function first(previous: number, index: number, totalItems = items.length): number {
    return keepInViewWindow({ previous, index, heights: ones(totalItems), rowBudget: 5 }).first;
  }

  it('holds the first entry while the index stays inside the window', () => {
    expect(first(0, 4)).toBe(0);
    expect(first(1, 3)).toBe(1);
  });

  it('moves by the least that brings the index back into view', () => {
    expect(first(0, 5)).toBe(1);
    expect(first(10, 9)).toBe(9);
  });

  it('lands on the last window when the selection wraps to the end', () => {
    expect(first(0, 29)).toBe(25);
  });

  it('pins to the start when every item fits', () => {
    expect(first(3, 3, 4)).toBe(0);
  });

  it('holds whole entries of any height and fills the rows from the end of the list', () => {
    const heights = [1, 1, 1, 2, 1, 1];
    const window = (previous: number, index: number) =>
      keepInViewWindow({ previous, index, heights, rowBudget: 4 });
    expect(window(0, 0)).toEqual({ first: 0, end: 3 });
    expect(window(0, 3)).toEqual({ first: 1, end: 4 });
    expect(window(1, 5)).toEqual({ first: 3, end: 6 });
    expect(window(3, 2)).toEqual({ first: 2, end: 5 });
  });

  it('keeps an entry taller than the rows as the whole window', () => {
    expect(keepInViewWindow({ previous: 0, index: 0, heights: [3, 1], rowBudget: 2 })).toEqual({
      first: 0,
      end: 1,
    });
  });
});
