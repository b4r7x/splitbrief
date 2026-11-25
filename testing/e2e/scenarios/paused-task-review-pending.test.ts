import { expect, it, vi } from 'vitest';
import { makeTaskComplete, makeTaskStart } from '#testing/helpers/events/task.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeWorkflowState, RUN_CREW } from '#testing/helpers/factories/workflow-state.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { taskId } from '../../../src/core/schemas/task.js';
import {
  createSessionLogAppender,
  toEngineEventEntry,
} from '../../../src/core/sessions/log/writer.js';
import { withHelpTerminal } from '../helpers/help-terminal.js';

it('shows both pending briefs when the CLI opens a run stopped before its task review', async () => {
  await withHelpTerminal(
    {
      name: 'paused-task-review-pending',
      viewport: { cols: 80, rows: 24 },
      requirement: 'required',
      prepareProject(projectDir) {
        const ref = { projectDir, sessionId: 'task-review-pause' };
        const first = taskId('T901');
        const ts = Date.parse('2026-09-01T00:00:00.000Z');
        const step = { kind: 'review', cycle: 0 } as const;
        saveState(
          ref,
          makeWorkflowState({
            ...RUN_CREW,
            feature: 'Check the build',
            phase: 'implementing',
            currentTaskIndex: 1,
            tasks: [
              makeTask({ id: first, title: 'Write the build', status: 'done' }),
              makeTask({ id: 'T902', title: 'Check the build' }),
              makeTask({ id: 'T903', title: 'Record the results' }),
            ],
            awaitingContinue: true,
            pendingScheduledReview: { afterTaskId: first },
            interruptedStep: {
              source: 'user',
              cut: 'boundary',
              step,
              at: new Date(ts).toISOString(),
            },
          }),
        );
        const append = createSessionLogAppender(ref);
        for (const event of [
          makeTaskStart({ taskId: first, ts: ts - 2, title: 'Write the build', total: 3 }),
          makeTaskComplete({ taskId: first, ts: ts - 1, title: 'Write the build' }),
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
      await waitForText('Stopped before the review');
      const frame = screen();
      expect(frame).toContain('Pending 2');
      expect(frame).toContain('T902 Check the build');
      expect(frame).toContain('T903 Record the results');
    },
  );
});
