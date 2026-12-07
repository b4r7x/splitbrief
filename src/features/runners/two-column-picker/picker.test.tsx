import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { useInput } from 'ink';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { forceUnicodeGlyphs } from '#testing/helpers/glyphs.js';
import {
  flushEffects,
  renderFeature,
  type RenderFeatureResult,
  tick,
} from '#testing/helpers/ink.js';
import { deliverSteps, type InputStep } from '#testing/helpers/input-steps.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { collectClickableZones } from '#testing/helpers/mouse-zones.js';
import { wireAppMouse } from '../../../app/mouse.js';
import { _resetMouseZones, hitTopmostZone } from '../../../lib/terminal/mouse-zones.js';
import { continueRunCommand } from '../../../core/recovery/resume-command.js';
import { publicationRecord, publication } from '../../../utils/display-text/publication.js';
import { DEFAULT_REDACTION_MARKER } from '../../../utils/redact/secrets.js';
import { overlayStore } from '../../../stores/ui/overlay.js';
import { glyph } from '../../../lib/glyphs.js';
import { overlayWidth } from '../../../core/navigation/overlay-rect.js';
import { getTerminalCellWidth } from '../../../utils/display-text/width.js';
import { terminalSizeStore } from '../../../stores/ui/terminal-size.js';
import { bylineDiagnostic } from '../picker/byline.js';
import { TwoColumnPicker } from './picker.js';
import { buildRightDisplay } from './right-display.js';

interface Tool {
  id: string;
  displayName: string;
  disabled?: boolean;
}
interface Model {
  id: string;
  displayName: string;
}

const TOOLS: Tool[] = [
  { id: 'alpha', displayName: 'Alpha' },
  { id: 'beta', displayName: 'Beta', disabled: true },
  { id: 'gamma', displayName: 'Gamma' },
];

const BACKSPACE = '\u007f';

const MODELS_BY_TOOL: Record<string, Model[]> = {
  alpha: [
    { id: 'a-1', displayName: 'alpha-1' },
    { id: 'a-2', displayName: 'alpha-2' },
  ],
  gamma: [{ id: 'g-1', displayName: 'gamma-1' }],
};

const VIEWPORT = { cols: 100, rows: 24 };

/** Each step waits for its turn: the bridge gives the next one after the app has rendered it. */
function press(ui: RenderFeatureResult, steps: InputStep[]) {
  return deliverSteps(ui, VIEWPORT, steps, 'steady');
}

type PickerProps = Parameters<typeof TwoColumnPicker<Tool, Model>>[0];

const picker = (preview: PickerProps['preview'], notice?: PickerProps['notice']) => (
  <TwoColumnPicker<Tool, Model>
    title="Picker"
    leftProps={{
      minRowWidth: 28,
      items: TOOLS,
      getKey: (tool) => tool.id,
      rowModel: (tool) => ({ name: tool.displayName }),
    }}
    rightProps={{
      items: MODELS_BY_TOOL.alpha ?? [],
      getKey: (model) => model.id,
      rowModel: (model) => ({ name: model.displayName }),
    }}
    preview={preview}
    notice={notice}
    onConfirm={() => {}}
    onCancel={() => {}}
    onRefresh={() => {}}
  />
);

