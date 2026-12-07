import { execFileSync } from 'node:child_process';
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { sessionDir } from '../../../src/core/paths.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { deriveRunStatus } from '../../../src/core/sessions/run/status.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { flushEffects } from '#testing/helpers/ink.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { openHaltedRun, settleOpenedRuns } from '../helpers/halted-run-screen.js';
import {
  cli,
  createStopContinueFixture,
  ESCAPED_BRANCH,
  escapingImplementerScript,
  GREET_FILE,
  GREET_SOURCE,
  readState,
  MARKER_FILE,
  MARKER_SOURCE,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

let fixture: StopContinueFixture | undefined;

const DoctorRecordSchema = z.object({
  type: z.literal('readiness_report'),
  report: z.object({
    checks: z.array(
      z.object({
        id: z.string(),
        severity: z.string(),
        remediation: z.string().nullable(),
      }),
    ),
  }),
});

afterEach(() => {
  if (fixture !== undefined) cleanupTempDir(fixture.tmpDir);
  fixture = undefined;
});

describe('e2e: a checkout whose git state changes during an in-place implementer call', () => {
  it('halts with the evidence, puts the attempt back and retries to a close in the checkout', async () => {
    fixture = createStopContinueFixture(escapingImplementerScript, { isolation: 'none' });
    const userFile = join(fixture.projectDir, 'init.txt');
    const untrackedFile = join(fixture.projectDir, 'scratch.txt');
    writeFileSync(userFile, 'my uncommitted edit\n');
    writeFileSync(untrackedFile, 'my untracked work\n');
    const timestamp = new Date('2020-01-01T00:00:00Z');
    for (const file of [userFile, untrackedFile]) utimesSync(file, timestamp, timestamp);
    const userStat = statSync(userFile, { bigint: true });
    const untrackedStat = statSync(untrackedFile, { bigint: true });
    const doctor = await cli(fixture, ['doctor'], { json: true, timeoutMs: 30_000 });
    expect(doctor.stdout, doctor.stderr).not.toBe('');
    const readiness = DoctorRecordSchema.parse(JSON.parse(doctor.stdout.trim()));
    const warning = readiness.report.checks.find((check) => check.id === 'repo.dirty-worktree');
    expect(warning?.severity).toBe('warning');
    expect(warning?.remediation).toContain(
      "the run's reverted/ folder, under .splitbrief/sessions/",
    );

    const halted = await cli(fixture, ['start', 'smoke']);

    expect(halted.exitCode).toBe(1);
    const sessionId = readActive(fixture.projectDir);
    if (sessionId === null) throw new Error(`the halted run left no session: ${halted.stderr}`);
    expect(halted.stderr).toContain(
      `Needs you (checkout-changed): Repository changed under T001 · branch ${ESCAPED_BRANCH}`,
    );
    expect(halted.stderr).toContain(
      `Continue with: splitbrief continue ${sessionId} --project ${fixture.projectDir} --action retry`,
    );
    expect(halted.stdout).not.toContain('task T001: done');
    expect(
      execFileSync('git', ['branch', '--list', ESCAPED_BRANCH], {
        cwd: fixture.projectDir,
        encoding: 'utf8',
      }).trim(),
    ).toBe(ESCAPED_BRANCH);

    const haltedState = readState(fixture, sessionId);
    expect(haltedState.pendingRecovery?.reason).toBe('checkout-changed');

    expect(existsSync(fixture.markerPath)).toBe(false);
    expect(existsSync(fixture.greetPath)).toBe(false);
    const reverted = join(sessionDir(fixture.projectDir, sessionId), 'reverted');
    const [stamp, ...otherStamps] = readdirSync(reverted);
    expect(otherStamps).toEqual([]);
    if (stamp === undefined) throw new Error('the halt saved nothing under reverted/');
    expect(readFileSync(join(reverted, stamp, MARKER_FILE), 'utf-8')).toBe(MARKER_SOURCE);
    expect(readFileSync(join(reverted, stamp, GREET_FILE), 'utf-8')).toBe(GREET_SOURCE);
    expect(readFileSync(userFile, 'utf8')).toBe('my uncommitted edit\n');
    expect(readFileSync(untrackedFile, 'utf8')).toBe('my untracked work\n');
    expect(statSync(userFile, { bigint: true }).mtimeNs).toBe(userStat.mtimeNs);
    expect(statSync(untrackedFile, { bigint: true }).mtimeNs).toBe(untrackedStat.mtimeNs);
    expect(existsSync(join(reverted, stamp, 'init.txt'))).toBe(false);
    expect(existsSync(join(reverted, stamp, 'scratch.txt'))).toBe(false);

    const opened = await openHaltedRun(fixture, { heading: 'Needs you' });
    terminalSizeStore.__testReset({ cols: 80, rows: 17, isSmall: true });
    await flushEffects();
    expect(stripAnsiStyles(opened.screen.lastFrame())).toMatch(/… saved folder/);
    terminalSizeStore.__testReset({ cols: 60, rows: 17, isSmall: true });
    await flushEffects();
    expect(stripAnsiStyles(opened.screen.lastFrame())).toMatch(/… saved folder/);
    opened.screen.unmount();
    await settleOpenedRuns();

    const continued = await cli(fixture, ['continue', sessionId, '--action', 'retry']);

    expect(continued.exitCode, continued.stderr).toBe(0);
    expect(continued.stdout).toContain('task T001: done');

    const finalState = readState(fixture, sessionId);
    expect(finalState.applied).toBeUndefined();
    expect(
      deriveRunStatus({ reviewNone: false, state: finalState, liveness: 'not-alive' }),
    ).toEqual({
      kind: 'closed',
      as: 'complete',
    });
    expect(existsSync(join(sessionDir(fixture.projectDir, sessionId), 'run.patch'))).toBe(false);
    expect(readFileSync(fixture.greetPath, 'utf-8')).toBe(GREET_SOURCE);
  });
});
