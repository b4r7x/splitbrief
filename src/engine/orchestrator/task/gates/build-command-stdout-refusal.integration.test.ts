import { afterEach, expect, it, vi } from 'vitest';
import { executableReceipt } from '#testing/helpers/custom-command-based.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplStateWithMetadata } from '#testing/helpers/factories/workflow-state.js';
import { makeBusRecorder, makePlanner } from '#testing/helpers/orchestrator-factories.js';
import {
  cleanupTaskProjects,
  makeTaskWorkflowContext,
  setupTaskProject,
} from '#testing/helpers/orchestrator-task-context.js';
import { cannotConsult, consultCallAnswering } from '#testing/helpers/typed-planner.js';
import { createCommandImplementer } from '../../../implementers/command-invoke.js';
import { createImplementerPublisher } from '../../publish/runner.js';
import { runSingleTask } from '../step.js';
import { isolateCliPathPerTest } from '#testing/helpers/cli-path-fixture.js';

isolateCliPathPerTest();

afterEach(cleanupTaskProjects);

it('review F1: a stdout sign-in refusal from a configured BUILD command keeps the exit code in the BUILD record', async () => {
  const refusal = 'Not logged in · Please run /login';
  const { projectDir, sessionId } = setupTaskProject();
  const { bus, events } = makeBusRecorder();
  const config = makeConfig({
    implementer: {
      kind: 'agent',
      model: 'test',
      command: process.execPath,
      args: [
        '--input-type=module',
        '-e',
        `for await (const chunk of process.stdin) void chunk;
         process.stdout.write(${JSON.stringify(`${refusal}\n`)});
         process.exitCode = 1;`,
      ],
    },
    validation: { endChecks: false },
  });
  const task = makeTask();
  const state = await runSingleTask({
    wctx: makeTaskWorkflowContext({
      projectDir,
      sessionId,
      bus,
      config,
      planner: makePlanner({
        typedCall: consultCallAnswering(() => cannotConsult('The workspace needs attention.')),
      }),
      implementer: createCommandImplementer(config, 'agent', executableReceipt(), {
        publisher: createImplementerPublisher(bus),
      }),
    }),
    task,
    index: 0,
    totalTasks: 1,
    state: makeImplStateWithMetadata([task]),
    taskBreakdowns: [],
    setTrackedState: vi.fn(),
    setCurrentTask: vi.fn(),
  });

  expect(state.pendingRecovery?.reason).toBe('runner-unauthenticated');
  expect(state.pendingRecovery?.facts?.providerMessage).toBe(refusal);
  const buildErrors = events.flatMap((event) =>
    event.type === 'implementer_generate_failed' ? [event.error] : [],
  );
  expect(buildErrors).toEqual([expect.stringContaining(refusal)]);
  expect(buildErrors[0]).toContain('exited with code 1');
});
