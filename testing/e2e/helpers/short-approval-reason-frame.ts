import { expect } from 'vitest';
import { CONFIRM_QUESTION } from '../../../src/features/workflow/prompt-rows/approval.js';
import { STEERING_WAIT } from './steer-e2e-workflow.js';

export async function waitForShortApprovalReasonFrame(screen: () => string): Promise<void> {
  await expect
    .poll(screen, STEERING_WAIT)
    .toSatisfy(
      (frame: string) =>
        !frame.includes(CONFIRM_QUESTION) && /^─+ \d+ lines above ─+\n/u.test(frame),
      'Expected the short reason-step frame with the scroll divider on its first row',
    );
}
