import { existsSync } from 'node:fs';
import { expect, it } from 'vitest';
import { passingVerdict } from '#testing/helpers/typed-planner.js';
import {
  readReviewVerdictCalls,
  runReviewVerdictCli,
} from '../helpers/review-verdict-steer-workflow.js';
import { STEERING_WAIT as WAIT } from '../helpers/steer-e2e-workflow.js';

it('review F1: Ctrl+C and Resume keep the earlier REVIEW instruction', async () => {
  const instruction = 'Check the exported greeting signature.';
  const verdict = JSON.stringify(
    passingVerdict({ kind: 'final', taskIds: ['T001'], criterionIds: ['C1'] }),
  );
  await runReviewVerdictCli(
    [verdict, verdict, verdict],
    async ({ target, started, terminal, child }) => {
      const calls = () => readReviewVerdictCalls(target.tmpDir);
      await expect.poll(() => existsSync(started), WAIT).toBe(true);
      await expect.poll(terminal, WAIT).toContain('Message REVIEW');
      child.write(`/steer ${instruction}`);
      await expect.poll(terminal, WAIT).toContain(instruction);
      child.write('\r');
      await expect.poll(calls, WAIT).toHaveLength(2);
      expect(calls()[1]?.prompt).toContain(instruction);

      child.write('\x03');
      await expect.poll(terminal, WAIT).toContain('Session options');
      await expect.poll(terminal, WAIT).toContain('Resume');
      child.write('\r');
      await expect.poll(calls, WAIT).toHaveLength(3);
      expect(calls()[2]?.prompt.split(instruction)).toHaveLength(2);
    },
  );
});
