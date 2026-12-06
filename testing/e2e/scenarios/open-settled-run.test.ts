import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { createInitialState } from '../../../src/core/state/machine.js';
import { RUN_CREW } from '#testing/helpers/factories/workflow-state.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { seedReadyRun } from '../helpers/applying-run.js';
import { withBuiltCliTerminal } from '../helpers/built-cli-terminal.js';
import { cli, createStopContinueFixture, readState } from '../helpers/stop-continue-fixture.js';

it.each([
  ['continue', 'ready', 'Ready to apply'],
  ['resume', 'ready', 'Ready to apply'],
  ['continue', 'ended', 'Ended'],
  ['resume', 'discarded', 'Discarded'],
  ['resume', 'applied', 'Applied to your checkout'],
] as const)('%s opens a %s run for inspection', async (command, status, heading) => {
  const fixture = createStopContinueFixture(undefined, { builtCli: true });
  try {
    const { ref, statePath } = await seedReadyRun(fixture);
    if (status !== 'ready') {
      const state =
        status === 'ended'
          ? createInitialState('Inspect the closed run')
          : readState(fixture, ref.sessionId);
      saveState(ref, { ...state, ...RUN_CREW });
      const action = { ended: 'end-run', applied: 'apply', discarded: 'discard' }[status];
      const closed = await cli(fixture, ['continue', ref.sessionId, '--action', action]);
      expect(closed.exitCode, closed.stderr).toBe(0);
    }
    const before = readFileSync(statePath, 'utf8');
    await withBuiltCliTerminal(
      {
        viewport: { cols: 120, rows: 40 },
        requirement: 'required',
        argv: ['dist/cli.js', command, ref.sessionId, '--project', ref.projectDir],
        env: { ...safeChildEnvironment(fixture.tmpDir), XDG_STATE_HOME: fixture.stateHome },
      },
      async (_child, screen, _buffer, until) => {
        await until(
          () => {
            const frame = screen();
            expect(frame).toContain(heading);
            if (status === 'ready') {
              expect(frame).toMatch(/▌ Apply\s+write/u);
              expect(frame).toMatch(/Show diff\s+open/u);
              expect(frame).toMatch(/Discard\s+close/u);
            } else {
              expect(frame).toContain('Run closed');
            }
          },
          { timeout: 20_000 },
        );
      },
    );
    expect(readFileSync(statePath, 'utf8')).toBe(before);
  } finally {
    cleanupTempDir(fixture.tmpDir);
  }
});

it('continue --json exits 1 with the Apply and Discard commands for a ready run', async () => {
  const fixture = createStopContinueFixture(undefined, { builtCli: true });
  try {
    const { ref } = await seedReadyRun(fixture);
    const result = await cli(fixture, ['continue', ref.sessionId], {
      json: true,
      timeoutMs: 30_000,
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      `Apply with: splitbrief continue ${ref.sessionId} --action apply`,
    );
    expect(result.stderr).toContain(
      `Discard with: splitbrief continue ${ref.sessionId} --action discard`,
    );
  } finally {
    cleanupTempDir(fixture.tmpDir);
  }
});
