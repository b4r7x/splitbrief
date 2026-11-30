import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ReactElement } from 'react';
import { Box, Text } from 'ink';
import { renderFeature, tick } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { glyph } from '../../lib/glyphs.js';
import { ListViewport } from './list-viewport.js';
import { computeListDisplayWindow } from './scroll-window.js';

const SCROLL_THUMB = glyph('scrollThumb');
const SCROLL_TRACK = glyph('scrollTrack');

function countGlyph(frame: string, char: string): number {
  return frame.split('').filter((c) => c === char).length;
}

function nonEmptyLines(frame: string): string[] {
  return frame.split('\n').filter((line) => line.trim().length > 0);
}

function barLines(frame: string): string[] {
  return nonEmptyLines(frame).filter((line) => {
    const last = line.trimEnd().at(-1);
    return last === SCROLL_THUMB || last === SCROLL_TRACK;
  });
}

describe('ListViewport', () => {
  beforeEach(() => {
    resetAllStores();
  });

  afterEach(() => {
    resetAllStores();
  });

  it('renders an explicit row budget including section headers and gaps', async () => {
    const items = [
      { id: 'p1', scope: 'project' },
      { id: 'p2', scope: 'project' },
      { id: 'g1', scope: 'global' },
    ];

    const ui = renderFeature(
      <ListViewport
        items={items}
        selectedIndex={0}
        width={40}
        getKey={(item) => item.id}
        rowBudget={6}
        section={{
          by: (item) => item.scope,
          gapBetweenSections: true,
        }}
        renderItem={(item) => <Text>{item.id}</Text>}
      />,
    );
    await tick(20);

    const frame = ui.lastFrame() ?? '';
    const lines = frame.split('\n');
    expect(lines.length).toBeLessThanOrEqual(6);
    for (const label of ['project', 'p1', 'p2', 'global', 'g1']) {
      expect(frame).toContain(label);
    }
    expect(lines.some((line) => line.trim() === '')).toBe(true);

    ui.unmount();
  });

  it('caps terminal-budget lists at maxVisible display rows including headers', async () => {
    const items = [
      { id: 'p1', scope: 'project' },
      { id: 'p2', scope: 'project' },
      { id: 'p3', scope: 'project' },
      { id: 'g1', scope: 'global' },
      { id: 'g2', scope: 'global' },
      { id: 'g3', scope: 'global' },
    ];

    const ui = renderFeature(
      <ListViewport
        items={items}
        selectedIndex={0}
        getKey={(item) => item.id}
        rows={40}
        chromeRows={30}
        maxVisible={5}
        section={{
          by: (item) => item.scope,
        }}
        renderItem={(item) => <Text>{item.id}</Text>}
      />,
    );
    await tick(20);

    const lines = (ui.lastFrame() ?? '').split('\n').filter((line) => line.trim().length > 0);
    expect(lines.map((line) => line.trim())).toEqual(['project', 'p1', 'p2', 'p3', '↓ more']);

    ui.unmount();
  });

  it('keeps the first row and the scroll marker on the edges when the next section needs two rows', () => {
    const ui = renderFeature(
      <ListViewport
        items={['alpha', 'bravo', 'charlie', 'delta']}
        selectedIndex={0}
        getKey={(name) => name}
        rowBudget={5}
        section={{ by: (name) => (name < 'charlie' ? 'Project' : 'Global') }}
        renderItem={(name) => <Text>{name}</Text>}
      />,
    );
    try {
      const lines = ui.lastFrame().split('\n');
      expect(lines.map((line) => line.trim())).toEqual(['Project', 'alpha', 'bravo', '', '↓ more']);
    } finally {
      ui.unmount();
    }
  });

  it('collapses list content when the viewport has no safe rows', async () => {
    const ui = renderFeature(
      <ListViewport
        items={[]}
        selectedIndex={0}
        width={40}
        getKey={(item: string) => item}
        rows={6}
        chromeRows={12}
        maxVisible={5}
        placeholder={<Text>No rows</Text>}
        renderItem={(item) => <Text>{item}</Text>}
      />,
    );
    await tick(20);

    expect(ui.lastFrame() ?? '').not.toContain('No rows');

    ui.unmount();
  });

  it('uses the terminal floor when chrome exceeds rows', async () => {
    const ui = renderFeature(
      <ListViewport
        items={['alpha', 'bravo']}
        selectedIndex={0}
        width={40}
        getKey={(item) => item}
        rows={4}
        chromeRows={12}
        listFloor={2}
        renderItem={(item) => <Text>{item}</Text>}
      />,
    );
    await tick(20);

    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain('alpha');
    expect(frame).toContain('bravo');

    ui.unmount();
  });

  it('counts remaining sectioned items from the last visible global index', async () => {
    const items = [
      { id: 'p1', scope: 'project' },
      { id: 'p2', scope: 'project' },
      { id: 'g1', scope: 'global' },
      { id: 'g2', scope: 'global' },
      { id: 'g3', scope: 'global' },
    ];
    const ui = renderFeature(
      <ListViewport
        items={items}
        selectedIndex={2}
        width={40}
        getKey={(item) => item.id}
        rowBudget={4}
        showRemainingCount
        section={{
          by: (item) => item.scope,
          gapBetweenSections: true,
        }}
        renderItem={(item, { globalIndex }) => <Text>{`${item.id}:${globalIndex}`}</Text>}
      />,
    );
    await tick(20);

    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain('g1:2');
    expect(frame).toContain('↓ 2 more');

    ui.unmount();
  });

  it('draws each section label as one header line, cut at the width and stripped of terminal controls', async () => {
    const items = [
      { id: 'p1', scope: 'pro\x1b[31mject' },
      { id: 'g1', scope: 'a global section label far wider than the list' },
    ];

    const ui = renderFeature(
      <ListViewport
        items={items}
        selectedIndex={0}
        width={20}
        getKey={(item) => item.id}
        rowBudget={4}
        section={{ by: (item) => item.scope }}
        renderItem={(item) => <Text>{item.id}</Text>}
      />,
    );
    await tick(20);

    const frame = ui.lastFrame() ?? '';
    const lines = nonEmptyLines(frame).map((line) => line.trimEnd());
    expect(frame).not.toContain('\x1b[31m');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe('project');
    expect(lines[1]).toBe('p1');
    expect(lines[2]).toMatch(/^a global section.*…$/);
    expect(lines[2]?.length).toBeLessThanOrEqual(20);
    expect(lines[3]).toBe('g1');

    ui.unmount();
  });
});

