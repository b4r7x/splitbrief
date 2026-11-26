import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { flushEffects, renderFeature, tick } from '#testing/helpers/ink.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { renderThroughFilteredStdin } from '#testing/helpers/filtered-stdin-harness.js';
import { listRowLead } from '../../../components/list-row/lead.js';
import { overlayStore } from '../../../stores/ui/overlay.js';
import { feedbackStore } from '../../../stores/ui/feedback.js';
import { terminalSizeStore } from '../../../stores/ui/terminal-size.js';
import { stopStore } from '../../../stores/workflow/stop.js';
import {
  clearAllHandlers,
  createAbortHandlerScope,
  setCancelHandler,
  setResumeHandler,
} from '../run-requests/registry.js';
import { consumeBoundaryPause } from '../run-requests/boundary.js';
import { UNREAD_WORDS_MESSAGE } from '../inline-menu/use-keys.js';
import { PASTE_END, PASTE_START } from '../../../lib/terminal/filtered-stdin/paste.js';
import { StopSheet, stopSheetFrame } from './sheet.js';
import { stopSheetRows, type StopRow } from './options.js';

const ARROW_DOWN = '\u001B[B';

const RUNNING_BRIEF = {
  currentTaskId: 'T002',
  nextTaskId: 'T003',
  boundaryPauseRequested: false,
};

function Sheet({
  rows,
  footer,
  height,
}: {
  rows: readonly StopRow[];
  footer: string | null;
  height?: number;
}) {
  const cols = terminalSizeStore.use((state) => state.cols);
  return <StopSheet rows={rows} footer={footer} frame={stopSheetFrame(rows, cols, height)} />;
}

function renderSheet(
  rows = stopSheetRows(RUNNING_BRIEF),
  footer: string | null = 'Changes and draft stay.',
) {
  overlayStore.open('stop-sheet');
  return renderFeature(<Sheet rows={rows} footer={footer} />);
}

