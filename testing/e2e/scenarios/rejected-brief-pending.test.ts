import { expect, it, vi } from 'vitest';
import { makeTaskComplete, makeTaskStart } from '#testing/helpers/events/task.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeWorkflowState, RUN_CREW } from '#testing/helpers/factories/workflow-state.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { transition } from '../../../src/core/state/machine.js';
import { taskId } from '../../../src/core/schemas/task.js';
import type { WorkflowState } from '../../../src/core/schemas/workflow/state.js';
import {
  createSessionLogAppender,
  toEngineEventEntry,
} from '../../../src/core/sessions/log/writer.js';
import { withHelpTerminal } from '../helpers/help-terminal.js';

it('review rev-vs F1: the CLI lists a brief a reject reopened under Pending', async () => {
  await withHelpTerminal(
    {
      name: 'rejected-brief-pending',
      viewport: { cols: 80, rows: 24 },
      requirement: 'required',
      prepareProject(projectDir) {
        const ref = { projectDir, sessionId: 'rejected-brief' };
        const first = taskId('T001');
        const second = taskId('T002');
        const ts = Date.parse('2026-09-01T00:00:00.000Z');
        const step = { kind: 'brief', taskId: taskId('T003'), attempt: 0 } as const;
        const dispatched = [first, second].reduce<WorkflowState>(
          (state, id) => transition(state, { type: 'RECORD_DISPATCH', taskId: id }),
          makeWorkflowState({
            ...RUN_CREW,
            feature: 'Check the build',
            phase: 'implementing',
            currentTaskIndex: 2,
            tasks: [
              makeTask({ id: first, title: 'Write the build', status: 'done' }),
              makeTask({ id: second, title: 'Check the build', status: 'done' }),
              makeTask({ id: 'T003', title: 'Record the results' }),
            ],
            awaitingContinue: true,
          }),
        );
        const stopped = transition(dispatched, {
          type: 'INTERRUPT_STEP',
          step,
          source: 'user',
          cut: 'boundary',
        });
        saveState(
          ref,
          transition(stopped, { type: 'RECORD_REJECT', removed: ['a.ts'], booked: [first] }),
        );
        const append = createSessionLogAppender(ref);
        for (const event of [
          makeTaskStart({ taskId: first, ts: ts - 4, title: 'Write the build', total: 3 }),
          makeTaskComplete({ taskId: first, ts: ts - 3, title: 'Write the build' }),
          makeTaskStart({
            taskId: second,
            ts: ts - 2,
            title: 'Check the build',
            index: 1,
            total: 3,
          }),
          makeTaskComplete({ taskId: second, ts: ts - 1, title: 'Check the build' }),
          {
            type: 'turn_interrupted',
            ts,
            phase: 'implementing',
            source: 'user',
            at: 'boundary',
            step,
          },
        ]) {
          append(toEngineEventEntry(event));
        }
      },
    },
    async (child, screen) => {
      const waitForText = (value: string) =>
        vi.waitFor(() => expect(screen()).toContain(value), { timeout: 10_000 });
      await waitForText('Describe your feature');
      child.write('/sessions');
      await waitForText('Browse past sessions');
      child.write('\r');
      await waitForText('Sessions · 1');
      child.write('\r');
      await waitForText('Stopped before T001');
      const frame = screen();
      expect(frame).toContain('Pending 2');
      expect(frame).toContain('○ T001 Write the build');
      expect(frame).toContain('○ T003 Record the results');
    },
  );
});