describe('ListViewport scrollbar', () => {
  beforeEach(() => {
    resetAllStores();
  });

  afterEach(() => {
    resetAllStores();
  });

  it('uses the more indicator alone when only one item fits', () => {
    const ui = renderFeature(
      <ListViewport
        items={['Stop now', 'End run', 'Back']}
        selectedIndex={0}
        width={40}
        rowBudget={2}
        getKey={(item) => item}
        renderItem={(item) => <Text>{item}</Text>}
      />,
    );
    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain('Stop now');
    expect(frame).toContain('↓');
    expect(barLines(frame)).toEqual([]);
    ui.unmount();
  });

  it('draws a right-edge bar and narrows contentWidth when the window overflows', async () => {
    const items = Array.from({ length: 20 }, (_, i) => `item-${i}`);
    let lastContentWidth: number | undefined;

    const ui = renderFeature(
      <ListViewport
        items={items}
        selectedIndex={0}
        width={40}
        getKey={(item) => item}
        rowBudget={5}
        renderItem={(item, { contentWidth }) => {
          lastContentWidth = contentWidth;
          return <Text>{item}</Text>;
        }}
      />,
    );
    await tick(20);

    const frame = ui.lastFrame() ?? '';
    expect(countGlyph(frame, SCROLL_THUMB) + countGlyph(frame, SCROLL_TRACK)).toEqual(
      barLines(frame).length,
    );
    expect(barLines(frame).length).toBeGreaterThan(0);
    expect(lastContentWidth).toEqual(38);

    ui.unmount();
  });

  it('draws no bar and reports the full width when the window fits', async () => {
    const items = ['a', 'b', 'c'];
    let lastContentWidth: number | undefined;

    const ui = renderFeature(
      <ListViewport
        items={items}
        selectedIndex={0}
        width={40}
        getKey={(item) => item}
        rowBudget={10}
        renderItem={(item, { contentWidth }) => {
          lastContentWidth = contentWidth;
          return <Text>{item}</Text>;
        }}
      />,
    );
    await tick(20);

    const frame = ui.lastFrame() ?? '';
    expect(frame).not.toContain(SCROLL_THUMB);
    expect(frame).not.toContain(SCROLL_TRACK);
    expect(lastContentWidth).toEqual(40);

    ui.unmount();
  });

  it('puts the thumb at the top of the bar when the cursor is at the start', async () => {
    const items = Array.from({ length: 20 }, (_, i) => `item-${i}`);
    const ui = renderFeature(
      <ListViewport
        items={items}
        selectedIndex={0}
        width={40}
        getKey={(item) => item}
        rowBudget={5}
        renderItem={(item) => <Text>{item}</Text>}
      />,
    );
    await tick(20);

    const frame = ui.lastFrame() ?? '';
    const bar = barLines(frame);
    expect(bar[0]?.trimEnd().at(-1)).toEqual(SCROLL_THUMB);

    ui.unmount();
  });

  it('puts the thumb at the bottom of the bar when the cursor is at the end', async () => {
    const items = Array.from({ length: 20 }, (_, i) => `item-${i}`);
    const ui = renderFeature(
      <ListViewport
        items={items}
        selectedIndex={19}
        width={40}
        getKey={(item) => item}
        rowBudget={5}
        renderItem={(item) => <Text>{item}</Text>}
      />,
    );
    await tick(20);

    const frame = ui.lastFrame() ?? '';
    const bar = barLines(frame);
    expect(bar.at(-1)?.trimEnd().at(-1)).toEqual(SCROLL_THUMB);

    ui.unmount();
  });

  it('sizes the bar to slot-space, not item-space, for a sectioned overflowing list', async () => {
    const items = [
      { id: 'a1', scope: 'a' },
      { id: 'a2', scope: 'a' },
      { id: 'a3', scope: 'a' },
      { id: 'b1', scope: 'b' },
      { id: 'b2', scope: 'b' },
      { id: 'b3', scope: 'b' },
      { id: 'c1', scope: 'c' },
      { id: 'c2', scope: 'c' },
      { id: 'c3', scope: 'c' },
    ];

    const ui = renderFeature(
      <ListViewport
        items={items}
        selectedIndex={0}
        width={40}
        getKey={(item) => item.id}
        rowBudget={5}
        section={{
          by: (item) => item.scope,
        }}
        renderItem={(item) => <Text>{item.id}</Text>}
      />,
    );
    await tick(20);

    const frame = ui.lastFrame() ?? '';
    const bar = barLines(frame);
    expect(bar.length).toBeGreaterThan(0);
    expect(countGlyph(frame, SCROLL_THUMB) + countGlyph(frame, SCROLL_TRACK)).toEqual(bar.length);

    ui.unmount();
  });

  it('draws no bar for an empty list even when width is supplied', async () => {
    const ui = renderFeature(
      <ListViewport
        items={[]}
        selectedIndex={0}
        width={40}
        getKey={(item: string) => item}
        rowBudget={5}
        placeholder={<Text>No rows</Text>}
        renderItem={(item) => <Text>{item}</Text>}
      />,
    );
    await tick(20);

    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain('No rows');
    expect(frame).not.toContain(SCROLL_THUMB);
    expect(frame).not.toContain(SCROLL_TRACK);

    ui.unmount();
  });

  it('renders nothing when rowBudget is 0 even with width supplied', async () => {
    const ui = renderFeature(
      <ListViewport
        items={['a', 'b']}
        selectedIndex={0}
        width={40}
        getKey={(item) => item}
        rowBudget={0}
        renderItem={(item) => <Text>{item}</Text>}
      />,
    );
    await tick(20);

    expect(ui.lastFrame() ?? '').toEqual('');

    ui.unmount();
  });

  it('does not crash and clamps contentWidth to 1 at a very narrow width', async () => {
    const items = Array.from({ length: 20 }, (_, i) => `item-${i}`);
    let lastContentWidth: number | undefined;

    const ui = renderFeature(
      <ListViewport
        items={items}
        selectedIndex={0}
        width={2}
        getKey={(item) => item}
        rowBudget={5}
        renderItem={(item, { contentWidth }) => {
          lastContentWidth = contentWidth;
          return <Text>{item}</Text>;
        }}
      />,
    );
    await tick(20);

    expect(lastContentWidth).toEqual(1);

    ui.unmount();
  });
});

