import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useLayoutEffect, useState } from 'react';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import {
  renderThroughFilteredStdin,
  type FilteredStdinHarness,
} from '#testing/helpers/filtered-stdin-harness.js';
import { forceUnicodeGlyphs } from '#testing/helpers/glyphs.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { deliverSteps, type InputStep } from '#testing/helpers/input-steps.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { wireAppMouse } from '../../../app/mouse.js';
import { _resetMouseZones } from '../../../lib/terminal/mouse-zones.js';
import { TwoColumnPicker } from './picker.js';

interface Tool {
  id: string;
  displayName: string;
  disabled?: boolean;
  pane?: boolean;
}
interface Model {
  id: string;
}

const TOOLS: Tool[] = [
  { id: 'alpha', displayName: 'Alpha' },
  { id: 'beta', displayName: 'Beta', disabled: true },
  { id: 'gamma', displayName: 'Gamma' },
  { id: 'delta', displayName: 'Delta', pane: true },
];

const VIEWPORT = { cols: 100, rows: 24 };
const ESC = '\u001B';
const ARROW_DOWN = `${ESC}[B`;
const ARROW_LEFT = `${ESC}[D`;
const ENTER = '\r';
const CLICK_BETA: InputStep = { click: 'runner-left:beta' };

interface PickerOptions {
  onConfirm?: ((left: Tool, right: Model | null) => void) | undefined;
  onLeftChange?: ((item: Tool) => void) | undefined;
  onCancel?: (() => void) | undefined;
  initialColumn?: 'left' | 'right' | undefined;
  initialIndex?: number | undefined;
  isDisabled?: ((tool: Tool) => boolean) | undefined;
}

function picker(options: PickerOptions) {
  return (
    <TwoColumnPicker<Tool, Model>
      title="Picker"
      initialColumn={options.initialColumn}
      leftProps={{
        minRowWidth: 28,
        items: TOOLS,
        getKey: (t) => t.id,
        isDisabled: options.isDisabled ?? ((t) => !!t.disabled),
        terminalPane: (t) => (t.pane ? { label: 'Ready', verb: 'use', lines: [] } : undefined),
        initialIndex: options.initialIndex,
        rowModel: (t, { isCursor, isSelected, isContext }) => ({
          name: `${isCursor ? '>' : isContext ? '*' : ' '}${isSelected ? '+' : ' '}${t.displayName}`,
        }),
      }}
      rightProps={{
        items: [{ id: 'model-1' }],
        getKey: (m) => m.id,
        rowModel: (m) => ({ name: m.id }),
        ...(options.onLeftChange ? { onLeftChange: options.onLeftChange } : {}),
      }}
      onConfirm={options.onConfirm ?? (() => {})}
      onCancel={options.onCancel ?? (() => {})}
    />
  );
}

/** The picker under the input bridge, with the clicks routed as the app routes them. */
function mountPicker(options: PickerOptions) {
  const ui = renderThroughFilteredStdin(picker(options), VIEWPORT);
  const disposeMouse = wireAppMouse(ui.filtered);
  return {
    ...ui,
    unmount: () => {
      disposeMouse();
      ui.unmount();
    },
  };
}

/** Each step waits for its turn: the bridge gives the next one after the app has rendered it. */
function press(ui: FilteredStdinHarness, steps: InputStep[]) {
  return deliverSteps(ui, VIEWPORT, steps, 'steady');
}

describe('TwoColumnPicker Enter on a disabled left row', () => {
  beforeEach(() => {
    forceUnicodeGlyphs();
    resetAllStores();
    _resetMouseZones();
  });

  it('neither confirms nor advances to the model column', async () => {
    const confirms: string[] = [];
    const leftChanges: string[] = [];
    const ui = mountPicker({
      onConfirm: (left) => {
        confirms.push(left.id);
      },
      onLeftChange: (item) => {
        leftChanges.push(item.id);
      },
    });
    await vi.waitFor(() => {
      expect(leftChanges.at(-1)).toBe('alpha');
    });
    await ui.settled();

    await press(ui, [ARROW_DOWN]); // -> beta (disabled)
    expect(leftChanges.at(-1)).toBe('beta');
    await press(ui, [ENTER]);

    expect(confirms).toEqual([]);
    // The cursor stayed in the tool column: another Enter still confirms nothing.
    await press(ui, [ENTER]);
    expect(confirms).toEqual([]);
    ui.unmount();
  });

  it('offers only the keys that act on a disabled row', async () => {
    const leftChanges: string[] = [];
    const ui = mountPicker({
      onLeftChange: (item) => {
        leftChanges.push(item.id);
      },
    });
    await vi.waitFor(() => {
      expect(leftChanges.at(-1)).toBe('alpha');
    });
    await ui.settled();
    expect(ui.lastFrame()).toContain('→ models · ↑↓ select · ⏎ models · esc cancel');

    await press(ui, [ARROW_DOWN]); // -> beta (disabled)
    expect(leftChanges.at(-1)).toBe('beta');
    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain('↑↓ select · esc cancel');
    expect(frame).not.toContain('→ models');
    expect(frame).not.toContain('⏎');
    ui.unmount();
  });
});

