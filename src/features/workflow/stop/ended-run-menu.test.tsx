import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import { makeSummary } from '#testing/helpers/factories/summary.js';
import { renderFeature, tick } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { EMPTY_BRIEFS } from '../../../core/run-view/briefs.js';
import { EMPTY_RUN_VIEW } from '../../../core/run-view/reduce.js';
import { taskId } from '../../../core/schemas/task.js';
import { overlayStore } from '../../../stores/ui/overlay.js';
import { stopMenuFooter, stopMenuRows, type StopMenuInput } from './options.js';
import { StopSheet, stopSheetFrame } from './sheet.js';

// End run closed a run while its first brief ran and had written no file: the record names the
// brief it stopped at and no changed file, and the view still holds the brief as in progress.
const ENDED_BEFORE_A_WRITE: StopMenuInput = {
  stop: { phase: 'ended', intent: 'end-run', parked: null },
  route: {
    screen: 'workflow',
    run: makeRunRecord({
      status: { kind: 'closed', as: 'ended' },
      summary: makeSummary({
        totalTasks: 1,
        completedByLocal: 0,
        changedFiles: [],
        stoppedAt: { taskId: taskId('T001'), partialFiles: [] },
      }),
    }),
    execution: { kind: 'at-rest' },
  },
  view: {
    ...EMPTY_RUN_VIEW,
    phase: 'implementing',
    briefs: {
      ...EMPTY_BRIEFS,
      tasks: [{ id: 'T001', title: 'Add a greeting helper', status: 'in_progress' }],
      currentTask: 1,
      totalTasks: 1,
    },
  },
  applying: false,
  hasDraft: false,
};

describe('the Session options menu of a run that End run closed before a write', () => {
  beforeEach(() => {
    resetAllStores();
  });

  afterEach(() => {
    resetAllStores();
  });

  it('names no changes to keep when the closed record holds no changed file', () => {
    expect(stopMenuFooter(ENDED_BEFORE_A_WRITE)).toBeNull();
  });

  it('names no select key while Back to sessions is its one row', async () => {
    const rows = stopMenuRows(ENDED_BEFORE_A_WRITE);
    expect(rows.map((row) => row.id)).toEqual(['leave']);
    overlayStore.open('stop-sheet');
    const ui = renderFeature(
      <StopSheet rows={rows} footer={null} frame={stopSheetFrame(rows, 120)} />,
    );
    await tick();
    const frame = ui.lastFrame() ?? '';
    ui.unmount();

    expect(frame).toContain('⏎ confirm');
    expect(frame).not.toContain('↑↓');
  });
});
