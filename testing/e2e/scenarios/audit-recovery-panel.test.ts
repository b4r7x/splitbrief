import { afterEach, expect, it, vi } from 'vitest';
import { buildSeatDownIssue } from '../../../src/engine/orchestrator/recovery/builders/seat-down.js';
import { writeActive } from '#testing/helpers/active-pointer.js';
import { saveState } from '#testing/helpers/state-ops.js';
import type { WorkflowState } from '../../../src/core/schemas/workflow/state.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { openHaltedRun, settleOpenedRuns } from '../helpers/halted-run-screen.js';
import { cli, createStopContinueFixture } from '../helpers/stop-continue-fixture.js';
import {
  workflowFixtureProjections,
  fixtureHalt,
} from '../../visual/fixtures/workflow/projections.js';
import { scenarioId } from '../../visual/contracts/identifiers.js';
import type { RecoveryIssue } from '../../../src/core/schemas/recovery/schemas.js';

afterEach(() => vi.unstubAllEnvs());

function parked(issue: RecoveryIssue, state?: WorkflowState) {
  const fixture = createStopContinueFixture(undefined, { builtCli: true });
  vi.stubEnv('XDG_STATE_HOME', fixture.stateHome);
  const ref = { projectDir: fixture.projectDir, sessionId: '2026-11-21-seat-halt' };
  saveState(ref, state ?? makeWorkflowState({ phase: issue.phase, pendingRecovery: issue }));
  writeActive(ref);
  return { fixture, ref };
}

it('audit f3-G3: resume keeps an unavailable tool out of the recommended command', async () => {
  const { fixture, ref } = parked(
    buildSeatDownIssue({
      seat: 'build',
      runner: { kind: 'cli', tool: 'codex' },
      classification: { class: 'account', cause: 'balance' },
      words: 'Payment required',
      phase: 'implementing',
      createdAt: '2026-11-21T10:00:00Z',
      seatSwap: {
        seat: 'build',
        currentTool: 'codex',
        detectedTools: [{ tool: 'claude-code', ready: false }],
      },
    }),
  );
  try {
    const result = await cli(fixture, ['resume', ref.sessionId], { json: true, timeoutMs: 60_000 });
    const record = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .find((row) => row.type === 'recovery_required');
    expect(record?.switchSeat.candidates).toContainEqual({
      tool: 'claude-code',
      readiness: 'not-ready',
    });
    expect(record.resumeCommand).not.toContain('--action switch-seat:claude-code');
  } finally {
    cleanupTempDir(fixture.tmpDir);
  }
});

it('audit f3-G1: the narrow halt panel shows the reason the consult stopped', async () => {
  const projection = workflowFixtureProjections.get(
    scenarioId('workflow-recovery-plan-input-too-large'),
  );
  const issue = projection && fixtureHalt(projection);
  if (!issue) throw new Error('Expected the consult input-limit halt');
  const { fixture } = parked(issue, projection?.resumeState);
  try {
    const { screen } = await openHaltedRun(fixture, {
      heading: 'Seat down',
      viewport: { cols: 60, rows: 18 },
    });
    try {
      const frame = stripAnsiStyles(screen.lastFrame());
      const panel = frame
        .slice(frame.lastIndexOf('Seat down'))
        .replace(/[|│╭╮╰╯]/gu, ' ')
        .replace(/\s+/gu, ' ');
      expect(panel).toContain('the prompt');
      expect(panel).toMatch(/too (?:long|large)/i);
    } finally {
      screen.unmount();
      await settleOpenedRuns();
    }
  } finally {
    cleanupTempDir(fixture.tmpDir);
  }
});
