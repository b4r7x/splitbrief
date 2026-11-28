import type { ChangedFilesSnapshot } from '../../src/core/schemas/workflow/changed-files.js';
import { createEventBus } from '../../src/engine/events/bus.js';
import type { RunIsolation } from '../../src/engine/orchestrator/isolation/types.js';
import type { BriefKeptCount } from '../../src/engine/orchestrator/task/restore-scope.js';
import { makeTask } from './factories/task.js';

/** The count reader of a brief scope that a test opens outside a run: it counts no files. */
export const uncountedIsolation: Pick<RunIsolation, 'keptAtBriefStart'> = {
  keptAtBriefStart: async () => undefined,
};

/** The kept count of a brief scope that a test opens outside a run, on a bus that no store reads. */
export function briefKeptOutsideARun(taskStartSnapshot: ChangedFilesSnapshot): BriefKeptCount {
  return {
    bus: createEventBus(),
    phase: 'implementing',
    isolation: uncountedIsolation,
    brief: { task: makeTask(), taskStartSnapshot },
  };
}
