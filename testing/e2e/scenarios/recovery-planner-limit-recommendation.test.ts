import { expect, it, vi } from 'vitest';
import { writeActive } from '#testing/helpers/active-pointer.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { buildPlannerCallFailedRecoveryIssue } from '../../../src/engine/orchestrator/recovery/builders/planner.js';
import { cli, createStopContinueFixture } from '../helpers/stop-continue-fixture.js';

it('review F3: resume after a planner output limit keeps the signed-out tool out of its command', async () => {
  const fixture = createStopContinueFixture(undefined, { builtCli: true });
  try {
    vi.stubEnv('XDG_STATE_HOME', fixture.stateHome);
    const ref = { projectDir: fixture.projectDir, sessionId: 'planner-output-limit' };
    const issue = buildPlannerCallFailedRecoveryIssue({
      diagnosis: {
        failure: 'output-token-limit',
        message: 'Planning failed: output token limit reached',
      },
      phase: 'planning',
      runner: { kind: 'cli', tool: 'codex' },
      seatSwap: {
        seat: 'plan',
        currentTool: 'codex',
        detectedTools: [{ tool: 'claude-code', ready: false }],
      },
      createdAt: '2026-11-21T10:00:00Z',
    });
    saveState(ref, makeWorkflowState({ phase: 'planning', pendingRecovery: issue }));
    writeActive(ref);
    const result = await cli(fixture, ['resume', ref.sessionId], { json: true, timeoutMs: 60_000 });
    const record = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .find((row) => row.type === 'recovery_required');
    expect(record?.switchSeat.candidates).toEqual([
      { tool: 'claude-code', readiness: 'not-ready' },
    ]);
    expect(record.resumeCommand).not.toContain('--action switch-seat:claude-code');
  } finally {
    vi.unstubAllEnvs();
    cleanupTempDir(fixture.tmpDir);
  }
});
