import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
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

it.each([
  {
    name: 'a successful sign-in status followed by an ordinary error',
    output: 'Sign in was successful.\nError: workspace index is corrupt.\n',
    code: 23,
    reason: 'retry-exhausted',
    consults: 1,
    diagnostic: 'Error: workspace index is corrupt.',
  },
  {
    name: 'a sign-in refusal',
    output: 'Error: not logged in\n',
    code: 1,
    reason: 'runner-unauthenticated',
    consults: 0,
    diagnostic: 'Error: not logged in',
  },
  {
    name: 'a late sign-in refusal',
    output: 'Checking the workspace index.\n'.repeat(170) + 'Error: not logged in\n',
    code: 1,
    reason: 'runner-unauthenticated',
    consults: 0,
    diagnostic: 'Error: not logged in',
  },
  {
    name: 'a late usage limit with a reset on the next non-blank line',
    output:
      'Checking the workspace index.\n'.repeat(170) + 'usage limit reached\n\nresets at 3pm\n',
    code: 1,
    consults: 0,
    diagnostic: 'usage limit reached resets at 3pm',
    resetAt: new Date(2026, 9, 22, 15, 0).toISOString(),
  },
])('handles $name from a configured BUILD command', async (row) => {
  if (row.resetAt !== undefined) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 9, 22, 14, 55));
    onTestFinished(() => {
      vi.useRealTimers();
    });
  }
  const { projectDir, sessionId } = setupTaskProject();
  const { bus, events } = makeBusRecorder();
  const controller = new AbortController();
  if (row.resetAt !== undefined) {
    onTestFinished(
      bus.subscribe((event) => {
        if (event.type === 'seat_wait_started') controller.abort();
      }),
    );
  }
  const config = makeConfig({
    implementer: {
      kind: 'agent',
      model: 'test',
      command: process.execPath,
      args: [
        '--input-type=module',
        '-e',
        `for await (const chunk of process.stdin) void chunk;
         process.stderr.write(${JSON.stringify(row.output)});
         process.exitCode = ${row.code};`,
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
      signal: controller.signal,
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

  expect(state.pendingRecovery?.reason).toBe(row.reason);
  if (row.resetAt !== undefined) {
    expect(state.seatWait).toMatchObject({ seat: 'build', resetAt: row.resetAt });
    expect(events.filter((event) => event.type === 'seat_wait_started')).toEqual([
      expect.objectContaining({ seat: 'build', resetAt: row.resetAt }),
    ]);
  }
  expect(events.filter((event) => event.type === 'consult_answered')).toHaveLength(row.consults);
  if (row.consults === 0) {
    if (row.resetAt === undefined) expect(state.pendingRecovery?.seat).toBe('build');
    expect(
      events.filter(
        (event) => event.type === 'runner_call_started' && event.role === 'implementer',
      ),
    ).toHaveLength(1);
    expect(events.map((event) => event.type)).not.toContain('task_escalating');
  }
  const buildErrors = events.flatMap((event) =>
    event.type === 'implementer_generate_failed' ? [event.error] : [],
  );
  expect(buildErrors).toEqual([expect.stringContaining(row.diagnostic)]);
  expect(buildErrors[0]).toContain(`exited with code ${row.code}`);
});
