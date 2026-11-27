import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { collectClickableZones } from '#testing/helpers/mouse-zones.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { _resetMouseZones } from '../../lib/terminal/mouse-zones.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { FilterableList } from './filterable-list.js';
import { listRowLead } from '../list-row/lead.js';

const ENTER = '\r';
const PAGE_DOWN = '\u001b[6~';
const VIEWPORT = { cols: 80, rows: 24 };

async function clickListRow(rowKey: string): Promise<void> {
  await flushEffects();
  await vi.waitFor(() => {
    expect(collectClickableZones(VIEWPORT).has(`list-row:${rowKey}`)).toBe(true);
  });
  collectClickableZones(VIEWPORT).get(`list-row:${rowKey}`)?.();
  await flushEffects();
}

beforeEach(() => {
  resetAllStores();
  _resetMouseZones();
  terminalSizeStore.__testReset({ cols: 80, rows: 24 });
});

describe('FilterableList row activation', () => {
  it('routes a row click to onActivate while Enter still confirms', async () => {
    const activated: string[] = [];
    const confirmed: string[] = [];
    const ui = renderFeature(
      <FilterableList
        items={['alpha', 'bravo', 'charlie']}
        filterFn={(item, query) => item.includes(query)}
        getKey={(item) => item}
        onConfirm={(item) => confirmed.push(item)}
        onActivate={(item) => activated.push(item)}
        title="Options"
        hint={() => 'esc close'}
        density="wide"
        rowModel={(item) => ({ name: item })}
      />,
    );

    await clickListRow('bravo');

    await vi.waitFor(() => {
      expect(activated).toEqual(['bravo']);
    });
    expect(confirmed).toEqual([]);

    await flushEffects();
    ui.stdin.write(ENTER);
    await flushEffects();

    await vi.waitFor(() => {
      expect(confirmed).toEqual(['bravo']);
    });
    expect(activated).toEqual(['bravo']);

    ui.unmount();
  });

  it('falls back to onConfirm for row clicks when onActivate is absent', async () => {
    const confirmed: string[] = [];
    const ui = renderFeature(
      <FilterableList
        items={['alpha', 'bravo']}
        filterFn={(item, query) => item.includes(query)}
        getKey={(item) => item}
        onConfirm={(item) => confirmed.push(item)}
        title="Options"
        hint={() => 'esc close'}
        density="wide"
        rowModel={(item) => ({ name: item })}
      />,
    );

    await clickListRow('bravo');

    await vi.waitFor(() => {
      expect(confirmed).toEqual(['bravo']);
    });

    ui.unmount();
  });

  it('uses the rendered row budget for page navigation and confirmation', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 11 });
    const confirmed: string[] = [];
    const ui = renderFeature(
      <FilterableList
        items={['alpha', 'bravo', 'charlie', 'delta']}
        filterFn={(item, query) => item.includes(query)}
        getKey={(item) => item}
        onConfirm={(item) => confirmed.push(item)}
        title="Options"
        hint={() => 'esc close'}
        density="wide"
        rowModel={(item) => ({ name: item })}
      />,
    );

    await flushEffects();
    ui.stdin.write(PAGE_DOWN);
    await flushEffects();
    expect(ui.lastFrame() ?? '').toContain('charlie');

    await flushEffects();
    ui.stdin.write(ENTER);
    await flushEffects();
    await vi.waitFor(() => {
      expect(confirmed).toEqual(['charlie']);
    });

    ui.unmount();
  });
});

it.each([
  { rows: 13, clipped: false },
  { rows: 12, clipped: true },
])('fits a wrapped filterable entry and its mark at 40x$rows', async ({ rows, clipped }) => {
  const size = { cols: 40, rows };
  terminalSizeStore.__testReset(size);
  const ui = renderFeature(
    <FilterableList
      items={['alpha', 'bravo']}
      filterFn={(item, query) => item.includes(query)}
      getKey={(item) => item}
      title="Options"
      hint={() => 'esc close'}
      density="wide"
      rowModel={(item) => ({
        name: item,
        description: 'Read the skill and keep its notes for this session.',
        descriptionBelow: true,
      })}
    />,
    size,
  );
  try {
    await flushEffects();
    const frame = ui.lastFrame();
    const first = frame.indexOf(`${listRowLead('active')}alpha`);
    const mark = frame.indexOf('↓ more');
    expect(first).toBeGreaterThanOrEqual(0);
    expect(mark, frame).toBeGreaterThan(first);
    expect(frame).toContain('esc close');
    const action = frame.slice(first, mark);
    expect(action.includes('…')).toBe(clipped);
    expect(action.includes('this session.')).toBe(!clipped);
  } finally {
    ui.unmount();
  }
});
