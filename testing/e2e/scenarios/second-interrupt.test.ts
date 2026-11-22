import { existsSync, readdirSync } from 'node:fs';
import { expect, it } from 'vitest';
import { sessionsRoot } from '../../../src/core/paths.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { passingVerdict } from '#testing/helpers/typed-planner.js';
import {
  readReviewVerdictCalls,
  runReviewVerdictCli,
} from '../helpers/review-verdict-steer-workflow.js';
import { STEERING_WAIT as WAIT } from '../helpers/steer-e2e-workflow.js';

it('keeps the REVIEW instruction when the user stops again and continues without text', async () => {
  const steer = 'Check the exported greeting signature.';
  const verdict = JSON.stringify(
    passingVerdict({ kind: 'final', taskIds: ['T001'], criterionIds: ['C1'] }),
  );

  await runReviewVerdictCli(
    [verdict, verdict, verdict],
    async ({ target, started, child, terminal, outcome }) => {
      await expect.poll(() => existsSync(started), WAIT).toBe(true);
      const { projectDir } = target;
      const sessionId = readdirSync(sessionsRoot(projectDir))[0];
      if (sessionId === undefined) throw new Error('REVIEW started without a run session');
      const ref = { projectDir, sessionId };
      const calls = () => readReviewVerdictCalls(target.tmpDir);

      await expect.poll(terminal, WAIT).toContain('Message REVIEW');
      child.write(`/steer ${steer}`);
      await expect.poll(terminal, WAIT).toContain(steer);
      child.write('\r');
      await expect.poll(calls, WAIT).toHaveLength(2);

      // The fixture interrupts the call in place, leaving the live Continue prompt open.
      process.kill(child.pid, 'SIGUSR2');
      await expect.poll(() => loadState(ref)?.awaitingContinue, WAIT).toBe(true);
      await expect.poll(terminal, WAIT).toContain('⏎ to continue');
      child.write('\r');
      await expect.poll(() => loadState(ref)?.phase, WAIT).toBe('complete');
      expect(loadState(ref)?.reviewStatus).toBe('passed');

      const { events } = await readRunEvents(ref);
      expect(events.filter(({ type }) => type === 'turn_interrupted')).toHaveLength(2);
      expect(
        events.filter((event) => event.type === 'user_message' && event.text === steer),
      ).toHaveLength(1);
      expect(calls().map(({ prompt }) => prompt.split(steer).length - 1)).toEqual([0, 1, 1]);
      child.write('\x11');
      await expect.poll(outcome, WAIT).toMatchObject({ exitCode: 0 });
    },
  );
});