describe('TwoColumnPicker model column on a tool with no model list', () => {
  beforeEach(() => {
    forceUnicodeGlyphs();
    resetAllStores();
    _resetMouseZones();
  });

  const frameOf = (ui: FilteredStdinHarness) => stripAnsiStyles(ui.lastFrame() ?? '');

  function record() {
    const log = { confirms: [] as string[], cancels: 0, leftChanges: [] as string[] };
    const handlers: PickerOptions = {
      onConfirm: (left, right) => log.confirms.push(`${left.id}:${right?.id ?? 'none'}`),
      onCancel: () => {
        log.cancels += 1;
      },
      onLeftChange: (item) => log.leftChanges.push(item.id),
    };
    return { log, handlers };
  }

  async function open(options: PickerOptions, landsOn: string) {
    const { log, handlers } = record();
    const ui = mountPicker({ ...handlers, ...options });
    await vi.waitFor(() => expect(log.leftChanges.at(-1)).toBe(landsOn));
    await ui.settled();
    return { ui, log, handlers };
  }

  /** The frames that ← and ↓ onto Beta give from the model column, then one frame per key after. */
  async function keyboardFrames(after: string[]) {
    const { ui } = await open({ initialColumn: 'right' }, 'alpha');
    await press(ui, [ARROW_LEFT, ARROW_DOWN]);
    const frames = [frameOf(ui)];
    for (const key of after) {
      await press(ui, [key]);
      frames.push(frameOf(ui));
    }
    ui.unmount();
    _resetMouseZones();
    return frames;
  }

  it('a click on the disabled tool, then ⏎, confirms nothing and draws what ← ↓ draw', async () => {
    const [onBeta] = await keyboardFrames([]);
    const { ui, log } = await open({ initialColumn: 'right' }, 'alpha');

    await press(ui, [CLICK_BETA, ENTER]);

    expect(onBeta).toContain('> Beta');
    expect(log.confirms).toEqual([]);
    expect(frameOf(ui)).toBe(onBeta);
    ui.unmount();
  });

  it('a click on the disabled tool, then ↓, moves the tool cursor to the next tool', async () => {
    const [, onGamma] = await keyboardFrames([ARROW_DOWN]);
    const { ui, log } = await open({ initialColumn: 'right' }, 'alpha');

    await press(ui, [CLICK_BETA, ARROW_DOWN]);

    expect(onGamma).toContain('> Gamma');
    expect(log.leftChanges.at(-1)).toBe('gamma');
    expect(frameOf(ui)).toBe(onGamma);
    ui.unmount();
  });

  it('a click on the disabled tool, then a letter and Esc, act on the tool query on the screen', async () => {
    const [, typed, cleared] = await keyboardFrames(['b', ESC]);
    const { ui, log } = await open({ initialColumn: 'right' }, 'alpha');

    await press(ui, [CLICK_BETA, 'b']);
    expect(frameOf(ui)).toBe(typed);
    // The first Esc clears the query the letter put in the tool column; the second cancels.
    await press(ui, [ESC]);
    expect(frameOf(ui)).toBe(cleared);
    expect(log.cancels).toBe(0);
    await press(ui, [ESC]);

    expect(log.cancels).toBe(1);
    ui.unmount();
  });

  it('confirms nothing on ⏎ after the parent disables the tool under the model column', async () => {
    const { log, handlers } = record();
    const ui = renderFeature(picker({ ...handlers, initialColumn: 'right' }), VIEWPORT);
    await vi.waitFor(() => expect(log.leftChanges.at(-1)).toBe('alpha'));
    await flushEffects();

    ui.rerender(
      picker({
        ...handlers,
        initialColumn: 'right',
        isDisabled: (t) => t.id === 'alpha' || !!t.disabled,
      }),
    );
    await flushEffects();
    ui.stdin.write(ENTER);
    await flushEffects();

    expect(log.confirms).toEqual([]);
    ui.unmount();
  });

  it('opens on a disabled tool with the keys in the tool list', async () => {
    const [onBeta] = await keyboardFrames([]);
    const { ui, log } = await open({ initialColumn: 'right', initialIndex: 1 }, 'beta');

    await press(ui, [ENTER]);

    expect(log.confirms).toEqual([]);
    expect(frameOf(ui)).toBe(onBeta);
    ui.unmount();
  });

  it('opens on a tool with a pane with the keys in the tool list, so ⏎ confirms the tool alone', async () => {
    const { ui, log } = await open({ initialColumn: 'right', initialIndex: 3 }, 'delta');

    await press(ui, [ENTER]);

    expect(log.confirms).toEqual(['delta:none']);
    ui.unmount();
  });
});

