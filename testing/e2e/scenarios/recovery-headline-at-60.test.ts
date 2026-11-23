import { afterEach, expect, it, vi } from 'vitest';
import { writeActive } from '#testing/helpers/active-pointer.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { formatResetAt } from '../../../src/core/recovery/reset-clock.js';
import { scenarioId } from '../../visual/contracts/identifiers.js';
import { workflowFixtureProjections } from '../../visual/fixtures/workflow/projections.js';
import { openHaltedRun, settleOpenedRuns } from '../helpers/halted-run-screen.js';
import { createStopContinueFixture } from '../helpers/stop-continue-fixture.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it.each(['plan-output-limit', 'plan-seat', 'hint-seat', 'review-seat'])(
  'review F2: the 60-column %s headline shows the full limit',
  async (halt) => {
    vi.setSystemTime(new Date(2026, 6, 13, 12));
    const state = workflowFixtureProjections.get(
      scenarioId(`workflow-recovery-${halt}`),
    )?.resumeState;
    if (!state?.pendingRecovery) throw new Error(`Missing saved halt: ${halt}`);
    const limit =
      halt === 'plan-output-limit'
        ? 'output token limit reached'
        : formatResetAt(state.pendingRecovery.resetAt);
    if (limit === undefined) throw new Error(`Missing reset: ${halt}`);
    const fixture = createStopContinueFixture();
    try {
      vi.stubEnv('XDG_STATE_HOME', fixture.stateHome);
      const ref = { projectDir: fixture.projectDir, sessionId: 'saved-limit' };
      saveState(ref, state);
      writeActive(ref);
      const { screen } = await openHaltedRun(fixture, {
        heading: 'Seat down',
        viewport: { cols: 60, rows: 18 },
      });
      try {
        const frame = stripAnsiStyles(screen.lastFrame());
        const headline = frame.slice(frame.lastIndexOf('Seat down')).split(/─{3,}/u)[0] ?? '';
        expect(headline.replace(/[│|]/gu, ' ').replace(/\s+/gu, ' ')).toContain(limit);
      } finally {
        screen.unmount();
        await settleOpenedRuns();
      }
    } finally {
      cleanupTempDir(fixture.tmpDir);
    }
  },
);