describe('TwoColumnPicker', () => {
  beforeEach(() => {
    forceUnicodeGlyphs();
    resetAllStores();
    _resetMouseZones();
  });

  it.each([
    { cols: 80, rows: 24, label: 'short', labelRows: 0 },
    {
      cols: 80,
      rows: 24,
      label: 'REVIEW = PLAN · saving here gives REVIEW its own seat',
      labelRows: 1,
    },
    {
      cols: 60,
      rows: 18,
      label: 'REVIEW = PLAN · saving here gives REVIEW its own seat · ⠋ refreshing…',
      labelRows: 2,
    },
    {
      cols: 80,
      rows: 24,
      label: 'REVIEW = PLAN · saving here gives REVIEW its own seat · ⠋ refreshing…',
      labelRows: 1,
    },
    {
      cols: 120,
      rows: 40,
      label: 'REVIEW = PLAN · saving here gives REVIEW its own seat',
      labelRows: 0,
    },
    {
      cols: 120,
      rows: 40,
      label: 'REVIEW = PLAN · saving here gives REVIEW its own seat · ⠋ refreshing…',
      labelRows: 0,
    },
  ])(
    'keeps the title, complete step label and footer visible at $cols × $rows ($label)',
    async ({ cols, rows, label, labelRows }) => {
      terminalSizeStore.__testReset({ cols, rows, isSmall: cols < 120 });
      const title = 'REVIEW fallback · tool, model, effort';
      const ui = renderFeature(
        <TwoColumnPicker<Tool, Model>
          title={title}
          stepLabel={label}
          leftProps={{
            minRowWidth: 28,
            items: TOOLS,
            getKey: (tool) => tool.id,
            rowModel: (tool) => ({ name: tool.displayName }),
          }}
          rightProps={{
            items: MODELS_BY_TOOL.alpha ?? [],
            getKey: (model) => model.id,
            rowModel: (model) => ({ name: model.displayName }),
          }}
          onConfirm={() => {}}
          onCancel={() => {}}
          onRefresh={() => {}}
        />,
        { cols, rows },
      );
      try {
        await flushEffects();
        for (const frame of ui.frames) {
          const lines = frame.split('\n');
          const titleLine = lines.findIndex((line) => line.includes(title));

          expect(titleLine).toBeGreaterThan(-1);
          expect(lines[titleLine]?.includes(label)).toBe(labelRows === 0);
          if (labelRows > 0) {
            expect(
              lines
                .slice(titleLine + 1, titleLine + 1 + labelRows)
                .map((line) => line.trim())
                .join(' '),
            ).toBe(label);
          }
          const hint = lines.find((line) => line.includes('⏎ models'));
          if (cols >= 80) expect(hint).toContain('→ models');
          expect(hint).toContain('↑↓ select');
          expect(hint).toContain('esc cancel');
          expect(lines.length).toBeLessThanOrEqual(rows);
        }
      } finally {
        ui.unmount();
      }
    },
  );

  it.each([
    { cols: 60, rows: 18 },
    { cols: 80, rows: 24 },
  ])(
    'keeps cycle, confirm, escape and the complete recovery at $cols columns',
    async ({ cols, rows }) => {
      terminalSizeStore.__testReset({ cols, rows, isSmall: true });
      const ui = renderFeature(
        <TwoColumnPicker<Tool, Model>
          title="Picker"
          initialColumn="right"
          leftProps={{
            minRowWidth: 28,
            items: TOOLS,
            getKey: (tool) => tool.id,
            rowModel: (tool) => ({ name: tool.displayName }),
          }}
          rightProps={{
            items: MODELS_BY_TOOL.alpha ?? [],
            getKey: (model) => model.id,
            rowModel: (model) => ({ name: model.displayName }),
            isExpanded: true,
            enterHint: () => 'space cycle · ⏎ confirm',
          }}
          preview={() =>
            'Unreadable model list · ctrl+r will not help; add a custom model or report the output'
          }
          onConfirm={() => {}}
          onCancel={() => {}}
          onRefresh={() => {}}
        />,
        { cols, rows },
      );
      await flushEffects();
      const frame = ui.lastFrame() ?? '';
      const hint = frame.split('\n').find((line) => line.includes('space cycle')) ?? '';
      expect(hint).toContain('⏎ confirm');
      expect(hint).toContain('esc collapse');
      expect(hint).not.toContain('…');
      expect(frame.replace(/\s+/g, ' ')).toContain('add a custom model or report the output');
      expect(frame.split('\n').length).toBeLessThanOrEqual(rows);
      ui.unmount();
    },
  );

  it.each([60, 80])(
    'wraps a full-width preview without a leading space and keeps command failure recovery at %i columns',
    async (cols) => {
      const rows = 24;
      terminalSizeStore.__testReset({ cols, rows, isSmall: true });
      const ui = renderFeature(
        picker(({ bylineBudget }) => `${'x'.repeat(bylineBudget)} Second preview row`),
        { cols, rows },
      );
      try {
        await flushEffects();
        const lines = ui.lastFrame().split('\n');
        const firstRow = lines.find((line) => line.includes('xxx')) ?? '';
        const secondRow = lines.find((line) => line.includes('Second preview row')) ?? '';
        expect(firstRow.trim()).toHaveLength(overlayWidth({ cols, density: 'wide' }));
        expect(secondRow).toBe(`${' '.repeat(firstRow.indexOf('x'))}Second preview row`);

        ui.rerender(
          picker(({ bylineBudget }) =>
            bylineDiagnostic({
              diagnostic: {
                kind: 'probe-failed',
                failure: 'command-failed',
                cause:
                  'Server at http://127.0.0.1:49374 did not provide a compatible V2 health response',
              },
              modelCount: 0,
              toolName: 'OpenCode CLI',
              budget: bylineBudget,
            }),
          ),
        );
        await flushEffects();
        const frame = ui.lastFrame();
        expect(frame).toContain('OpenCode CLI could not list models: Server at');
        expect(frame).toContain('ctrl+r to retry');
        expect(frame.split('\n')).toHaveLength(rows);
      } finally {
        ui.unmount();
      }
    },
  );

  it('shows a refusal in the byline as the one notice: tone bars that fit its words', async () => {
    const cols = 80;
    const rows = 24;
    const message = 'BUILD runs Claude Code CLI · Opus now · choose another tool or model';
    terminalSizeStore.__testReset({ cols, rows, isSmall: true });
    const ui = renderFeature(
      <TwoColumnPicker<Tool, Model>
        title="Picker"
        leftProps={{
          minRowWidth: 28,
          items: TOOLS,
          getKey: (tool) => tool.id,
          rowModel: (tool) => ({ name: tool.displayName }),
        }}
        rightProps={{
          items: MODELS_BY_TOOL.alpha ?? [],
          getKey: (model) => model.id,
          rowModel: (model) => ({ name: model.displayName }),
        }}
        notice={{ message, severity: 'warning' }}
        onConfirm={() => {}}
        onCancel={() => {}}
        onRefresh={() => {}}
      />,
      { cols, rows },
    );
    try {
      await flushEffects();
      const lines = ui.lastFrame().split('\n');
      const row = lines.find((line) => line.includes(message)) ?? '';
      // A two-row byline has no room for a frame, so the notice keeps its tone on the bars.
      expect(row.trim()).toBe(`▌ ${glyph('statusWarning')} ${message} ▐`);
      expect(lines.join('\n').split(message)).toHaveLength(2);
      expect(lines).toHaveLength(rows);
    } finally {
      ui.unmount();
    }
  });

  it('preserves the recovery command and masks ordinary credentials in the picker notice', async () => {
    const command = continueRunCommand({
      sessionId: 'run',
      projectDir: '/tmp/sk-learn-classification-examples',
    });
    const notice = publicationRecord({
      message: publication(command, ' · Bearer mF_9.B5f-4.1JqM'),
      severity: 'error',
    });
    const viewport = { cols: 160, rows: 24 };
    terminalSizeStore.__testReset({ ...viewport, isSmall: false });
    const ui = renderFeature(picker(undefined, notice), viewport);
    try {
      await flushEffects();
      expect(ui.lastFrame()).toContain(`${command} · Bearer ${DEFAULT_REDACTION_MARKER}`);
      ui.rerender(picker(undefined, { ...notice }));
      await flushEffects();
      expect(ui.lastFrame()).not.toContain(String(command));
      expect(ui.lastFrame()).not.toContain('mF_9.B5f-4.1JqM');
    } finally {
      ui.unmount();
    }
  });

  it('renders identical preview rows and replaces both when the preview changes', async () => {
    const cols = 60;
    const rows = 24;
    terminalSizeStore.__testReset({ cols, rows, isSmall: true });
    const repeatedRow = 'x'.repeat(56);
    const ui = renderFeature(
      picker(() => `${repeatedRow} ${repeatedRow}`),
      { cols, rows },
    );
    try {
      await flushEffects();
      const initialRows = ui.lastFrame().split('\n');
      expect(initialRows.filter((line) => line.trim() === repeatedRow)).toHaveLength(2);

      ui.rerender(picker(() => 'Replacement preview row'));
      await flushEffects();
      const frame = ui.lastFrame();
      expect(frame).toContain('Replacement preview row');
      expect(frame).not.toContain(repeatedRow);
    } finally {
      ui.unmount();
    }
  });

  it('names the next pane and select keys at 60 columns', async () => {
    terminalSizeStore.__testReset({ cols: 60, rows: 18, isSmall: true });
    const ui = renderFeature(
      <TwoColumnPicker<Tool, Model>
        title="Picker"
        leftProps={{
          minRowWidth: 28,
          items: TOOLS,
          getKey: (t) => t.id,
          rowModel: (t) => ({ name: t.displayName }),
        }}
        rightProps={{
          items: MODELS_BY_TOOL.alpha ?? [],
          getKey: (m) => m.id,
          rowModel: (m) => ({ name: m.displayName }),
        }}
        onConfirm={() => {}}
        onCancel={() => {}}
        onRefresh={() => {}}
      />,
      { cols: 60, rows: 18 },
    );
    await tick(20);

    const hint = (ui.lastFrame() ?? '').split('\n').find((line) => line.includes('⏎ models')) ?? '';
    expect(hint).toContain('↑↓ select');
    expect(hint).toContain('esc cancel');
    ui.unmount();
  });

  it('names in two panes only the arrow that moves the focus from the column it is in', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    const twoPanes = (models: Model[]) => (
      <TwoColumnPicker<Tool, Model>
        title="Picker"
        leftProps={{
          minRowWidth: 28,
          items: TOOLS,
          getKey: (t) => t.id,
          rowModel: (t) => ({ name: t.displayName }),
        }}
        rightProps={{
          items: models,
          getKey: (m) => m.id,
          rowModel: (m) => ({ name: m.displayName }),
        }}
        onConfirm={() => {}}
        onCancel={() => {}}
      />
    );
    const arrows = (frame = '') =>
      (
        stripAnsiStyles(frame)
          .split('\n')
          .find((line) => line.includes('↑↓ select')) ?? ''
      ).match(/[←→]+ \S+/gu);
    // The input bridge holds each key until the app has rendered the key before it.
    const ui = renderFeature(twoPanes(MODELS_BY_TOOL.alpha ?? []), {
      cols: 120,
      rows: 40,
    });
    try {
      await flushEffects();
      expect(arrows(ui.lastFrame())).toEqual(['→ models']);

      ui.stdin.write('\u001B[C');
      await flushEffects();
      expect(arrows(ui.lastFrame())).toEqual(['← tools']);

      ui.stdin.write('\u001B[D');
      await flushEffects();
      expect(arrows(ui.lastFrame())).toEqual(['→ models']);

      // A query that leaves no tool on the cursor leaves → nothing to move to.
      ui.stdin.write('zzz');
      await flushEffects();
      expect(ui.lastFrame()).toContain('No items match');
      expect(arrows(ui.lastFrame())).toBeNull();
    } finally {
      ui.unmount();
    }

    const empty = renderFeature(twoPanes([]), { cols: 120, rows: 40 });
    try {
      await flushEffects();
      empty.stdin.write('\u001B[C');
      await flushEffects();
      expect(arrows(empty.lastFrame())).toBeNull();
    } finally {
      empty.unmount();
    }
  });

  it.each([
    { cols: 60, rows: 18 },
    { cols: 120, rows: 40 },
  ])(
    'names ⏎ in the tool column only for what Enter does there, at $cols columns',
    async (viewport) => {
      terminalSizeStore.__testReset({ ...viewport, isSmall: viewport.cols < 120 });
      const tools = (models: Model[]) => (
        <TwoColumnPicker<Tool, Model>
          title="Picker"
          leftProps={{
            minRowWidth: 28,
            items: TOOLS,
            getKey: (t) => t.id,
            rowModel: (t) => ({ name: t.displayName }),
          }}
          rightProps={{
            items: models,
            getKey: (m) => m.id,
            rowModel: (m) => ({ name: m.displayName }),
          }}
          onConfirm={() => {}}
          onCancel={() => {}}
        />
      );
      const enterKeys = (frame = '') =>
        (stripAnsiStyles(frame).trimEnd().split('\n').at(-1) ?? '')
          .split('·')
          .map((part) => part.trim())
          .filter((part) => part.startsWith('⏎'));

      const withModels = renderFeature(tools(MODELS_BY_TOOL.alpha ?? []), viewport);
      try {
        await flushEffects();
        expect(enterKeys(withModels.lastFrame())).toEqual(['⏎ models']);
        withModels.stdin.write('\r');
        await flushEffects();
        expect(withModels.lastFrame()).toContain('← tools');

        // A query that leaves no tool on the cursor leaves Enter nothing to act on.
        withModels.stdin.write('\u001B[D');
        withModels.stdin.write('zzz');
        await flushEffects();
        expect(withModels.lastFrame()).toContain('No items match');
        expect(enterKeys(withModels.lastFrame())).toEqual([]);
      } finally {
        withModels.unmount();
      }

      const noModels = renderFeature(tools([]), viewport);
      try {
        await flushEffects();
        const before = noModels.lastFrame();
        expect(enterKeys(before)).toEqual([]);
        noModels.stdin.write('\r');
        await flushEffects();
        expect(noModels.lastFrame()).toBe(before);
      } finally {
        noModels.unmount();
      }
    },
  );

  it('arrow nav emits onLeftChange; Enter on a disabled left is a no-op', async () => {
    const leftChanges: string[] = [];
    const confirms: string[] = [];
    const ui = renderFeature(
      <TwoColumnPicker<Tool, Model>
        title="Picker"
        leftProps={{
          minRowWidth: 28,
          items: TOOLS,
          getKey: (t) => t.id,
          isDisabled: (t) => !!t.disabled,
          rowModel: (t) => ({ name: t.displayName }),
        }}
        rightProps={{
          items: [],
          getKey: (m) => m.id,
          rowModel: (m) => ({ name: m.displayName }),
          onLeftChange: (t) => {
            leftChanges.push(t.id);
          },
        }}
        onConfirm={(l) => {
          confirms.push(l.id);
        }}
        onCancel={() => {}}
      />,
    );
    await vi.waitFor(() => {
      expect(leftChanges.at(-1)).toBe('alpha');
    });
    await flushEffects();

    await press(ui, ['\u001B[B']); // down -> 'beta' (disabled)
    expect(leftChanges.at(-1)).toBe('beta');

    await press(ui, ['\r']); // Enter on disabled - no-op
    await press(ui, ['\u001B[B']); // down -> 'gamma'; reaching it proves the Enter above was processed
    expect(leftChanges.at(-1)).toBe('gamma');
    expect(ui.lastFrame()).toContain('Gamma');
    expect(confirms).toEqual([]);
    ui.unmount();
  });

  it('typing a left filter emits onLeftChange so right models track the filtered tool', async () => {
    function Consumer() {
      const [leftId, setLeftId] = useState('alpha');
      return (
        <TwoColumnPicker<Tool, Model>
          title="Picker"
          leftProps={{
            minRowWidth: 28,
            items: TOOLS,
            getKey: (t) => t.id,
            isDisabled: (t) => !!t.disabled,
            rowModel: (t) => ({ name: t.displayName }),
          }}
          rightProps={{
            items: MODELS_BY_TOOL[leftId] ?? [],
            getKey: (m) => m.id,
            rowModel: (m) => ({ name: m.displayName }),
            onLeftChange: (t) => {
              setLeftId(t.id);
            },
          }}
          onConfirm={() => {}}
          onCancel={() => {}}
        />
      );
    }
    const ui = renderFeature(<Consumer />);
    await flushEffects();
    expect(ui.lastFrame()).toContain('alpha-1');

    await press(ui, ['g']);

    expect(ui.lastFrame()).toContain('gamma-1');
    expect(ui.lastFrame()).not.toContain('alpha-1');
    ui.unmount();
  });

  it('re-sorting the left list under the cursor keeps the selected tool and confirms it', async () => {
    const confirms: Array<{ l: string; r: string | null }> = [];
    const leftChanges: string[] = [];
    function Consumer() {
      const [tools, setTools] = useState(TOOLS);
      const [leftId, setLeftId] = useState('alpha');
      return (
        <TwoColumnPicker<Tool, Model>
          title="Picker"
          leftProps={{
            minRowWidth: 28,
            items: tools,
            getKey: (t) => t.id,
            isDisabled: (t) => !!t.disabled,
            rowModel: (t, { isCursor }) => ({ name: `${isCursor ? '>' : ' '}${t.displayName}` }),
          }}
          rightProps={{
            items: MODELS_BY_TOOL[leftId] ?? [],
            getKey: (m) => m.id,
            rowModel: (m) => ({ name: m.displayName }),
            onLeftChange: (t) => {
              leftChanges.push(t.id);
              setLeftId(t.id);
            },
          }}
          onConfirm={(l, r) => {
            confirms.push({ l: l.id, r: r?.id ?? null });
          }}
          onCancel={() => {}}
          onRefresh={() => {
            setTools(TOOLS.toReversed());
          }}
        />
      );
    }
    const ui = renderFeature(<Consumer />);
    await flushEffects();
    expect(leftChanges).toEqual(['alpha']);
    expect(ui.lastFrame()).toContain('>Alpha');
    expect(ui.lastFrame()).toContain('alpha-1');

    await press(ui, ['\u0012']); // ctrl+r - refresh re-sorts the tools under the cursor

    const lines = (ui.lastFrame() ?? '').split('\n');
    const gammaLine = lines.findIndex((line) => line.includes('Gamma'));
    const alphaLine = lines.findIndex((line) => line.includes('>Alpha'));
    expect(gammaLine).toBeGreaterThanOrEqual(0);
    expect(gammaLine).toBeLessThan(alphaLine);
    expect(ui.lastFrame()).toContain('alpha-1');
    expect(ui.lastFrame()).not.toContain('gamma-1');
    expect(leftChanges).toEqual(['alpha']);

    await press(ui, ['\r']); // Enter left -> focus right
    await press(ui, ['\r']); // Enter right -> confirm

    expect(confirms).toEqual([{ l: 'alpha', r: 'a-1' }]);
    ui.unmount();
  });

  it('removing the selected tool clamps the cursor and reports the replacement', async () => {
    const leftChanges: string[] = [];
    function Consumer() {
      const [tools, setTools] = useState(TOOLS);
      const [leftId, setLeftId] = useState('gamma');
      return (
        <TwoColumnPicker<Tool, Model>
          title="Picker"
          leftProps={{
            minRowWidth: 28,
            items: tools,
            getKey: (t) => t.id,
            isDisabled: (t) => !!t.disabled,
            initialIndex: 2,
            rowModel: (t, { isCursor }) => ({ name: `${isCursor ? '>' : ' '}${t.displayName}` }),
          }}
          rightProps={{
            items: MODELS_BY_TOOL[leftId] ?? [],
            getKey: (m) => m.id,
            rowModel: (m) => ({ name: m.displayName }),
            onLeftChange: (t) => {
              leftChanges.push(t.id);
              setLeftId(t.id);
            },
          }}
          onConfirm={() => {}}
          onCancel={() => {}}
          onRefresh={() => {
            setTools((current) => current.slice(0, -1));
          }}
        />
      );
    }
    const ui = renderFeature(<Consumer />);
    await flushEffects();
    expect(leftChanges).toEqual(['gamma']);
    expect(ui.lastFrame()).toContain('>Gamma');
    expect(ui.lastFrame()).toContain('gamma-1');

    await press(ui, ['\u0012']);

    const frame = ui.lastFrame() ?? '';
    expect(leftChanges).toEqual(['gamma', 'beta']);
    expect(frame).toContain('>Beta');
    expect(frame).toContain('Alpha');
    expect(frame).not.toContain('>Alpha');
    expect(frame).not.toContain('Gamma');
    expect(frame).not.toContain('gamma-1');
    ui.unmount();
  });

  it('re-sorting models preserves the selected model key', async () => {
    const confirms: Array<{ l: string; r: string | null }> = [];
    const models = MODELS_BY_TOOL.alpha ?? [];
    function Consumer() {
      const [rows, setRows] = useState(models);
      return (
        <TwoColumnPicker<Tool, Model>
          title="Picker"
          initialColumn="right"
          leftProps={{
            minRowWidth: 28,
            items: TOOLS,
            getKey: (t) => t.id,
            rowModel: (t) => ({ name: t.displayName }),
          }}
          rightProps={{
            items: rows,
            getKey: (m) => m.id,
            initialIndex: 1,
            rowModel: (m, { isCursor }) => ({ name: `${isCursor ? '>' : ' '}${m.displayName}` }),
            customRow: { onSelect: () => {} },
          }}
          onConfirm={(l, r) => {
            confirms.push({ l: l.id, r: r?.id ?? null });
          }}
          onCancel={() => {}}
          onRefresh={() => {
            setRows(models.toReversed());
          }}
        />
      );
    }
    const ui = renderFeature(<Consumer />);
    await flushEffects();
    const before = (ui.lastFrame() ?? '').split('\n');
    const beforeFirst = before.findIndex((line) => line.includes('alpha-1'));
    const beforeSecond = before.findIndex((line) => line.includes('>alpha-2'));
    expect(beforeFirst).toBeGreaterThanOrEqual(0);
    expect(beforeFirst).toBeLessThan(beforeSecond);

    await press(ui, ['\u0012']);

    const after = (ui.lastFrame() ?? '').split('\n');
    const afterFirst = after.findIndex((line) => line.includes('>alpha-2'));
    const afterSecond = after.findIndex((line) => line.includes('alpha-1'));
    expect(afterFirst).toBeGreaterThanOrEqual(0);
    expect(afterFirst).toBeLessThan(afterSecond);

    await press(ui, ['\r']);

    expect(confirms).toEqual([{ l: 'alpha', r: 'a-2' }]);
    ui.unmount();
  });

  it('keeps the virtual custom row selected during a model reorder', async () => {
    const customOpens: string[] = [];
    const confirms: string[] = [];
    const models = MODELS_BY_TOOL.alpha ?? [];
    function Consumer() {
      const [rows, setRows] = useState(models);
      return (
        <TwoColumnPicker<Tool, Model>
          title="Picker"
          initialColumn="right"
          leftProps={{
            minRowWidth: 28,
            items: TOOLS,
            getKey: (t) => t.id,
            rowModel: (t) => ({ name: t.displayName }),
          }}
          rightProps={{
            items: rows,
            getKey: (m) => m.id,
            rowModel: (m, { isCursor }) => ({ name: `${isCursor ? '>' : ' '}${m.displayName}` }),
            customRow: {
              onSelect: (tool) => {
                customOpens.push(tool.id);
              },
            },
          }}
          onConfirm={(_l, right) => {
            confirms.push(right?.id ?? 'none');
          }}
          onCancel={() => {}}
          onRefresh={() => {
            setRows(models.toReversed());
          }}
        />
      );
    }
    const ui = renderFeature(<Consumer />);
    await flushEffects();

    await press(ui, ['\u001B[A']);
    expect(ui.lastFrame()).toContain('⏎ add custom');

    await press(ui, ['\u0012']);

    const lines = (ui.lastFrame() ?? '').split('\n');
    const alpha2 = lines.findIndex((line) => line.includes('alpha-2'));
    const alpha1 = lines.findIndex((line) => line.includes('alpha-1'));
    expect(alpha2).toBeGreaterThanOrEqual(0);
    expect(alpha2).toBeLessThan(alpha1);
    expect(ui.lastFrame()).toContain('⏎ add custom');
    expect(ui.lastFrame()).not.toContain('>alpha-1');
    expect(ui.lastFrame()).not.toContain('>alpha-2');

    await press(ui, ['\r']);
    expect(customOpens).toEqual(['alpha']);
    expect(confirms).toEqual([]);
    ui.unmount();
  });

  it('Enter on left moves focus right; right items derive from left; Enter on right confirms both', async () => {
    const confirms: Array<{ l: string; r: string | null }> = [];
    function Consumer() {
      const [leftId, setLeftId] = useState('alpha');
      return (
        <TwoColumnPicker<Tool, Model>
          title="Picker"
          leftProps={{
            minRowWidth: 28,
            items: TOOLS,
            getKey: (t) => t.id,
            isDisabled: (t) => !!t.disabled,
            rowModel: (t) => ({ name: t.displayName }),
          }}
          rightProps={{
            items: MODELS_BY_TOOL[leftId] ?? [],
            getKey: (m) => m.id,
            rowModel: (m) => ({ name: m.displayName }),
            onLeftChange: (t) => {
              setLeftId(t.id);
            },
          }}
          onConfirm={(l, r) => {
            confirms.push({ l: l.id, r: r?.id ?? null });
          }}
          onCancel={() => {}}
        />
      );
    }
    const ui = renderFeature(<Consumer />);
    await flushEffects();
    expect(ui.lastFrame()).toContain('alpha-1');

    await press(ui, ['\r']); // Enter left -> focus right
    await press(ui, ['\r']); // Enter right -> confirm

    expect(confirms).toEqual([{ l: 'alpha', r: 'a-1' }]);
    ui.unmount();
  });

  it('resets the right cursor to the destination left item, falling back to the default', async () => {
    const confirms: Array<{ l: string; r: string | null }> = [];
    function Consumer() {
      const [leftId, setLeftId] = useState('alpha');
      return (
        <TwoColumnPicker<Tool, Model>
          title="Picker"
          leftProps={{
            minRowWidth: 28,
            items: TOOLS,
            getKey: (t) => t.id,
            isDisabled: (t) => !!t.disabled,
            rowModel: (t) => ({ name: t.displayName }),
          }}
          rightProps={{
            items: MODELS_BY_TOOL[leftId] ?? [],
            getKey: (m) => m.id,
            rowModel: (m) => ({ name: m.displayName }),
            // Only alpha resolves an index; every other destination takes the default.
            resolveInitialIndex: (left) => (left?.id === 'alpha' ? 1 : undefined),
            onLeftChange: (t) => {
              setLeftId(t.id);
            },
          }}
          onConfirm={(l, r) => {
            confirms.push({ l: l.id, r: r?.id ?? null });
          }}
          onCancel={() => {}}
        />
      );
    }
    const ui = renderFeature(<Consumer />);
    await flushEffects();

    // Down to gamma (beta is disabled but still navigable), back up to alpha:
    // each move resets the right cursor through resolveInitialIndex.
    await press(ui, ['\u001B[B', '\u001B[B', '\r', '\r']);

    expect(confirms).toEqual([{ l: 'gamma', r: 'g-1' }]);

    await press(ui, ['\u001B[D', '\u001B[B', '\r', '\r']);

    expect(confirms.at(-1)).toEqual({ l: 'alpha', r: 'a-2' });
    ui.unmount();
  });

  it('lands the right cursor on the resolved row when the next tool lists the same model id lower down', async () => {
    const tools: Tool[] = [
      { id: 'opencode', displayName: 'OpenCode' },
      { id: 'kilo', displayName: 'Kilo' },
    ];
    const modelsByTool: Record<string, Model[]> = {
      opencode: [
        { id: 'shared', displayName: 'shared-model' },
        { id: 'o-2', displayName: 'open-2' },
      ],
      kilo: [
        { id: 'saved', displayName: 'kilo-saved' },
        { id: 'k-2', displayName: 'kilo-2' },
        { id: 'shared', displayName: 'shared-model' },
      ],
    };
    const confirms: Array<{ l: string; r: string | null }> = [];
    function Consumer() {
      const [leftId, setLeftId] = useState('opencode');
      return (
        <TwoColumnPicker<Tool, Model>
          title="Picker"
          leftProps={{
            minRowWidth: 28,
            items: tools,
            getKey: (t) => t.id,
            rowModel: (t) => ({ name: t.displayName }),
          }}
          rightProps={{
            items: modelsByTool[leftId] ?? [],
            getKey: (m) => m.id,
            rowModel: (m) => ({ name: m.displayName }),
            resolveInitialIndex: () => 0,
            onLeftChange: (t) => {
              setLeftId(t.id);
            },
          }}
          onConfirm={(l, r) => {
            confirms.push({ l: l.id, r: r?.id ?? null });
          }}
          onCancel={() => {}}
        />
      );
    }
    const ui = renderFeature(<Consumer />);
    await flushEffects();

    await press(ui, ['\u001B[B', '\u001B[C', '\r']);

    expect(confirms).toEqual([{ l: 'kilo', r: 'saved' }]);
    ui.unmount();
  });

  it('starts the right cursor on the same row of a tool whichever left row the cursor came from', async () => {
    const tools: Tool[] = [
      { id: 'plan', displayName: 'Plan' },
      { id: 'alpha', displayName: 'Alpha' },
      { id: 'gamma', displayName: 'Gamma' },
    ];
    const confirms: string[] = [];
    const customOpened: string[] = [];
    function Consumer() {
      const [leftId, setLeftId] = useState('plan');
      return (
        <TwoColumnPicker<Tool, Model>
          title="Picker"
          leftProps={{
            minRowWidth: 28,
            items: tools,
            getKey: (t) => t.id,
            rowModel: (t) => ({ name: t.displayName }),
          }}
          rightProps={{
            items: MODELS_BY_TOOL[leftId] ?? [{ id: 'p-1', displayName: 'plan-1' }],
            getKey: (m) => m.id,
            rowModel: (m) => ({ name: m.displayName }),
            onLeftChange: (t) => {
              setLeftId(t.id);
            },
            // The highlighted row's custom row is the target's: `plan` has none.
            customRow: {
              appliesTo: (t) => t.id !== 'plan',
              onSelect: (t) => customOpened.push(t.id),
            },
          }}
          onConfirm={(l, r) => {
            confirms.push(`${l.id}:${r?.id ?? 'none'}`);
          }}
          onCancel={() => {}}
        />
      );
    }
    const ui = renderFeature(<Consumer />);
    await flushEffects();
    const DOWN = '\u001B[B';
    const UP = '\u001B[A';
    const RIGHT = '\u001B[C';
    const LEFT = '\u001B[D';

    // From the row without a custom row, then from a tool with one.
    await press(ui, [DOWN, RIGHT, '\r']);
    await press(ui, [LEFT, DOWN, UP, RIGHT, '\r']);

    expect(confirms).toEqual(['alpha:a-1', 'alpha:a-1']);
    expect(customOpened).toEqual([]);
    ui.unmount();
  });

  it.each([
    { branch: 'printable input', keys: ['al'] },
    { branch: 'backspace', keys: ['alz', BACKSPACE] },
  ])('resolves the right cursor for the left item a $branch filter lands on', async ({ keys }) => {
    const confirms: Array<{ l: string; r: string | null }> = [];
    function Consumer() {
      const [leftId, setLeftId] = useState('gamma');
      return (
        <TwoColumnPicker<Tool, Model>
          title="Picker"
          leftProps={{
            minRowWidth: 28,
            items: TOOLS,
            getKey: (t) => t.id,
            isDisabled: (t) => !!t.disabled,
            initialIndex: 2,
            rowModel: (t) => ({ name: t.displayName }),
          }}
          rightProps={{
            items: MODELS_BY_TOOL[leftId] ?? [],
            getKey: (m) => m.id,
            rowModel: (m) => ({ name: m.displayName }),
            resolveInitialIndex: (left) => (left?.id === 'alpha' ? 1 : undefined),
            onLeftChange: (t) => {
              setLeftId(t.id);
            },
          }}
          onConfirm={(l, r) => {
            confirms.push({ l: l.id, r: r?.id ?? null });
          }}
          onCancel={() => {}}
        />
      );
    }
    const ui = renderFeature(<Consumer />);
    await flushEffects();

    await press(ui, [...keys, '\r', '\r']);

    expect(confirms).toEqual([{ l: 'alpha', r: 'a-2' }]);
    ui.unmount();
  });

  it('clicking a left tool row selects it and emits onLeftChange (alternate trigger)', async () => {
    const leftChanges: string[] = [];
    const ui = renderFeature(
      <TwoColumnPicker<Tool, Model>
        title="Picker"
        leftProps={{
          minRowWidth: 28,
          items: TOOLS,
          getKey: (t) => t.id,
          isDisabled: (t) => !!t.disabled,
          rowModel: (t) => ({ name: t.displayName }),
        }}
        rightProps={{
          items: [],
          getKey: (m) => m.id,
          rowModel: (m) => ({ name: m.displayName }),
          onLeftChange: (t) => {
            leftChanges.push(t.id);
          },
        }}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    await vi.waitFor(() => {
      expect(leftChanges.at(-1)).toBe('alpha');
    });

    collectClickableZones({ cols: 140, rows: 40 }).get('runner-left:gamma')?.();
    await vi.waitFor(() => {
      expect(leftChanges.at(-1)).toBe('gamma');
    });
    ui.unmount();
  });

  it('clicking a right model row confirms the left+right pair (alternate trigger)', async () => {
    const confirms: Array<{ l: string; r: string | null }> = [];
    const ui = renderFeature(
      <TwoColumnPicker<Tool, Model>
        title="Picker"
        leftProps={{
          minRowWidth: 28,
          items: TOOLS,
          getKey: (t) => t.id,
          isDisabled: (t) => !!t.disabled,
          rowModel: (t) => ({ name: t.displayName }),
        }}
        rightProps={{
          items: MODELS_BY_TOOL.alpha ?? [],
          getKey: (m) => m.id,
          rowModel: (m) => ({ name: m.displayName }),
        }}
        onConfirm={(l, r) => {
          confirms.push({ l: l.id, r: r?.id ?? null });
        }}
        onCancel={() => {}}
      />,
    );
    const disposeMouse = wireAppMouse(ui.filtered);
    await flushEffects();

    await press(ui, [{ click: 'runner-right:alpha:a-2' }]);

    expect(confirms).toEqual([{ l: 'alpha', r: 'a-2' }]);
    disposeMouse();
    ui.unmount();
  });

  it('applies every wheel report from one input burst before confirming', async () => {
    const models = Array.from({ length: 10 }, (_, index) => ({
      id: `model-${index}`,
      displayName: `Model ${index}`,
    }));
    const confirms: string[] = [];
    // The picker lives in a seat picker overlay, which routes the wheel to its rows.
    overlayStore.open('planner-picker');
    const ui = renderFeature(
      <TwoColumnPicker<Tool, Model>
        title="Picker"
        initialColumn="right"
        leftProps={{
          minRowWidth: 28,
          items: TOOLS,
          getKey: (tool) => tool.id,
          rowModel: (tool) => ({ name: tool.displayName }),
        }}
        rightProps={{
          items: models,
          getKey: (model) => model.id,
          rowModel: (model) => ({ name: model.displayName }),
        }}
        onConfirm={(_, model) => {
          if (model) confirms.push(model.id);
        }}
        onCancel={() => {}}
      />,
    );
    const disposeMouse = wireAppMouse(ui.filtered);
    await flushEffects();

    let wheelZone: ReturnType<typeof hitTopmostZone>;
    for (let y = 1; y <= 40 && !wheelZone; y += 1) {
      for (let x = 1; x <= 140 && !wheelZone; x += 1) {
        const zone = hitTopmostZone(x, y);
        if (zone?.id === 'runner-right:alpha:model-0') wheelZone = zone;
      }
    }
    expect(wheelZone?.onWheel).toBeDefined();
    const wheel: InputStep = { wheel: 'runner-right:alpha:model-0' };
    await deliverSteps(ui, VIEWPORT, [wheel, wheel, wheel, wheel, wheel, wheel, '\r'], 'burst');

    expect(confirms).toEqual(['model-6']);
    disposeMouse();
    ui.unmount();
  });

  it('Escape fires onCancel; empty left blocks right-arrow focus switch', async () => {
    let cancelled = 0;
    const ui = renderFeature(
      <TwoColumnPicker<Tool, Model>
        title="Picker"
        leftProps={{
          minRowWidth: 28,
          items: [],
          getKey: (t) => t.id,
          rowModel: (t) => ({ name: t.displayName }),
        }}
        rightProps={{
          items: [],
          getKey: (m) => m.id,
          rowModel: (m) => ({ name: m.displayName }),
        }}
        onConfirm={() => {}}
        onCancel={() => {
          cancelled++;
        }}
      />,
    );
    await flushEffects();

    await press(ui, ['\u001B[C']); // right with no left item
    await press(ui, ['\u001B']); // Escape

    expect(cancelled).toBe(1);
    ui.unmount();
  });

  it('ignores keys while a foreign overlay is open, then handles them once it closes', async () => {
    overlayStore.open('help');
    let cancelled = 0;
    // Stands in for the help overlay: its keys stay live while it is open, and q closes it.
    function HelpKeys() {
      useInput((input) => {
        if (input === 'q') overlayStore.close();
      });
      return null;
    }
    const ui = renderFeature(
      <>
        <TwoColumnPicker<Tool, Model>
          title="Picker"
          leftProps={{
            minRowWidth: 28,
            items: TOOLS,
            getKey: (t) => t.id,
            rowModel: (t) => ({ name: t.displayName }),
          }}
          rightProps={{
            items: [],
            getKey: (m) => m.id,
            rowModel: (m) => ({ name: m.displayName }),
          }}
          onConfirm={() => {}}
          onCancel={() => {
            cancelled++;
          }}
        />
        <HelpKeys />
      </>,
    );
    await flushEffects();

    await press(ui, ['\u001B']); // Escape - ignored while the overlay is on top
    expect(cancelled).toBe(0);

    await press(ui, ['q']);
    expect(overlayStore.get().active).toBe('none');

    await press(ui, ['\u001B']); // Escape now reaches the picker and fires onCancel
    expect(cancelled).toBe(1);
    ui.unmount();
  });

  it('renders exactly one cursor glyph on the focused row', async () => {
    const ui = renderFeature(
      <TwoColumnPicker<Tool, Model>
        title="picker"
        leftProps={{
          minRowWidth: 28,
          items: TOOLS,
          getKey: (t) => t.id,
          rowModel: (t, { isCursor }) => ({
            name: t.displayName,
            state: isCursor ? 'active' : 'default',
          }),
        }}
        rightProps={{
          items: [],
          getKey: (m) => m.id,
          rowModel: (m) => ({ name: m.displayName }),
        }}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    await tick(20);

    const frame = ui.lastFrame() ?? '';
    const liveBar = glyph('liveBar', 'unicode');
    const alphaLine = frame.split('\n').find((line) => line.includes('Alpha')) ?? '';
    expect(alphaLine).toContain(liveBar);
    expect(alphaLine.split(liveBar).length - 1).toBe(1);
    expect(alphaLine).not.toContain('▸');
    ui.unmount();
  });

  it('shows dim liveBar on the previously-cursored left row while right column has active cursor, and returns to active on left arrow', async () => {
    const leftCalls: Array<{ id: string; isCursor: boolean; isSelected: boolean; state: string }> =
      [];
    const rightCalls: Array<{ id: string; isCursor: boolean; state: string }> = [];

    function Consumer() {
      const [leftId, setLeftId] = useState('alpha');
      return (
        <TwoColumnPicker<Tool, Model>
          title="Picker"
          leftProps={{
            minRowWidth: 28,
            items: TOOLS,
            getKey: (t) => t.id,
            isDisabled: (t) => !!t.disabled,
            rowModel: (t, { isCursor, isSelected, isContext }) => {
              // The state comes from the meta the picker passes, never re-derived
              // here — a fixture that recomputes it cannot fail when the picker
              // stops forwarding the flag.
              const state = isCursor ? 'active' : isContext === true ? 'context' : 'default';
              leftCalls.push({ id: t.id, isCursor, isSelected, state });
              return { name: t.displayName, state: state };
            },
          }}
          rightProps={{
            items: MODELS_BY_TOOL[leftId] ?? [],
            getKey: (m) => m.id,
            rowModel: (m, { isCursor }) => {
              const state = isCursor ? 'active' : 'default';
              rightCalls.push({ id: m.id, isCursor, state });
              return { name: m.displayName, state: state };
            },
            onLeftChange: (t) => {
              setLeftId(t.id);
            },
          }}
          onConfirm={() => {}}
          onCancel={() => {}}
        />
      );
    }
    const ui = renderFeature(<Consumer />);
    await flushEffects();

    const liveBar = glyph('liveBar', 'unicode');

    // Initial state: left column is active, 'Alpha' has active liveBar, 'alpha-1' is default
    let frame = ui.lastFrame() ?? '';
    expect(frame).toContain(`${liveBar} Alpha`);
    expect(frame).toContain('alpha-1');
    expect(frame).not.toContain(`${liveBar} alpha-1`);
    expect(leftCalls.findLast((call) => call.id === 'alpha')).toEqual({
      id: 'alpha',
      isCursor: true,
      isSelected: false,
      state: 'active',
    });

    // Press right arrow into the models column
    await press(ui, ['\u001B[C']);

    frame = ui.lastFrame() ?? '';
    // Previously-cursored left row still shows the liveBar glyph (dim variant: state 'context')
    expect(frame).toContain(`${liveBar} Alpha`);
    expect(leftCalls.findLast((call) => call.id === 'alpha')).toEqual({
      id: 'alpha',
      isCursor: false,
      isSelected: false,
      state: 'context',
    });

    // Right column shows its active cursor
    expect(frame).toContain(`${liveBar} alpha-1`);

    // Press left arrow to return to the tools column
    await press(ui, ['\u001B[D']);

    frame = ui.lastFrame() ?? '';
    // Left row returns to active-bar state and right row drops its cursor
    expect(frame).toContain(`${liveBar} Alpha`);
    expect(frame).toContain('alpha-1');
    expect(frame).not.toContain(`${liveBar} alpha-1`);
    expect(leftCalls.findLast((call) => call.id === 'alpha')).toEqual({
      id: 'alpha',
      isCursor: true,
      isSelected: false,
      state: 'active',
    });

    ui.unmount();
  });

  it('fills the panel with 20 list rows at 30 terminal rows', async () => {
    terminalSizeStore.__testReset({ cols: 140, rows: 30, isSmall: false });
    const items: Tool[] = Array.from({ length: 30 }, (_, i) => ({
      id: `tool-${i}`,
      displayName: `Tool ${i}`,
    }));
    const ui = renderFeature(
      <TwoColumnPicker<Tool, Model>
        title="Picker"
        leftProps={{
          minRowWidth: 28,
          items,
          getKey: (item) => item.id,
          rowModel: (item) => ({ name: item.displayName }),
        }}
        rightProps={{
          items: [],
          getKey: (item) => item.id,
          rowModel: (item) => ({ name: item.displayName }),
        }}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    await tick(20);

    const frame = ui.lastFrame() ?? '';
    const renderedRows = frame.split('\n').filter((line) => /\bTool \d+\b/.test(line));
    expect(renderedRows).toHaveLength(20);
    expect(frame).toContain('Tool 19');
    expect(frame).not.toContain('Tool 20');
    ui.unmount();
  });

  it('renders one dim preview line resolving the focused item, and drops it at ≤50 cols', async () => {
    function picker() {
      return (
        <TwoColumnPicker<Tool, Model>
          title="picker"
          leftProps={{
            minRowWidth: 28,
            items: TOOLS,
            label: 'tools',
            getKey: (t) => t.id,
            rowModel: (t) => ({ name: t.displayName }),
          }}
          rightProps={{
            items: [],
            getKey: (m) => m.id,
            rowModel: (m) => ({ name: m.displayName }),
          }}
          onConfirm={() => {}}
          onCancel={() => {}}
          preview={(ctx) => `resolved: ${ctx.leftItem?.id ?? 'none'}`}
        />
      );
    }

    terminalSizeStore.__testReset({ cols: 140, rows: 40, isSmall: false });
    const wide = renderFeature(picker());
    await tick(20);
    expect(wide.lastFrame() ?? '').toContain('resolved: alpha');
    wide.unmount();

    terminalSizeStore.__testReset({ cols: 40, rows: 24, isSmall: true });
    const narrow = renderFeature(picker());
    await tick(20);
    expect(narrow.lastFrame() ?? '').not.toContain('resolved:');
    narrow.unmount();
  });

  it('strips OSC/CSI control bytes from the preview line (custom model id regression)', async () => {
    terminalSizeStore.__testReset({ cols: 140, rows: 40, isSmall: false });
    const esc = '\u001B';
    const bel = '\u0007';
    const hostile = `gpt${esc}]8;;http://evil.example${bel}-${esc}[31m4o`;
    const ui = renderFeature(
      <TwoColumnPicker<Tool, Model>
        title="picker"
        leftProps={{
          minRowWidth: 28,
          items: TOOLS,
          label: 'tools',
          getKey: (t) => t.id,
          rowModel: (t) => ({ name: t.displayName }),
        }}
        rightProps={{
          items: [],
          getKey: (m) => m.id,
          rowModel: (m) => ({ name: m.displayName }),
        }}
        onConfirm={() => {}}
        onCancel={() => {}}
        preview={() => `resolved: ${hostile}`}
      />,
    );
    await tick(20);

    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain('resolved: gpt-4o');
    expect(frame).not.toContain('evil.example');
    expect(frame).not.toContain(']8;;');
    expect(frame).not.toContain('[31m');
    ui.unmount();
  });

  it('shows an overflow thumb and leaves a track beside the empty placeholder', async () => {
    terminalSizeStore.__testReset({ cols: 100, rows: 20, isSmall: true });
    const many: Tool[] = Array.from({ length: 20 }, (_, i) => ({
      id: `tool-${i}`,
      displayName: `Tool ${i}`,
    }));
    const overflowing = renderFeature(
      <TwoColumnPicker<Tool, Model>
        title="picker"
        leftProps={{
          minRowWidth: 28,
          items: many,
          label: 'tools',
          getKey: (t) => t.id,
          rowModel: (t) => ({ name: t.displayName }),
        }}
        rightProps={{
          items: [],
          getKey: (m) => m.id,
          rowModel: (m) => ({ name: m.displayName }),
        }}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    await tick(20);
    expect(overflowing.lastFrame() ?? '').toContain(glyph('scrollThumb'));
    overflowing.unmount();

    const empty = renderFeature(
      <TwoColumnPicker<Tool, Model>
        title="picker"
        leftProps={{
          minRowWidth: 28,
          items: [],
          label: 'tools',
          getKey: (t) => t.id,
          rowModel: (t) => ({ name: t.displayName }),
        }}
        rightProps={{
          items: [],
          getKey: (m) => m.id,
          rowModel: (m) => ({ name: m.displayName }),
        }}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    await tick(20);
    const emptyFrame = empty.lastFrame() ?? '';
    expect(emptyFrame).toContain('No tools match');
    expect(emptyFrame).not.toContain(glyph('scrollThumb'));
    const placeholderLine =
      emptyFrame.split('\n').find((line) => line.includes('No tools match')) ?? '';
    expect(placeholderLine.endsWith(`${glyph('scrollTrack')} ${glyph('scrollTrack')}`)).toBe(false);
    empty.unmount();
  });

  it.each(['planner-picker', 'implementer-picker', 'reviewer-picker'] as const)(
    'handles keys while the %s overlay is the active overlay',
    async (overlay) => {
      overlayStore.open(overlay);
      let cancelled = 0;
      const ui = renderFeature(
        <TwoColumnPicker<Tool, Model>
          title="Picker"
          leftProps={{
            minRowWidth: 28,
            items: [],
            getKey: (t) => t.id,
            rowModel: (t) => ({ name: t.displayName }),
          }}
          rightProps={{
            items: [],
            getKey: (m) => m.id,
            rowModel: (m) => ({ name: m.displayName }),
          }}
          onConfirm={() => {}}
          onCancel={() => {
            cancelled++;
          }}
        />,
      );
      await flushEffects();

      await press(ui, ['\u001B']); // Escape - active because the picker's own overlay is topmost
      expect(cancelled).toBe(1);
      ui.unmount();
    },
  );

  it('does not confirm a hidden tool on Enter when no list rows are visible', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 4, isSmall: false });
    const confirms: string[] = [];
    const ui = renderFeature(
      <TwoColumnPicker<Tool, Model>
        title="Picker"
        leftProps={{
          minRowWidth: 28,
          items: TOOLS,
          getKey: (t) => t.id,
          rowModel: (t) => ({ name: t.displayName }),
        }}
        rightProps={{
          items: MODELS_BY_TOOL.alpha ?? [],
          getKey: (m) => m.id,
          rowModel: (m) => ({ name: m.displayName }),
        }}
        onConfirm={(tool) => {
          confirms.push(tool.id);
        }}
        onCancel={() => {}}
      />,
    );
    await flushEffects();

    await press(ui, ['\r']);

    expect(confirms).toEqual([]);
    ui.unmount();
  });

  it.each([
    { cols: 120, rows: 40, left: 3, right: 41, visible: 30, custom: false },
    { cols: 60, rows: 18, left: 3, right: 41, visible: 8, custom: false },
    { cols: 120, rows: 40, left: 9, right: 9, visible: 9, custom: false },
    { cols: 120, rows: 40, left: 3, right: 9, visible: 9, custom: true },
  ])(
    'shows $visible list rows at $cols x $rows with $left left and $right right slots (custom row: $custom)',
    async ({ cols, rows, left, right, visible, custom }) => {
      terminalSizeStore.__testReset({ cols, rows, isSmall: cols < 120 });
      const tools: Tool[] = Array.from({ length: left }, (_, i) => ({
        id: `tool-${i}`,
        displayName: `Tool ${i}`,
      }));
      const models: Model[] = Array.from({ length: right }, (_, i) => ({
        id: `model-${i}`,
        displayName: `Model ${i}`,
      }));
      const ui = renderFeature(
        <TwoColumnPicker<Tool, Model>
          title="Picker"
          initialColumn="right"
          leftProps={{
            minRowWidth: 28,
            items: tools,
            getKey: (t) => t.id,
            rowModel: (t) => ({ name: t.displayName }),
          }}
          rightProps={{
            items: models,
            getKey: (m) => m.id,
            rowModel: (m) => ({ name: m.displayName }),
            ...(custom ? { customRow: { onSelect: () => {} } } : {}),
          }}
          onConfirm={() => {}}
          onCancel={() => {}}
        />,
        { cols, rows },
      );
      await tick(20);

      const lines = (ui.lastFrame() ?? '').split('\n');
      expect(lines.filter((line) => /\bModel \d+\b/.test(line))).toHaveLength(visible);
      ui.unmount();
    },
  );

  it('keeps the 63-cell hint on one row at 60 columns', async () => {
    terminalSizeStore.__testReset({ cols: 60, rows: 18, isSmall: true });
    const ui = renderFeature(
      <TwoColumnPicker<Tool, Model>
        title="Picker"
        leftProps={{
          minRowWidth: 28,
          items: TOOLS,
          getKey: (t) => t.id,
          rowModel: (t) => ({ name: t.displayName }),
        }}
        rightProps={{
          items: [],
          getKey: (m) => m.id,
          rowModel: (m) => ({ name: m.displayName }),
        }}
        onConfirm={() => {}}
        onCancel={() => {}}
        onRefresh={() => {}}
      />,
      { cols: 60, rows: 18 },
    );
    await tick(20);

    const lines = (ui.lastFrame() ?? '').split('\n');
    let end = lines.length;
    while (end > 0 && (lines[end - 1] ?? '').trim() === '') end -= 1;
    let start = end;
    while (start > 0 && (lines[start - 1] ?? '').trim() !== '') start -= 1;
    const hintRows = lines.slice(start, end);
    expect(hintRows).toHaveLength(1);
    expect(getTerminalCellWidth((hintRows[0] ?? '').trim())).toBeLessThanOrEqual(
      overlayWidth({ cols: 60, density: 'wide' }),
    );
    ui.unmount();
  });

  it('keeps the custom launcher naming its own verb while a row is expanded', async () => {
    const ui = renderFeature(
      <TwoColumnPicker<Tool, Model>
        title="Picker"
        initialColumn="right"
        leftProps={{
          minRowWidth: 28,
          items: TOOLS,
          getKey: (t) => t.id,
          rowModel: (t) => ({ name: t.displayName }),
        }}
        rightProps={{
          items: MODELS_BY_TOOL.alpha ?? [],
          getKey: (m) => m.id,
          rowModel: (m) => ({ name: m.displayName }),
          isExpanded: true,
          enterHint: () => undefined,
          customRow: { onSelect: () => {} },
        }}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    await flushEffects();

    await press(ui, ['\u001B[A']); // onto the pinned launcher
    const hint = (ui.lastFrame() ?? '').split('\n').find((line) => line.includes('esc collapse'));

    expect(hint).toContain('⏎ add custom');
    expect(hint).not.toContain('choose route');
    ui.unmount();
  });

  it('keeps the expanded axis hint on one row at 60 columns', async () => {
    terminalSizeStore.__testReset({ cols: 60, rows: 18, isSmall: true });
    const ui = renderFeature(
      <TwoColumnPicker<Tool, Model>
        title="Picker"
        initialColumn="right"
        leftProps={{
          minRowWidth: 28,
          items: TOOLS,
          getKey: (t) => t.id,
          rowModel: (t) => ({ name: t.displayName }),
        }}
        rightProps={{
          items: MODELS_BY_TOOL.alpha ?? [],
          getKey: (m) => m.id,
          rowModel: (m) => ({ name: m.displayName }),
          isExpanded: true,
          enterHint: () => 'space cycle · ⏎ confirm',
        }}
        onConfirm={() => {}}
        onCancel={() => {}}
        onRefresh={() => {}}
      />,
      { cols: 60, rows: 18 },
    );
    await tick(20);

    const lines = (ui.lastFrame() ?? '').split('\n');
    let end = lines.length;
    while (end > 0 && (lines[end - 1] ?? '').trim() === '') end -= 1;
    let start = end;
    while (start > 0 && (lines[start - 1] ?? '').trim() !== '') start -= 1;
    const hintRows = lines.slice(start, end);
    expect(hintRows).toHaveLength(1);
    const hint = (hintRows[0] ?? '').trim();
    expect(getTerminalCellWidth(hint)).toBeLessThanOrEqual(
      overlayWidth({ cols: 60, density: 'wide' }),
    );
    // Truncation eats the tail, so both keys have to be written before the verbs.
    expect(hint).toContain('space cycle');
    expect(hint).toContain('⏎ confirm');
    ui.unmount();
  });

  it('yields byte-identical column-frame height when mounted with a 5-model tool vs a 40-model tool at the same terminal size', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    const models5: Model[] = Array.from({ length: 5 }, (_, i) => ({
      id: `m5-${i}`,
      displayName: `Model 5-${i}`,
    }));
    const models40: Model[] = Array.from({ length: 40 }, (_, i) => ({
      id: `m40-${i}`,
      displayName: `Model 40-${i}`,
    }));

    function makePicker(models: Model[]) {
      return (
        <TwoColumnPicker<Tool, Model>
          title="Picker"
          leftProps={{
            minRowWidth: 28,
            items: TOOLS,
            getKey: (t) => t.id,
            rowModel: (t) => ({ name: t.displayName }),
          }}
          rightProps={{
            items: models,
            getKey: (m) => m.id,
            rowModel: (m) => ({ name: m.displayName }),
          }}
          onConfirm={() => {}}
          onCancel={() => {}}
        />
      );
    }

    const ui5 = renderFeature(makePicker(models5), { cols: 120, rows: 40 });
    await tick(20);
    const frame5 = ui5.lastFrame() ?? '';
    const lines5 = frame5.split('\n');
    ui5.unmount();

    const ui40 = renderFeature(makePicker(models40), { cols: 120, rows: 40 });
    await tick(20);
    const frame40 = ui40.lastFrame() ?? '';
    const lines40 = frame40.split('\n');
    ui40.unmount();

    expect(lines5).toHaveLength(lines40.length);

    const open5 = lines5.findIndex((line) => line.includes('╭'));
    const close5 = lines5.findIndex((line) => line.includes('╰'));
    const height5 = close5 - open5 + 1;

    const open40 = lines40.findIndex((line) => line.includes('╭'));
    const close40 = lines40.findIndex((line) => line.includes('╰'));
    const height40 = close40 - open40 + 1;

    expect(height5).toBe(34);
    expect(height40).toBe(34);
    expect(height5).toBe(height40);
  });

  it('occupies the same 2 rows for the preview region whether or not a preview exists across selection change', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    const toolsWithPreview: Tool[] = [
      { id: 'with-prev', displayName: 'Tool With Preview' },
      { id: 'without-prev', displayName: 'Tool Without Preview' },
    ];

    const ui = renderFeature(
      <TwoColumnPicker<Tool, Model>
        title="Picker"
        leftProps={{
          minRowWidth: 28,
          items: toolsWithPreview,
          getKey: (t) => t.id,
          rowModel: (t) => ({ name: t.displayName }),
        }}
        rightProps={{
          items: [],
          getKey: (m) => m.id,
          rowModel: (m) => ({ name: m.displayName }),
        }}
        onConfirm={() => {}}
        onCancel={() => {}}
        preview={(ctx) =>
          ctx.leftItem?.id === 'with-prev' ? 'Active preview text content' : undefined
        }
      />,
      { cols: 120, rows: 40 },
    );
    await flushEffects();

    const frameWith = ui.lastFrame() ?? '';
    expect(frameWith).toContain('Active preview text content');
    const linesWith = frameWith.split('\n');

    await press(ui, ['\u001B[B']);

    const frameWithout = ui.lastFrame() ?? '';
    expect(frameWithout).not.toContain('Active preview text content');
    const linesWithout = frameWithout.split('\n');

    expect(linesWith).toHaveLength(linesWithout.length);

    const closeIdxWith = linesWith.findIndex((line) => line.includes('╰'));
    const hintIdxWith = linesWith.findIndex((line) => line.includes('↑↓ select'));
    const closeIdxWithout = linesWithout.findIndex((line) => line.includes('╰'));
    const hintIdxWithout = linesWithout.findIndex((line) => line.includes('↑↓ select'));

    expect(hintIdxWith - closeIdxWith).toBe(4);
    expect(hintIdxWithout - closeIdxWithout).toBe(4);
    expect(hintIdxWith - closeIdxWith).toBe(hintIdxWithout - closeIdxWithout);

    ui.unmount();
  });

  it('renders styled uppercase headers with leading horizontal rule and spacer rows, and skips them during cursor navigation', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    const sectionedModels: Array<Model & { section: string }> = [
      { id: 'm-1', displayName: 'Model 1', section: 'First Section' },
      { id: 'm-2', displayName: 'Model 2', section: 'First Section' },
      { id: 'm-3', displayName: 'Model 3', section: 'Second Section' },
      { id: 'm-4', displayName: 'Model 4', section: 'Second Section' },
    ];
    const confirms: Array<{ l: string; r: string | null }> = [];

    const ui = renderFeature(
      <TwoColumnPicker<Tool, Model & { section: string }>
        title="Picker"
        initialColumn="right"
        leftProps={{
          minRowWidth: 28,
          items: TOOLS,
          getKey: (t) => t.id,
          rowModel: (t) => ({ name: t.displayName }),
        }}
        rightProps={{
          items: sectionedModels,
          getKey: (m) => m.id,
          section: { by: (m) => m.section },
          rowModel: (m) => ({ name: m.displayName }),
        }}
        onConfirm={(l, r) => {
          confirms.push({ l: l.id, r: r?.id ?? null });
        }}
        onCancel={() => {}}
      />,
      { cols: 120, rows: 40 },
    );
    await flushEffects();

    const rule = `${glyph('divider')}${glyph('divider')}`;
    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain(`${rule} FIRST SECTION`);
    expect(frame).toContain(`${rule} SECOND SECTION`);

    // Navigating down from Model 2 to Model 3 skips the spacer and header
    await press(ui, [
      '\u001B[B', // down to m-2
      '\u001B[B', // down to m-3 (skips spacer + header)
      '\r', // confirm
    ]);

    expect(confirms).toEqual([{ l: 'alpha', r: 'm-3' }]);

    // Navigating up from Model 3 to Model 2 skips header and spacer
    await press(ui, [
      '\u001B[A', // up to m-2 (skips header + spacer)
      '\r',
    ]);

    expect(confirms.at(-1)).toEqual({ l: 'alpha', r: 'm-2' });

    ui.unmount();
  });

  it('precedes the first section header with a spacer when a row already occupies a slot', () => {
    const withPreceding = buildRightDisplay([{ id: 'auto' }, { id: 'm-1' }], (item) => item.id, {
      by: (item) => (item.id === 'auto' ? '' : 'Catalog'),
    });
    expect(withPreceding.map((slot) => slot.kind)).toEqual(['row', 'spacer', 'header', 'row']);

    const headerFirst = buildRightDisplay([{ id: 'm-1' }], (item) => item.id, {
      by: () => 'Catalog',
    });
    expect(headerFirst.map((slot) => slot.kind)).toEqual(['header', 'row']);
  });

  it('keeps one header for a section an expansion interrupts', () => {
    const rows = [{ id: 'm-1' }, { id: 'm-1:route-a' }, { id: 'm-1:route-b' }, { id: 'm-2' }];
    const display = buildRightDisplay(rows, (item) => item.id, {
      by: (item) => (item.id.includes(':') ? '' : 'Custom'),
    });
    expect(display.map((slot) => slot.kind)).toEqual(['header', 'row', 'row', 'row', 'row']);
  });

  it('renders launcher and non-cursor model rows with a blank lead and no middot', async () => {
    const ui = renderFeature(
      <TwoColumnPicker<Tool, Model>
        title="Picker"
        initialColumn="right"
        leftProps={{
          minRowWidth: 28,
          items: TOOLS,
          getKey: (t) => t.id,
          rowModel: (t) => ({ name: t.displayName }),
        }}
        rightProps={{
          items: MODELS_BY_TOOL.alpha ?? [],
          getKey: (m) => m.id,
          rowModel: (m, { isCursor }) => ({
            name: m.displayName,
            state: isCursor ? 'active' : 'default',
          }),
          customRow: { onSelect: () => {} },
        }}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    await flushEffects();

    const lines = (ui.lastFrame() ?? '').split('\n');
    const launcherLine = lines.find((line) => line.includes('+ Add custom model…')) ?? '';
    const realModelLine = lines.find((line) => line.includes('alpha-2')) ?? '';

    const rightCell = (line: string) => line.split('│')[3] ?? '';
    expect(rightCell(launcherLine)).toMatch(/^\s{3}\+ Add custom model…/);
    expect(rightCell(realModelLine)).toMatch(/^\s{3}alpha-2/);
    expect(rightCell(launcherLine)).not.toContain('·');
    expect(rightCell(realModelLine)).not.toContain('·');
    ui.unmount();
  });
});