describe('StopSheet', () => {
  beforeEach(() => {
    resetAllStores();
    clearAllHandlers();
  });

  afterEach(() => {
    clearAllHandlers();
    stopStore.__testReset();
  });

  it('prints every row, the no-revert promise and the shared navigation keys', async () => {
    const ui = renderSheet();
    await tick();
    const frame = ui.lastFrame() ?? '';

    expect(frame).toContain('Stop options');
    expect(frame).toContain('Stop now');
    expect(frame).toContain('Pause after this brief');
    expect(frame).toContain('End run');
    expect(frame).toContain('Changes and draft stay.');
    expect(frame).toContain('↑↓ select · ⏎ confirm · esc stop · tab close');
    ui.unmount();
  });

  it('drops the title suffix when the run keeps nothing', async () => {
    const ui = renderSheet(stopSheetRows(RUNNING_BRIEF), null);
    await tick();
    const lines = (ui.lastFrame() ?? '')
      .split('\n')
      .map((line) => line.replace(/[│|]/g, '').trim());

    expect(lines.find((line) => line.includes('Stop options'))).toBe('Stop options');
    ui.unmount();
  });

  it('names esc back to sessions while the parked rows include the way home', async () => {
    const ui = renderSheet([
      {
        id: 'resume',
        label: 'Resume',
        consequence: 'continue this run; keep the unsent draft',
      },
      {
        id: 'leave',
        label: 'Back to sessions',
        consequence: 'return home; keep the run and draft',
      },
    ]);
    await tick();
    const frame = ui.lastFrame() ?? '';

    expect(frame).toContain('↑↓ select · ⏎ confirm · esc back · tab close');
    expect(frame).not.toContain('esc stop');
    ui.unmount();
  });

  it.each<[string, StopRow, string]>([
    [
      'Back to sessions',
      { id: 'leave', label: 'Back to sessions', consequence: 'return home; keep the run' },
      '⏎ confirm · esc back · tab close',
    ],
    [
      'Back after stop',
      {
        id: 'leave',
        label: 'Back after stop',
        consequence: 'return to sessions once cleanup and saving finish',
      },
      '⏎ confirm · esc back · tab close',
    ],
    [
      'Retry stop',
      {
        id: 'retry-stop',
        label: 'Retry stop',
        consequence: 'retry cleanup and saving; do not start new work',
      },
      '⏎ confirm · esc stop · tab close',
    ],
    [
      'Stop now at a halt',
      { id: 'stop-now', label: 'Stop now', consequence: 'park the run; keep it open' },
      '⏎ confirm · esc stop · tab close',
    ],
  ])('names no select key while %s is the one row', async (_row, row, legend) => {
    const ui = renderSheet([row], null);
    await tick();
    const lines = (ui.lastFrame() ?? '')
      .split('\n')
      .map((line) => line.replace(/[│|]/g, '').trim());
    ui.unmount();

    expect(lines).toContain(legend);
    expect(lines.join('\n')).not.toContain('↑↓');
  });

  it('drops whole legend keys instead of wrapping them on a narrow terminal', async () => {
    terminalSizeStore.__testReset({ cols: 48, rows: 24, isSmall: true });
    const ui = renderSheet();
    await tick();
    const frame = ui.lastFrame() ?? '';

    expect(frame).toContain('↑↓ select · ⏎ confirm · esc stop');
    expect(frame).not.toContain('tab close');
    ui.unmount();
  });

  it('keeps the title on one row and the legend clear of consequences at 22 columns', async () => {
    terminalSizeStore.__testReset({ cols: 22, rows: 45, isSmall: true });
    const ui = renderSheet(stopSheetRows({ ...RUNNING_BRIEF, endRunKeeps: true }));
    await tick();
    const lines = (ui.lastFrame() ?? '')
      .split('\n')
      .map((line) => line.replace(/[│|]/g, '').trim());
    expect(lines.find((line) => line.includes('Stop options'))).toBe('Stop options');
    const legendIndex = lines.findIndex((line) => line.includes('↑↓ select'));
    expect(lines[legendIndex]).toBe('↑↓ select');
    expect(lines.slice(0, legendIndex).join(' ')).toMatch(/keep changes$/);
    ui.unmount();
  });

  it('wraps the consequence rather than truncating it, and still fits the shortest terminal', async () => {
    terminalSizeStore.__testReset({ cols: 60, rows: 18, isSmall: true });
    const ui = renderSheet();
    await tick();
    await flushEffects();
    ui.stdin.write(ARROW_DOWN);
    await tick(30);
    const frame = ui.lastFrame() ?? '';

    expect(frame).not.toContain('…');
    expect(frame).toContain('start T003');
    expect(frame.replaceAll(/[│|]/gu, ' ').replace(/\s+/gu, ' ')).toContain(
      'finish T002 including checks and review; do not start T003',
    );
    expect(frame.split('\n').length).toBeLessThanOrEqual(10);
    ui.unmount();
  });

  it('marks a wrapped row once, on its first line', async () => {
    terminalSizeStore.__testReset({ cols: 40, rows: 18, isSmall: true });
    overlayStore.open('stop-sheet');
    const ui = renderFeature(
      <Sheet rows={stopSheetRows(RUNNING_BRIEF)} height={8} footer={null} />,
    );
    await tick();
    const marks = (ui.lastFrame() ?? '').split(listRowLead('active').trimEnd()).length - 1;

    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Stop now');
    expect(marks).toBe(1);
    ui.unmount();
  });

  it('starts an unframed row on the composer text column', async () => {
    overlayStore.open('stop-sheet');
    const ui = renderFeature(
      <Sheet rows={stopSheetRows(RUNNING_BRIEF)} height={3} footer={null} />,
    );
    await tick();

    expect(stripAnsiStyles(ui.lastFrame() ?? '').split('\n')[0]).toMatch(/^ {2}\S/);
    ui.unmount();
  });

  it('names the arrow keys that bring more actions into a one-row sheet', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 9, isSmall: true });
    overlayStore.open('stop-sheet');
    const ui = renderFeature(
      <Sheet rows={stopSheetRows(RUNNING_BRIEF)} height={1} footer={null} />,
    );
    onTestFinished(() => ui.unmount());
    const frame = () => stripAnsiStyles(ui.lastFrame() ?? '');
    await flushEffects();
    expect(frame()).toMatch(/Stop now.*↓ more/u);

    ui.stdin.write(ARROW_DOWN);
    await flushEffects();
    expect(frame()).toMatch(/Pause after this brief.*↑↓ more/u);

    ui.stdin.write(ARROW_DOWN);
    await flushEffects();
    expect(frame()).toMatch(/End run.*↑ more/u);
    expect(frame()).not.toContain('↓ more');
  });

  it('paints no blank row above the legend and keeps one height, whichever row is selected', async () => {
    const rows = stopSheetRows({ ...RUNNING_BRIEF, endRunKeeps: true });
    for (const cols of [80, 60]) {
      terminalSizeStore.__testReset({ cols, rows: 24, isSmall: true });
      const ui = renderSheet(rows);
      await tick();
      const frames = [ui.lastFrame() ?? ''];
      for (let press = 1; press < rows.length; press += 1) {
        await flushEffects();
        ui.stdin.write(ARROW_DOWN);
        await tick(30);
        frames.push(ui.lastFrame() ?? '');
      }

      for (const frame of frames) {
        const lines = frame.split('\n');
        const body = lines.slice(
          lines.findIndex((line) => line.includes('Stop options')) + 1,
          lines.findIndex((line) => line.includes('↑↓ select')),
        );
        expect(body.filter((line) => line.replace(/[│|]/g, '').trim() === '')).toEqual([]);
        expect(lines.length).toBe(frames[0]?.split('\n').length);
      }
      ui.unmount();
    }
  });

  it('stops the run on the first row', async () => {
    const abort = vi.fn();
    createAbortHandlerScope()(abort);
    const ui = renderSheet();
    await tick();

    ui.stdin.write('\r');
    await tick();

    expect(abort).toHaveBeenCalledTimes(1);
    expect(stopStore.get().intent).toBe('stop-now');
    expect(overlayStore.get().active).toBe('none');
    ui.unmount();
  });

  it('asks for a boundary pause on the second row', async () => {
    const ui = renderSheet();
    await tick();

    await flushEffects();
    ui.stdin.write(ARROW_DOWN);
    await tick(30);
    ui.stdin.write('\r');
    await tick();

    expect(stopStore.get().intent).toBe('pause-after-brief');
    expect(consumeBoundaryPause()).toBe('pause');
    ui.unmount();
  });

  it('ends the run on the last row', async () => {
    const cancel = vi.fn();
    setCancelHandler(cancel);
    const ui = renderSheet();
    await tick();

    await flushEffects();
    ui.stdin.write(ARROW_DOWN);
    await tick(30);
    await flushEffects();
    ui.stdin.write(ARROW_DOWN);
    await tick(30);
    ui.stdin.write('\r');
    await tick();

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stopStore.get().intent).toBe('end-run');
    ui.unmount();
  });

  it('shows the reason when the run refuses to resume from the Resume row, as a warning', async () => {
    const reason = 'No saved state to continue.';
    setResumeHandler(() => reason);
    const ui = renderSheet([
      { id: 'resume', label: 'Resume', consequence: 'continue this run; keep the unsent draft' },
    ]);
    await flushEffects();

    ui.stdin.write('\r');

    await vi.waitFor(() => {
      expect(feedbackStore.get()).toEqual({ message: reason, severity: 'warning' });
    });
    ui.unmount();
  });

  it('holds the cursor on its row when the running brief drops the pause row', async () => {
    const abort = vi.fn();
    createAbortHandlerScope()(abort);
    const cancel = vi.fn();
    setCancelHandler(cancel);
    const ui = renderSheet();
    await tick();

    await flushEffects();
    ui.stdin.write(ARROW_DOWN);
    await tick(30);

    ui.rerender(
      <Sheet
        footer="Changes and draft stay."
        rows={stopSheetRows({
          currentTaskId: null,
          nextTaskId: null,
          boundaryPauseRequested: false,
        })}
      />,
    );
    await tick();

    ui.stdin.write('\r');
    await tick();

    expect(cancel).not.toHaveBeenCalled();
    expect(stopStore.get().intent).toBe('stop-now');
    ui.unmount();
  });

  it('takes no letter keys', async () => {
    const abort = vi.fn();
    createAbortHandlerScope()(abort);
    const ui = renderSheet();
    await tick();

    ui.stdin.write('s');
    await tick();
    ui.stdin.write('b');
    await tick();

    expect(abort).not.toHaveBeenCalled();
    expect(stopStore.get().intent).toBe('none');
    expect(overlayStore.get().active).toBe('stop-sheet');
    ui.unmount();
  });

  // A word names no row: the ⏎ of the same read stops nothing and says how to choose a row.
  it('keeps the sheet open on no and ⏎ in one read, stops nothing, and says how to choose', async () => {
    const abort = vi.fn();
    createAbortHandlerScope()(abort);
    overlayStore.open('stop-sheet');
    const ui = renderThroughFilteredStdin(
      <Sheet rows={stopSheetRows(RUNNING_BRIEF)} footer={null} />,
    );
    try {
      await ui.settled();
      ui.pressBytes('no\r');
      await ui.settled();

      expect(overlayStore.get().active).toBe('stop-sheet');
      expect(abort).not.toHaveBeenCalled();
      expect(stopStore.get().intent).toBe('none');
      expect(feedbackStore.get().message).toBe(UNREAD_WORDS_MESSAGE);
    } finally {
      ui.unmount();
    }
  });

  // The rows of this menu have no letter keys, so each typed letter names no row.
  it('keeps the sheet open on no typed one key per read and ⏎, stops nothing, and says how to choose', async () => {
    const abort = vi.fn();
    createAbortHandlerScope()(abort);
    overlayStore.open('stop-sheet');
    const ui = renderThroughFilteredStdin(
      <Sheet rows={stopSheetRows(RUNNING_BRIEF)} footer={null} />,
    );
    try {
      await ui.settled();
      for (const read of ['n', 'o', '\r']) {
        ui.pressBytes(read);
        await ui.settled();
      }

      expect(overlayStore.get().active).toBe('stop-sheet');
      expect(abort).not.toHaveBeenCalled();
      expect(stopStore.get().intent).toBe('none');
      expect(feedbackStore.get().message).toBe(UNREAD_WORDS_MESSAGE);
    } finally {
      ui.unmount();
    }
  });

  it('keeps the sheet open on a bracketed paste of no and ⏎, stops nothing, and says how to choose', async () => {
    const abort = vi.fn();
    createAbortHandlerScope()(abort);
    overlayStore.open('stop-sheet');
    const ui = renderThroughFilteredStdin(
      <Sheet rows={stopSheetRows(RUNNING_BRIEF)} footer={null} />,
    );
    try {
      await ui.settled();
      ui.pressBytes(`${PASTE_START}no${PASTE_END}`);
      await ui.settled();
      ui.pressBytes('\r');
      await ui.settled();

      expect(overlayStore.get().active).toBe('stop-sheet');
      expect(abort).not.toHaveBeenCalled();
      expect(stopStore.get().intent).toBe('none');
      expect(feedbackStore.get().message).toBe(UNREAD_WORDS_MESSAGE);
    } finally {
      ui.unmount();
    }
  });

  it('tab closes the menu with no effect on the run', async () => {
    const abort = vi.fn();
    createAbortHandlerScope()(abort);
    const ui = renderSheet();
    await tick();

    ui.stdin.write('\t');
    await tick();

    expect(overlayStore.get().active).toBe('none');
    expect(abort).not.toHaveBeenCalled();
    expect(stopStore.get().intent).toBe('none');
    ui.unmount();
  });
});
