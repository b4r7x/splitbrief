import { describe, expect, it } from 'vitest';
import { items } from '#testing/helpers/scroll-items.js';
import { planListEntries } from '../list-row/rows.js';
import { computeListDisplayWindow, isItemIndexVisible } from './scroll-window.js';

describe('computeListDisplayWindow', () => {
  it('keeps a combined mark and the start of the selected item within two rows', () => {
    const items = [0, 0, 1, 1, 1, 2, 2].map((row, index) => ({ row, index }));
    const window = computeListDisplayWindow({ items, selectedIndex: 3, rowBudget: 2 });

    expect(
      window.visibleSlots.flatMap((slot) => (slot.kind === 'item' ? [slot.item.index] : [])),
    ).toEqual([2]);
    expect(window.visibleSlots[0]).toMatchObject({ kind: 'indicator', direction: 'both' });
    expect(window.showScrollUp).toBe(true);
    expect(window.showScrollDown).toBe(true);
  });

  it('charges grouped list entries for the rows they render', () => {
    const entries = planListEntries(
      [
        {
          name: 'First',
          description: 'This description is on its own row',
          descriptionBelow: true,
        },
        {
          name: 'Second',
          description: 'This description is on its own row',
          descriptionBelow: true,
        },
        { name: 'Third' },
      ],
      { width: 50 },
    );
    const input = {
      items: [...entries.values()],
      selectedIndex: 0,
      rowBudget: 3,
      itemHeight: (lines: readonly unknown[]) => lines.length,
    };
    const window = computeListDisplayWindow(input);
    const visibleRows = window.visibleSlots.reduce(
      (rows, slot) => rows + (slot.kind === 'item' ? slot.item.length : 1),
      0,
    );

    expect(visibleRows).toBe(3);
    expect(window.visibleSlots.at(-1)).toMatchObject({ kind: 'indicator', direction: 'down' });
  });

  it('shows every item without indicators when all display rows fit', () => {
    const window = computeListDisplayWindow({
      items: [1, 2, 3, 4, 5, 6],
      selectedIndex: 0,
      rowBudget: 6,
    });

    expect(window.visibleSlots).toHaveLength(6);
    expect(window.visibleSlots.every((slot) => slot.kind === 'item')).toBe(true);
  });

  it('counts indicators inside the row budget', () => {
    const window = computeListDisplayWindow({
      items,
      selectedIndex: 15,
      rowBudget: 5,
    });

    expect(window.visibleSlots).toHaveLength(5);
    expect(window.visibleSlots[0]).toMatchObject({ kind: 'indicator', direction: 'up' });
    expect(window.visibleSlots.at(-1)).toMatchObject({ kind: 'indicator', direction: 'down' });
  });

  it('counts section headers inside the row budget and drops a gap with no row under it', () => {
    const window = computeListDisplayWindow({
      items: [
        { id: 'p1', scope: 'project' },
        { id: 'p2', scope: 'project' },
        { id: 'g1', scope: 'global' },
      ],
      selectedIndex: 0,
      rowBudget: 5,
      section: {
        by: (item) => item.scope,
        gapBetweenSections: true,
      },
    });

    expect(window.visibleSlots.map((slot) => slot.kind)).toEqual([
      'header',
      'item',
      'item',
      'indicator',
    ]);
    expect(window.visibleSlots[0]).toEqual({
      kind: 'header',
      itemIndex: 0,
      section: 'project',
    });
  });

  it('never ends the window on a section header whose rows are below the fold', () => {
    const window = computeListDisplayWindow({
      items: [
        { id: 'p1', scope: 'project' },
        { id: 'p2', scope: 'project' },
        { id: 'p3', scope: 'project' },
        { id: 'g1', scope: 'global' },
        { id: 'g2', scope: 'global' },
      ],
      selectedIndex: 0,
      rowBudget: 7,
      section: {
        by: (item) => item.scope,
        gapBetweenSections: true,
      },
    });

    expect(window.visibleSlots.map((slot) => slot.kind)).toEqual([
      'header',
      'item',
      'item',
      'item',
      'indicator',
    ]);
  });

  it('names every hidden side in a 2-row window, on one row when both sides hide items', () => {
    const shapes = [0, 1, 2, 3].map((selectedIndex) =>
      computeListDisplayWindow({
        items: ['a', 'b', 'c', 'd'],
        selectedIndex,
        rowBudget: 2,
      }).visibleSlots.map((slot) =>
        slot.kind === 'indicator' ? slot.direction : slot.kind === 'item' ? slot.item : slot.kind,
      ),
    );

    expect(shapes).toEqual([
      ['a', 'down'],
      ['both', 'b'],
      ['both', 'c'],
      ['up', 'd'],
    ]);
  });
});

