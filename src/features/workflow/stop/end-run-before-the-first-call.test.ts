import { afterEach, describe, expect, it } from 'vitest';
import { readStopMenuInput, resetAllStores } from '#testing/helpers/stores.js';
import { makeTaskStart } from '#testing/helpers/events/task.js';
import { taskId } from '../../../core/schemas/task.js';
import { addEvent } from '../../../stores/workflow/actions/event.js';
import { stopMenuRows } from './options.js';

describe('End run on the first brief before its first BUILD call starts', () => {
  afterEach(() => {
    resetAllStores();
  });

  it('promises no kept change while the brief has written nothing yet', () => {
    addEvent({
      type: 'tasks_planned',
      ts: 1,
      phase: 'implementing',
      tasks: [{ id: taskId('T001'), title: 'Sum', index: 0, file: 'src/sum.js', action: 'create' }],
      total: 1,
    });
    addEvent(makeTaskStart({ ts: 2, taskId: taskId('T001'), index: 0, total: 1, briefKept: 0 }));

    const endRun = stopMenuRows(readStopMenuInput()).find((row) => row.id === 'end-run');

    expect(endRun?.consequence).toBe('stop execution; close this run');
  });
});