const TRACK_WIDTH = 30;

// One cell per row: `m` a mark row, `t` a list row on the track, `T` a list row on the thumb, `.` a
// list row with no bar, `M` a mark row with a bar, `_` a spare row a sectioned list leaves blank.
function barPicture(frame: string): string {
  return frame
    .split('\n')
    .map((line) => {
      const cells = Array.from(line);
      const bar = cells[TRACK_WIDTH - 1];
      const onBar = bar === SCROLL_THUMB || bar === SCROLL_TRACK;
      const text = cells
        .slice(0, TRACK_WIDTH - 2)
        .join('')
        .trim();
      if (/^[↑↓]/u.test(text)) return onBar ? 'M' : 'm';
      if (text === '' && !onBar) return '_';
      return bar === SCROLL_THUMB ? 'T' : onBar ? 't' : '.';
    })
    .join('');
}

const flatItems = Array.from({ length: 20 }, (_, i) => `item-${String(i).padStart(2, '0')}`);
const tallItems = ['tall-0', 'tall-1', 'tall-2', 'tall-3', 'tall-4'];
const sectionItems = (sections: number, per: number) =>
  Array.from({ length: sections * per }, (_, i) => ({
    id: `s${Math.floor(i / per)}-${i % per}`,
    section: `s${Math.floor(i / per)}`,
  }));