describe('totalSlots', () => {
  it('counts only items for a plain list', () => {
    const window = computeListDisplayWindow({
      items: ['a', 'b', 'c'],
      selectedIndex: 0,
      rowBudget: 10,
    });

    expect(window.totalSlots).toBe(3);
  });

  it('counts items plus section headers', () => {
    const list = Array.from({ length: 9 }, (_, index) => ({
      id: `i${index}`,
      scope: `s${Math.floor(index / 3)}`,
    }));
    const window = computeListDisplayWindow({
      items: list,
      selectedIndex: 0,
      rowBudget: 20,
      section: { by: (item) => item.scope },
    });

    expect(window.totalSlots).toBe(12);
  });

  it('counts items plus section headers plus inter-section gaps', () => {
    const list = Array.from({ length: 9 }, (_, index) => ({
      id: `i${index}`,
      scope: `s${Math.floor(index / 3)}`,
    }));
    const window = computeListDisplayWindow({
      items: list,
      selectedIndex: 0,
      rowBudget: 20,
      section: { by: (item) => item.scope, gapBetweenSections: true },
    });

    expect(window.totalSlots).toBe(14);
  });

  it('counts items plus decoration rows', () => {
    const window = computeListDisplayWindow({
      items: ['a', 'b', 'c', 'd'],
      selectedIndex: 0,
      rowBudget: 10,
      decorations: { after: (_item, index) => index === 1 },
    });

    expect(window.totalSlots).toBe(5);
  });

  it('is 0 for an empty list', () => {
    const window = computeListDisplayWindow({
      items: [],
      selectedIndex: 0,
      rowBudget: 10,
    });

    expect(window.totalSlots).toBe(0);
    expect(window.visibleSlots).toEqual([]);
  });

  it('is 0 when the row budget is zero', () => {
    const window = computeListDisplayWindow({
      items: ['a', 'b'],
      selectedIndex: 0,
      rowBudget: 0,
    });

    expect(window.totalSlots).toBe(0);
  });
});

describe('isItemIndexVisible', () => {
  it('returns false when the row budget is zero', () => {
    expect(
      isItemIndexVisible({
        items: ['alpha', 'beta'],
        selectedIndex: 0,
        rowBudget: 0,
      }),
    ).toBe(false);
  });

  it('keeps the selected logical item visible and rejects an empty list', () => {
    const selectedIndex = 20;
    const display = computeListDisplayWindow({
      items,
      selectedIndex,
      rowBudget: 4,
    });

    expect(
      display.visibleSlots.some((slot) => slot.kind === 'item' && slot.itemIndex === selectedIndex),
    ).toBe(true);
    expect(isItemIndexVisible({ items, selectedIndex, rowBudget: 4 })).toBe(true);
    expect(
      isItemIndexVisible({
        items: [],
        selectedIndex: 0,
        rowBudget: 4,
      }),
    ).toBe(false);
  });
});

describe('isItemIndexVisible for a row that is not the selected row', () => {
  const list = { items: ['alpha', 'beta', 'gamma', 'delta'], selectedIndex: 0, rowBudget: 2 };

  it('is false for a row out of the window', () => {
    expect(isItemIndexVisible({ ...list, itemIndex: 3 })).toBe(false);
  });

  it('is true for a row in the window', () => {
    expect(isItemIndexVisible({ ...list, selectedIndex: 3, itemIndex: 3 })).toBe(true);
  });
});

