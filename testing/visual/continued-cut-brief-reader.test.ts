import { expect, it } from 'vitest';
import { messageReader } from '../../src/core/queue/state.js';
import { EMPTY_RUN_VIEW, reduceRunView } from '../../src/core/run-view/reduce.js';
import type { Phase } from '../../src/core/schemas/enums.js';
import type { WorkflowState } from '../../src/core/schemas/workflow/state.js';
import { createInitialState, transition } from '../../src/core/state/machine.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { scenarioId } from './contracts/identifiers.js';
import {
  WORKFLOW_FIXTURE_TASK_ID,
  workflowFixtureProjections,
} from './fixtures/workflow/projections.js';

it.each<[string, Phase]>([
  ['workflow-build-consult-continued', 'escalating'],
  ['workflow-build-checks-continued', 'validating-task'],
])(
  'the %s render reads a message typed after Continue as the run decides for a cut brief',
  (id, phase) => {
    const stopped: WorkflowState = {
      ...createInitialState('feature'),
      phase,
      tasks: [makeTask({ id: WORKFLOW_FIXTURE_TASK_ID, status: 'in_progress' })],
      currentTaskIndex: 0,
      dispatchedTaskId: WORKFLOW_FIXTURE_TASK_ID,
      interruptedStep: {
        step: { kind: 'brief', taskId: WORKFLOW_FIXTURE_TASK_ID, attempt: 1 },
        source: 'user',
        cut: 'mid-step',
        at: '2026-11-26T09:00:00.000Z',
      },
    };
    const continued = transition(stopped, { type: 'RESUME_STEP' });
    const projection = workflowFixtureProjections.get(scenarioId(id));
    if (projection === undefined) throw new Error(`Missing scenario ${id}`);
    const view = projection.events.reduce(
      (folded, event) => reduceRunView(folded, event),
      EMPTY_RUN_VIEW,
    );
    expect(messageReader(stopped, false)).toEqual(messageReader(continued, false));
    expect(view.messageReader).toEqual(messageReader(continued, false));
  },
);