describe('TwoColumnPicker model column when the parent reorders the tools', () => {
  beforeEach(() => {
    forceUnicodeGlyphs();
    resetAllStores();
    _resetMouseZones();
  });

  const BETA: Tool = { id: 'beta', displayName: 'Beta', disabled: true };
  const ALPHA: Tool = { id: 'alpha', displayName: 'Alpha' };
  const GAMMA: Tool = { id: 'gamma', displayName: 'Gamma' };
  const BEFORE = [BETA, ALPHA, GAMMA];
  const AFTER = [ALPHA, BETA, GAMMA];

  function reorderPicker(tools: Tool[], log: string[]) {
    return (
      <TwoColumnPicker<Tool, Model>
        title="Picker"
        initialColumn="right"
        leftProps={{
          minRowWidth: 28,
          items: tools,
          getKey: (t) => t.id,
          isDisabled: (t) => !!t.disabled,
          initialIndex: 1,
          rowModel: (t, { isCursor, isContext }) => ({
            name: `${isCursor ? '>' : isContext ? '*' : ' '}${t.displayName}`,
          }),
        }}
        rightProps={{
          items: [{ id: 'm-1' }, { id: 'm-2' }],
          getKey: (m) => m.id,
          rowModel: (m, { isCursor }) => ({ name: `${isCursor ? '>' : ' '}${m.id}` }),
          onLeftChange: (t) => log.push(`left ${t.id}`),
        }}
        onConfirm={(left, right) => log.push(`confirm ${left.id}:${right?.id ?? 'none'}`)}
        onCancel={() => log.push('cancel')}
      />
    );
  }

  it('keeps Alpha highlighted and the model cursor on m-1 in every frame of the reorder', async () => {
    const log: string[] = [];
    const ui = renderFeature(reorderPicker(BEFORE, log), VIEWPORT);
    await vi.waitFor(() => expect(log).toEqual(['left alpha']));
    await flushEffects();
    const start = ui.frames.length;

    ui.rerender(reorderPicker(AFTER, log));
    await flushEffects();

    const reordered = ui.frames.slice(start).map(stripAnsiStyles);
    expect(reordered.length).toBeGreaterThan(0);
    expect(
      reordered.filter((frame) => !frame.includes('*Alpha') || !frame.includes('>m-1')),
    ).toEqual([]);
    ui.unmount();
  });

  /** The parent holds the tools in state, so a reorder and a key can land in one render. */
  function reorderParent(log: string[]) {
    let reorder: ((tools: Tool[]) => void) | undefined;
    const commits: { order: string; logAtRender: string[]; log: string[] }[] = [];
    function Parent() {
      const [tools, setTools] = useState(BEFORE);
      reorder = setTools;
      const logAtRender = [...log];
      useLayoutEffect(() => {
        commits.push({ order: tools.map((t) => t.id).join(','), logAtRender, log: [...log] });
      });
      return reorderPicker(tools, log);
    }
    return {
      parent: <Parent />,
      commits,
      reorder: (tools: Tool[]) => {
        if (reorder === undefined) throw new Error('the parent has not rendered');
        reorder(tools);
      },
    };
  }

  it('keeps the keys on the model column of the highlighted tool, so ↓ and ⏎ act on it', async () => {
    const log: string[] = [];
    const { parent, reorder } = reorderParent(log);
    const ui = renderThroughFilteredStdin(parent, VIEWPORT);
    await vi.waitFor(() => expect(log).toEqual(['left alpha']));
    await ui.settled();

    reorder(AFTER);
    await ui.settled();
    await press(ui, [ARROW_DOWN]);
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('>m-2');
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('*Alpha');
    await press(ui, [ENTER]);

    expect(log).toEqual(['left alpha', 'confirm alpha:m-2']);
    ui.unmount();
  });

  for (const order of ['reorder first', '⏎ first'] as const) {
    it(`confirms the highlighted tool on ⏎ that lands in the render of the reorder (${order})`, async () => {
      const log: string[] = [];
      const { parent, commits, reorder } = reorderParent(log);
      const ui = renderFeature(parent, VIEWPORT);
      await vi.waitFor(() => expect(log).toEqual(['left alpha']));
      await flushEffects();
      const framesBefore = ui.frames.length;

      if (order === 'reorder first') {
        reorder(AFTER);
        ui.stdin.write(ENTER);
      } else {
        ui.stdin.write(ENTER);
        reorder(AFTER);
      }
      expect(ui.frames.length).toBe(framesBefore);
      await vi.waitFor(() =>
        expect(commits.some((c) => c.order === 'alpha,beta,gamma')).toBe(true),
      );
      await flushEffects();

      // ⏎ acts on the frame on screen, where Alpha is the highlighted tool, before the reorder renders.
      expect(commits.find((c) => c.order === 'alpha,beta,gamma')).toEqual({
        order: 'alpha,beta,gamma',
        logAtRender: ['left alpha', 'confirm alpha:m-1'],
        log: ['left alpha', 'confirm alpha:m-1'],
      });
      expect(log).toEqual(['left alpha', 'confirm alpha:m-1']);
      ui.unmount();
    });
  }
});