function flatList(selectedIndex: number) {
  return (
    <ListViewport
      items={flatItems}
      selectedIndex={selectedIndex}
      width={TRACK_WIDTH}
      rowBudget={6}
      getKey={(item) => item}
      renderItem={(item) => <Text>{item}</Text>}
    />
  );
}

function offsetList(scrollOffset: number) {
  return (
    <ListViewport
      items={flatItems}
      selectedIndex={-1}
      window={computeListDisplayWindow({
        items: flatItems,
        selectedIndex: -1,
        scrollOffset,
        rowBudget: 6,
      })}
      width={TRACK_WIDTH}
      rowBudget={6}
      getKey={(item) => item}
      renderItem={(item) => <Text>{item}</Text>}
    />
  );
}

function sectionedList(options: {
  sections: number;
  per: number;
  rowBudget: number;
  at: 'first' | 'last';
  gaps: boolean;
  afterRows: boolean;
}) {
  const items = sectionItems(options.sections, options.per);
  return (
    <ListViewport
      items={items}
      selectedIndex={options.at === 'first' ? 0 : items.length - 1}
      width={TRACK_WIDTH}
      rowBudget={options.rowBudget}
      getKey={(item) => item.id}
      section={{ by: (item) => item.section, gapBetweenSections: options.gaps }}
      decorations={
        options.afterRows
          ? {
              hasAfter: (_item, index) => index % 2 === 0,
              renderAfter: (item) => <Text>{`${item.id} note`}</Text>,
            }
          : undefined
      }
      renderItem={(item) => <Text>{item.id}</Text>}
    />
  );
}

const FIRST = /^T[tT]*_*m$/u;
const MIDDLE = /^mt+T+t+m$/u;
const LAST = /^m[tT]*T_*$/u;

describe('ListViewport scrollbar track', () => {
  beforeEach(() => {
    resetAllStores();
  });

  afterEach(() => {
    resetAllStores();
  });

  it.each<{ name: string; list: ReactElement; picture: RegExp }>([
    { name: 'bottom mark, first offset (selection)', list: flatList(0), picture: FIRST },
    { name: 'top and bottom mark, middle offset (selection)', list: flatList(10), picture: MIDDLE },
    { name: 'top mark, last offset (selection)', list: flatList(19), picture: LAST },
    { name: 'bottom mark, first offset (scroll offset)', list: offsetList(0), picture: FIRST },
    {
      name: 'top and bottom mark, middle offset (scroll offset)',
      list: offsetList(8),
      picture: MIDDLE,
    },
    { name: 'top mark, last offset (scroll offset)', list: offsetList(99), picture: LAST },
    {
      name: 'both marks on one row, middle offset',
      list: (
        <ListViewport
          items={tallItems}
          selectedIndex={2}
          width={TRACK_WIDTH}
          rowBudget={4}
          itemHeight={() => 3}
          getKey={(item) => item}
          renderItem={(item) => (
            <Box flexDirection="column">
              <Text>{`${item} a`}</Text>
              <Text>{`${item} b`}</Text>
              <Text>{`${item} c`}</Text>
            </Box>
          )}
        />
      ),
      picture: /^mt+T+t+$/u,
    },
    {
      name: 'no mark: the list fits, so no track',
      list: (
        <ListViewport
          items={flatItems.slice(0, 4)}
          selectedIndex={3}
          width={TRACK_WIDTH}
          rowBudget={6}
          getKey={(item) => item}
          renderItem={(item) => <Text>{item}</Text>}
        />
      ),
      picture: /^\.{4}$/u,
    },
    {
      name: 'sections with gaps, first offset',
      list: sectionedList({
        sections: 3,
        per: 2,
        rowBudget: 9,
        at: 'first',
        gaps: true,
        afterRows: false,
      }),
      picture: FIRST,
    },
    {
      name: 'sections with gaps, last offset',
      list: sectionedList({
        sections: 3,
        per: 2,
        rowBudget: 9,
        at: 'last',
        gaps: true,
        afterRows: false,
      }),
      picture: LAST,
    },
    {
      name: 'sections with after rows, last offset',
      list: sectionedList({
        sections: 2,
        per: 2,
        rowBudget: 7,
        at: 'last',
        gaps: false,
        afterRows: true,
      }),
      picture: LAST,
    },
    {
      name: 'sections with gaps and after rows, last offset',
      list: sectionedList({
        sections: 4,
        per: 1,
        rowBudget: 12,
        at: 'last',
        gaps: true,
        afterRows: true,
      }),
      picture: LAST,
    },
  ])('$name: the track spans exactly the list rows', ({ list, picture }) => {
    const ui = renderFeature(list);
    try {
      expect(barPicture(ui.lastFrame() ?? '')).toMatch(picture);
    } finally {
      ui.unmount();
    }
  });
});