describe('decoration slots', () => {
  it('renders before and after slots around their item and counts them in the budget', () => {
    const window = computeListDisplayWindow({
      items: ['alpha', 'beta', 'gamma'],
      selectedIndex: 0,
      rowBudget: 4,
      decorations: {
        before: (item) => item === 'alpha',
        after: (item) => item === 'beta',
      },
    });

    expect(window.visibleSlots.map((slot) => slot.kind)).toEqual([
      'before',
      'item',
      'item',
      'indicator',
    ]);
    expect(window.visibleSlots[0]).toEqual({ kind: 'before', itemIndex: 0 });
  });

  it('keeps the selected item visible when decorations crowd the window', () => {
    expect(
      isItemIndexVisible({
        items,
        selectedIndex: 20,
        rowBudget: 6,
        decorations: { before: () => true, after: () => true },
      }),
    ).toBe(true);
  });
});

describe('section headers', () => {
  it('renders a section boundary as a gap only when headerFor is false', () => {
    const window = computeListDisplayWindow({
      items: [
        { id: 'p1', scope: 'project' },
        { id: 'g1', scope: 'global' },
      ],
      selectedIndex: 0,
      rowBudget: 6,
      section: {
        by: (item) => item.scope,
        gapBetweenSections: true,
        headerFor: (scope) => scope === 'project',
      },
    });

    expect(window.visibleSlots.map((slot) => slot.kind)).toEqual(['header', 'item', 'gap', 'item']);
  });
});

describe('pinnedHead', () => {
  it('keeps the head of the list on screen where an unpinned list would already have scrolled', () => {
    const unpinned = computeListDisplayWindow({ items, selectedIndex: 5, rowBudget: 8 });
    expect(unpinned.scrollOffset).toBeGreaterThan(0);

    const window = computeListDisplayWindow({
      items,
      selectedIndex: 5,
      rowBudget: 8,
      pinnedHead: 8,
    });

    expect(window.scrollOffset).toBe(0);
    expect(window.showScrollUp).toBe(false);
    expect(
      window.visibleSlots.filter((slot) => slot.kind === 'item').map((slot) => slot.itemIndex),
    ).toEqual(expect.arrayContaining([0, 1, 2, 3, 4, 5]));
  });

  it('keeps the selection on screen when the pinned head is taller than the window', () => {
    const window = computeListDisplayWindow({
      items,
      selectedIndex: 7,
      rowBudget: 5,
      pinnedHead: 8,
    });

    expect(
      window.visibleSlots.filter((slot) => slot.kind === 'item').map((slot) => slot.itemIndex),
    ).toContain(7);
  });

  it('scrolls normally once the selection leaves the pinned head', () => {
    const window = computeListDisplayWindow({
      items,
      selectedIndex: 20,
      rowBudget: 10,
      pinnedHead: 3,
    });

    expect(window.scrollOffset).toBeGreaterThan(0);
  });
});

describe('decorations', () => {
  it('never renders a decoration for an item that scrolled out of the window', () => {
    for (const selectedIndex of [8, 9]) {
      const window = computeListDisplayWindow({
        items,
        selectedIndex,
        rowBudget: 7,
        decorations: {
          before: (_item, index) => index % 3 === 0,
          after: (_item, index) => index % 4 === 0,
        },
      });
      const visible = window.visibleSlots
        .filter((slot) => slot.kind === 'item')
        .map((slot) => slot.itemIndex);

      for (const slot of window.visibleSlots) {
        if (slot.kind === 'before' || slot.kind === 'after') {
          expect(visible).toContain(slot.itemIndex);
        }
      }
    }
  });
});

