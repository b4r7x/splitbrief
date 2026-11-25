import { expect, it, vi } from 'vitest';
import { formatResetAt } from '../../src/core/recovery/reset-clock.js';
import { viewport } from './contracts/geometry.js';
import { scenarioId } from './contracts/identifiers.js';
import { withCaptureEnvironment } from './gallery/environment.js';

const USAGE_LIMIT_SCENARIOS = [
  'workflow-recovery-usage-limit',
  'workflow-recovery-usage-limit-seat-saved',
  'workflow-recovery-empty-enter',
  'workflow-recovery-typed-words',
  'workflow-stop-sheet-recovery',
  'workflow-recovery-fallback-not-installed',
  'workflow-recovery-fallback-used',
  'workflow-recovery-no-fallback',
  'workflow-recovery-plan-seat',
  'workflow-recovery-hint-seat',
  'workflow-recovery-review-seat',
  'workflow-recovery-plan-swapped',
];

async function captureResetText(hostClock: string, hostZone: string) {
  vi.resetModules();
  vi.stubEnv('TZ', hostZone);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(hostClock));
  try {
    const { workflowFixtureProjections } = await import('./fixtures/workflow/projections.js');
    return await withCaptureEnvironment({ viewport: viewport({ cols: 80, rows: 24 }) }, () =>
      USAGE_LIMIT_SCENARIOS.map((id) => {
        const projection = workflowFixtureProjections.get(scenarioId(id));
        if (projection === undefined) throw new Error(`Missing usage-limit scenario ${id}`);
        const events = projection.events;
        const error = events.find((event) => event.type === 'error');
        const halt = projection.resumeState?.pendingRecovery;
        return {
          id,
          events,
          halt,
          eventReset: formatResetAt(error?.resetAt),
          haltReset: formatResetAt(halt?.resetAt),
        };
      }),
    );
  } finally {
    clock.mockRestore();
    vi.unstubAllEnvs();
  }
}

it('evaluates usage-limit fixtures with the capture clock and zone', async () => {
  const first = await captureResetText('2026-11-25T09:00:00Z', 'Europe/Warsaw');
  const second = await captureResetText('2027-01-08T06:00:00Z', 'America/Los_Angeles');

  expect(second).toEqual(first);
  for (const { id, eventReset, haltReset } of first) {
    expect(eventReset, id).toBe('resets 17:00');
    if (id !== 'workflow-recovery-plan-swapped') expect(haltReset, id).toBe('resets 17:00');
  }
});
