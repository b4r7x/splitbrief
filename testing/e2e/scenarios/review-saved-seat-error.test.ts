import { expect, it } from 'vitest';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { writeActive } from '../../../src/core/sessions/active-pointer.js';
import { saveState } from '../../../src/core/state/persistence.js';
import { cli, createStopContinueFixture } from '../helpers/stop-continue-fixture.js';

it('review F8: resume --json includes the tool error from an older seat halt', async () => {
  const fixture = createStopContinueFixture(undefined, { builtCli: true });
  try {
    const ref = { projectDir: fixture.projectDir, sessionId: '2026-11-21-saved-halt' };
    const raw = 'Invalid API key · Please run /login';
    saveState(
      ref,
      makeWorkflowState({
        phase: 'implementing',
        pendingRecovery: makeRecoveryIssue({
          reason: 'runner-unauthenticated',
          message: 'Claude Code is signed out.',
          details: ['Claude Code reported: ' + raw, 'no fallback set'],
          facts: { tool: 'Claude Code' },
        }),
      }),
    );
    writeActive(ref);
    const result = await cli(fixture, ['resume', ref.sessionId], { json: true, timeoutMs: 60_000 });
    expect(result.stderr).toContain(raw);
    const halt = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .find((record) => record.type === 'recovery_required');
    expect(halt).toMatchObject({ providerMessage: raw });
  } finally {
    cleanupTempDir(fixture.tmpDir);
  }
});
