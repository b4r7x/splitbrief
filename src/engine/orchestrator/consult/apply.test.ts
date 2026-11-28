import { expect, it } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import {
  makeBusRecorder,
  makeCallbacks,
  TEST_SINKS,
} from '#testing/helpers/orchestrator-factories.js';
import { PlanSchema } from '../../../core/schemas/plan.js';
import { createValidator } from '../validation/run.js';
import { applyConsultAnswer } from './apply.js';
import { uncountedIsolation } from '#testing/helpers/brief-kept.js';

it('the default and both quoted criterion descriptions reach the question', async () => {
  const task = makeTask({ criteria: ['C1'] });
  const proposal = makePlanProposal({
    criteria: [
      { id: 'C1', text: 'Keep archived entries.', checkIds: [] },
      { id: 'C4', text: 'Delete archived entries.', checkIds: [] },
    ],
  });
  const plan = PlanSchema.parse(proposal);
  const snapshot = { head: '', files: [], dirtyFileContents: {} };
  const stop = new Error('Stop after reading the question');
  const { bus, events } = makeBusRecorder();
  await expect(
    applyConsultAnswer(
      {
        projectDir: '/project',
        workspaceDir: '/project',
        sessionId: 'consult',
        taskStartSnapshot: snapshot,
        isolation: uncountedIsolation,
        bus,
        config: makeConfig(),
        validator: createValidator(),
        callbacks: makeCallbacks({
          onPlannerReply: async () => {
            throw stop;
          },
        }).callbacks,
        sinks: TEST_SINKS,
        state: makeWorkflowState({ phase: 'escalating', plan, tasks: [task] }),
      },
      task,
      {
        answer: {
          action: 'rewrite-task',
          diagnosis: 'Change the archive rules.',
          task: makeTaskSpec({ criteria: ['C4'] }),
        },
      },
      snapshot,
    ),
  ).rejects.toBe(stop);

  const asked = events.find((event) => event.type === 'planner_questions_asked');
  const question = asked?.questions[0];
  expect(question?.text).toContain('C1 (“Keep archived entries.”)');
  expect(question?.text).toContain('C4 (“Delete archived entries.”)');
  expect(question?.default).toBe('Keep the original criteria and checks. Fix the implementation.');
});