describe('scroll offset', () => {
  it('is the row of the first shown slot, so a window with nothing below ends on the last row', () => {
    const misses: string[] = [];
    for (const sections of [2, 3, 4, 5]) {
      for (const per of [1, 2, 3, 4]) {
        const list = Array.from({ length: sections * per }, (_, index) => ({
          scope: `s${Math.floor(index / per)}`,
        }));
        for (const gapBetweenSections of [false, true]) {
          for (const afterRows of [false, true]) {
            for (let rowBudget = 3; rowBudget <= 25; rowBudget++) {
              const window = computeListDisplayWindow({
                items: list,
                selectedIndex: list.length - 1,
                rowBudget,
                section: { by: (item) => item.scope, gapBetweenSections },
                decorations: { after: (_item, index) => afterRows && index % 2 === 0 },
              });
              if (
                !window.showScrollDown &&
                window.scrollOffset + window.contentRows !== window.totalSlots
              ) {
                misses.push(
                  `${sections}x${per} gaps=${gapBetweenSections} after=${afterRows} rowBudget=${rowBudget}`,
                );
              }
            }
          }
        }
      }
    }
    expect(misses).toEqual([]);
  });
});

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('computeListDisplayWindow properties', () => {
  it('keeps every item reachable and visible across 200 random configurations', () => {
    const random = seededRandom(20260823);
    const pick = (max: number) => Math.floor(random() * max);
    let pinnedAssertions = 0;

    for (let iteration = 0; iteration < 200; iteration++) {
      const itemCount = 1 + pick(40);
      const sectionCount = 1 + pick(3);
      const list = Array.from({ length: itemCount }, (_, index) => ({
        index,
        scope: `s${Math.floor((index * sectionCount) / itemCount)}`,
      }));
      const rowBudget = 5 + pick(8);
      const pinnedHead = pick(9);
      const decorateBefore = random() < 0.5;
      const decorateAfter = random() < 0.5;
      const withSections = random() < 0.5;
      const config = {
        items: list,
        rowBudget,
        pinnedHead,
        decorations: {
          before: (_item: { index: number }, index: number) => decorateBefore && index % 3 === 0,
          after: (_item: { index: number }, index: number) => decorateAfter && index % 4 === 0,
        },
        ...(withSections
          ? {
              section: {
                by: (item: { scope: string }) => item.scope,
                gapBetweenSections: true,
                headerFor: (scope: string) => scope !== 's1',
              },
            }
          : {}),
      };

      const seen = new Set<number>();
      let selectedIndex = 0;
      for (let step = 0; step <= itemCount; step++) {
        const window = computeListDisplayWindow({ ...config, selectedIndex });
        const visible = window.visibleSlots
          .filter((slot) => slot.kind === 'item')
          .map((slot) => slot.itemIndex);

        expect(visible).toContain(selectedIndex);
        for (const index of visible) seen.add(index);

        for (const slot of window.visibleSlots) {
          if (slot.kind === 'before' || slot.kind === 'after') {
            expect(visible).toContain(slot.itemIndex);
          }
        }

        if (selectedIndex < pinnedHead) {
          const unpinned = computeListDisplayWindow({ ...config, selectedIndex, pinnedHead: 0 });
          expect(window.scrollOffset).toBeLessThanOrEqual(unpinned.scrollOffset);
          const untrimmed = computeListDisplayWindow({ ...config, selectedIndex, rowBudget: 200 });
          const selectedSlot = untrimmed.visibleSlots.findIndex(
            (slot) => slot.kind === 'item' && slot.itemIndex === selectedIndex,
          );
          if (selectedSlot < rowBudget - 1) expect(window.scrollOffset).toBe(0);
          if (window.scrollOffset === 0) {
            const head = visible.slice(0, Math.min(pinnedHead, visible.length));
            expect(head).toEqual([...Array(head.length).keys()]);
          }
          if (unpinned.scrollOffset > 0 && window.scrollOffset === 0) pinnedAssertions++;
        }

        if (selectedIndex === itemCount - 1) break;
        const lastVisible = visible.at(-1) ?? selectedIndex;
        selectedIndex = Math.min(itemCount - 1, Math.max(lastVisible, selectedIndex + 1));
      }

      expect(seen.size).toBe(itemCount);
      expect(selectedIndex).toBe(itemCount - 1);
    }

    expect(pinnedAssertions).toBeGreaterThan(0);
  });
});
