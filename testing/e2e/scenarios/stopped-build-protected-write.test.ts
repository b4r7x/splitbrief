import { withBuiltCliTerminal } from '../helpers/built-cli-terminal.js';
import { safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { captureWorkspaceSnapshot } from '../../../src/engine/orchestrator/isolation/entry-snapshot.js';
import { readCheckoutFingerprint } from '../../../src/engine/orchestrator/isolation/checkout-entries.js';
import {
  readWorkspaceRecordFile,
  writeRetainedWorkspace,
} from '../../../src/engine/orchestrator/isolation/retention.js';
import { clearPendingBuildWrites } from '../../../src/engine/orchestrator/task/gates/interrupted-write.js';
import { buildRetryExhaustedRecoveryIssue } from '../../../src/engine/orchestrator/recovery/builders/retry.js';
import { CONFIRM_PHRASE } from '../../../src/core/approval/types.js';
import { readEvidenceLedger } from '../../../src/core/evidence/ledger-storage.js';
import { WORKFLOW_CANCEL_REASON_USER } from '../../../src/engine/events/workflow-cancel.js';
import { planConfirmations } from '../../../src/engine/orchestrator/approval/confirm.js';
import { persistApprovalEvidence } from '../../../src/engine/orchestrator/evidence/decisions.js';
import { createRecoveryBus } from '../../../src/engine/orchestrator/recovery/bus.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { sessionDir } from '../../../src/core/paths.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import {
  cli,
  continueWithCorrection,
  createStopContinueFixture,
  endImplementerHold,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  readState,
  startAndSignal,
} from '../helpers/stop-continue-fixture.js';

function buildFixture(
  isolation: 'worktree' | 'staged-copy' | 'none' = 'worktree',
  protectedWrite?: string,
  writer: 'cut' | 'operator' | 'completed' = 'cut',
) {
  const fixture = createStopContinueFixture(
    (projectDir) => `
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
const first = ${JSON.stringify(join(projectDir, '..', 'first-build'))};
mkdirSync('src', { recursive: true });
if (!existsSync(first)) {
  writeFileSync(first, '');
  writeFileSync(${JSON.stringify(join(projectDir, '..', 'implementer-hold.pid'))}, String(process.pid));
  ${writer === 'cut' ? "writeFileSync('requirements.txt', 'unconfirmed');" : ''}

  writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
  const hold = setInterval(() => {
    if (existsSync(${JSON.stringify(join(projectDir, '..', 'release-implementer'))})) clearInterval(hold);
  }, 50);
} else {
  writeFileSync(${JSON.stringify(join(projectDir, '..', 'seen-ordinary'))}, String(existsSync(${JSON.stringify(MARKER_FILE)})));
  if (${writer === 'completed'} && readFileSync(first, 'utf8') === '') {
    writeFileSync('requirements.txt', 'unconfirmed');
    writeFileSync(first, 'completed');
  }
  writeFileSync(${JSON.stringify(join(projectDir, '..', 'seen-bytes'))}, existsSync('requirements.txt') ? readFileSync('requirements.txt') : '<absent>');
  writeFileSync(${JSON.stringify(join(projectDir, '..', 'seen'))}, String(existsSync('requirements.txt')));
  writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
  writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
}
`,
    { isolation, builtCli: true, protectedWrite },
  );
  onTestFinished(async () => {
    await endImplementerHold(fixture);
    cleanupTempDir(fixture.tmpDir);
  });
  return fixture;
}

it.each([
  ['SIGINT', 'end-run'],
  ['SIGKILL', 'end-run'],
  ['SIGKILL', 'continue'],
  ['SIGKILL', 'continue-older-run'],
] as const)('settles the protected write after %s before %s', async (signal, action) => {
  const fixture = buildFixture();
  const halted = await startAndSignal(fixture, signal, fixture.isolationTreesDir);
  expect(halted.exitCode).toBe(signal === 'SIGINT' ? 130 : null);
  if (action === 'continue-older-run') {
    rmSync(join(sessionDir(fixture.projectDir, halted.sessionId), 'build-write-approval.json'), {
      force: true,
    });
  }
  const resumed = await cli(fixture, [
    'continue',
    halted.sessionId,
    ...(action === 'end-run' ? ['--action', action] : []),
  ]);
  if (action !== 'end-run') {
    expect(resumed.exitCode).toBe(1);
    expect(resumed.stderr).toContain('requirements.txt');
    expect(resumed.stderr).toContain(`splitbrief continue ${halted.sessionId}`);
    expect(resumed.stderr).toContain('End run');
    expect(resumed.stderr).toContain('run.patch');
    expect(existsSync(join(fixture.tmpDir, 'seen'))).toBe(false);
    return;
  }
  expect(resumed.exitCode, resumed.stderr).toBe(0);
  const patch = readState(fixture, halted.sessionId).closed?.patch;
  if (!patch) throw new Error('End run did not save the ordinary edit');
  const diff = readFileSync(join(fixture.projectDir, patch), 'utf8');
  expect(diff).toContain(MARKER_FILE);
  expect(diff).not.toContain('requirements.txt');
});

it('keeps a later checkout edit and stops headless Continue while its protected change has no approval', async () => {
  const fixture = buildFixture('none');
  const halted = await startAndSignal(fixture, 'SIGKILL', fixture.projectDir);
  expect(halted.exitCode).toBeNull();
  const path = join(fixture.projectDir, 'requirements.txt');
  writeFileSync(path, 'operator edit after the crash');
  const resumed = await cli(fixture, ['continue', halted.sessionId]);
  expect(resumed.exitCode).toBe(1);
  expect(resumed.stderr).toContain('requirements.txt');
  expect(readFileSync(path, 'utf8')).toBe('operator edit after the crash');
  expect(existsSync(join(fixture.tmpDir, 'seen'))).toBe(false);
  rmSync(path);
  const repaired = await cli(fixture, ['continue', halted.sessionId]);
  expect(repaired.exitCode, repaired.stderr).toBe(0);
  expect(readFileSync(join(fixture.tmpDir, 'seen'), 'utf8')).toBe('false');
});

it('restores an unconfirmed checkout write on Stop and keeps ordinary work for Continue', async () => {
  const fixture = buildFixture('none');
  const halted = await startAndSignal(fixture, 'SIGINT', fixture.projectDir);
  expect(halted.exitCode).toBe(130);
  expect(existsSync(join(fixture.projectDir, 'requirements.txt'))).toBe(false);
  expect(readFileSync(fixture.markerPath, 'utf8')).toBe(MARKER_SOURCE);
  const resumed = await cli(fixture, ['continue', halted.sessionId]);
  expect(resumed.exitCode, resumed.stderr).toBe(0);
  expect(readFileSync(join(fixture.tmpDir, 'seen'), 'utf8')).toBe('false');
});

it.each(['staged-copy', 'none'] as const)(
  'ends a moved %s with a pending write gate',
  async (isolation) => {
    const target = buildFixture(isolation);
    const cut = await startAndSignal(target, 'SIGKILL', target.projectDir);
    expect(cut.exitCode).toBeNull();
    await endImplementerHold(target);
    const moved = { ...target, projectDir: join(target.tmpDir, 'moved-project') };
    renameSync(target.projectDir, moved.projectDir);
    const resume = await cli(moved, ['continue', cut.sessionId]);
    expect(resume.exitCode).toBe(1);
    expect(resume.stderr).toContain('Move the project back');
    const end = await cli(moved, ['continue', cut.sessionId, '--action', 'end-run']);
    expect(end.exitCode, end.stderr).toBe(0);
    const closed = readState(moved, cut.sessionId).closed;
    expect(closed).toBeDefined();
    if (isolation === 'staged-copy') {
      if (!closed?.patch) throw new Error('Missing patch');
      const diff = readFileSync(join(moved.projectDir, closed.patch), 'utf8');
      expect(diff).toContain(MARKER_FILE);
      expect(diff).not.toContain('requirements.txt');
    } else {
      expect(readFileSync(join(moved.projectDir, 'requirements.txt'), 'utf8')).toBe('unconfirmed');
      expect(end.stderr).toContain('requirements.txt');
    }
  },
);

it('preserves a protected operator edit made in the worktree after a crash', async () => {
  const target = buildFixture();
  const cut = await startAndSignal(target, 'SIGKILL', target.isolationTreesDir);
  await endImplementerHold(target);
  const workspace = readState(target, cut.sessionId).workspace;
  if (!workspace) throw new Error('Missing worktree');
  const path = join(workspace.path, 'yarn.lock');
  writeFileSync(path, 'operator bytes');
  const resumed = await cli(target, ['continue', cut.sessionId]);
  expect(readFileSync(path, 'utf8')).toBe('operator bytes');
  expect(resumed.stderr + resumed.stdout).toContain('yarn.lock');
  const end = await cli(target, ['continue', cut.sessionId, '--action', 'end-run']);
  expect(end.exitCode, end.stderr).toBe(0);
  const closed = readState(target, cut.sessionId).closed;
  if (!closed?.patch) throw new Error('Missing ordinary work');
  const diff = readFileSync(join(target.projectDir, closed.patch), 'utf8');
  expect(diff).toContain(MARKER_FILE);
  expect(diff).not.toMatch(/requirements\.txt|yarn\.lock/);
  const booked = readEvidenceLedger({
    projectDir: target.projectDir,
    sessionId: cut.sessionId,
  })?.tasks.flatMap((task) => task.changedFiles);
  expect(booked).toBeDefined();
  expect(booked).not.toContain('yarn.lock');
  expect(booked).not.toContain('requirements.txt');
});

async function cutWriter(writer: 'operator' | 'completed', declared = true) {
  const fixture = buildFixture('worktree', declared ? 'requirements.txt' : undefined, writer);
  const cut = await startAndSignal(fixture, 'SIGKILL', fixture.isolationTreesDir);
  expect(cut.exitCode).toBeNull();
  await endImplementerHold(fixture);
  const ref = { projectDir: fixture.projectDir, sessionId: cut.sessionId };
  const state = readState(fixture, cut.sessionId);
  if (!state.workspace) throw new Error('Missing worktree');
  const dir = state.workspace.path;
  expect(existsSync(join(dir, 'requirements.txt'))).toBe(false);
  return { fixture, ref, dir, state };
}

function backupContents(ref: { projectDir: string; sessionId: string }, file: string) {
  const root = join(sessionDir(ref.projectDir, ref.sessionId), 'reverted');
  return readdirSync(root).flatMap((stamp) => {
    const path = join(root, stamp, file);
    return existsSync(path) ? [readFileSync(path, 'utf8')] : [];
  });
}

it.each(['matched', 'edited', 'legacy'] as const)(
  'checks a %s completed writer before restarting BUILD',
  async (version) => {
    const { fixture, dir, ref } = await cutWriter('completed');
    const prompts: string[] = [];
    await continueWithCorrection(fixture, ref.sessionId, '', {
      onTieredApproval: async (request) => {
        prompts.push(request.actionDescription);
        return { decision: 'deny', reason: WORKFLOW_CANCEL_REASON_USER };
      },
    });
    expect(prompts).toEqual(['write requirements.txt']);
    const path = join(dir, 'requirements.txt');
    expect(readFileSync(path, 'utf8')).toBe('unconfirmed');
    if (version === 'edited') writeFileSync(path, 'operator after park');
    if (version === 'legacy') {
      const recordPath = join(sessionDir(ref.projectDir, ref.sessionId), 'retained-workspace.json');
      const record = JSON.parse(readFileSync(recordPath, 'utf8'));
      delete record.snapshot.protectedEntries;
      writeFileSync(recordPath, JSON.stringify(record));
    }
    const resumed = await cli(fixture, ['continue', ref.sessionId]);
    if (version !== 'matched') {
      expect(resumed.exitCode, resumed.stderr).toBe(1);
      expect(resumed.stderr).toContain('requirements.txt');
      expect(readFileSync(path, 'utf8')).toBe(
        version === 'edited' ? 'operator after park' : 'unconfirmed',
      );
    } else {
      expect(resumed.exitCode, resumed.stderr).toBe(0);
      expect(readFileSync(join(fixture.tmpDir, 'seen-bytes'), 'utf8')).toBe('<absent>');
      expect(backupContents(ref, 'requirements.txt')).toContain('unconfirmed');
    }
  },
);

it('excludes an operator-only crash edit despite a plan receipt for its declared path', async () => {
  const { fixture, dir, ref, state } = await cutWriter('operator');
  writeFileSync(join(dir, 'requirements.txt'), 'operator after crash');
  persistApprovalEvidence({
    wctx: { ...ref, bus: createRecoveryBus(ref) },
    state,
    decision: { allow: true, confirmApprovals: planConfirmations(state.tasks, ref.projectDir) },
  });
  const end = await cli(fixture, ['continue', ref.sessionId, '--action', 'end-run']);
  expect(end.exitCode, end.stderr).toBe(0);
  const patch = readState(fixture, ref.sessionId).closed?.patch;
  if (!patch) throw new Error('Missing ordinary work');
  const diff = readFileSync(join(ref.projectDir, patch), 'utf8');
  expect(diff).toContain(MARKER_FILE);
  expect(diff).not.toContain('requirements.txt');
  expect(backupContents(ref, 'requirements.txt')).toContain('operator after crash');
});

it.each(['end', 'edited', 'restart'] as const)(
  'recovers a partial Keep before %s',
  async (action) => {
    const { fixture, dir, ref } = await cutWriter('operator', action === 'restart');
    const manifest = join(dir, 'requirements.txt');
    writeFileSync(manifest, 'kept bytes');
    writeFileSync(join(dir, 'yarn.lock'), 'unresolved bytes');
    const prompts: string[] = [];
    const answer = (keep: boolean) =>
      continueWithCorrection(fixture, ref.sessionId, '', {
        onTieredApproval: async (request) => {
          const file = request.actionDescription.includes('requirements.txt')
            ? 'requirements.txt'
            : 'yarn.lock';
          prompts.push(file);
          if (keep && file === 'requirements.txt')
            return { decision: 'confirm', phrase: CONFIRM_PHRASE, reason: 'keep this version' };
          return { decision: 'deny', reason: WORKFLOW_CANCEL_REASON_USER };
        },
      });
    await answer(true);
    expect(prompts).toEqual(['requirements.txt', 'yarn.lock']);
    expect(readEvidenceLedger(ref)?.approvals).toContainEqual(
      expect.objectContaining({
        actionDescription: 'write requirements.txt',
        reason: 'keep this version',
      }),
    );
    if (action === 'edited') writeFileSync(manifest, 'new bytes');
    const hold = await cli(fixture, ['continue', ref.sessionId]);
    expect(hold.exitCode).toBe(1);
    expect(hold.stderr).toContain('yarn.lock');
    if (action === 'edited') expect(hold.stderr).toContain('requirements.txt');
    else expect(hold.stderr).not.toContain('requirements.txt');
    prompts.length = 0;
    if (action === 'restart') {
      await continueWithCorrection(fixture, ref.sessionId, '', {
        onTieredApproval: async (request) => {
          prompts.push(request.actionDescription);
          return { decision: 'deny', reason: 'user_denied' };
        },
      });
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain('yarn.lock');
      expect(backupContents(ref, 'yarn.lock')).toContain('unresolved bytes');
      expect(readFileSync(join(fixture.tmpDir, 'seen-bytes'), 'utf8')).toBe('kept bytes');
      return;
    }
    await answer(false);
    expect(prompts[0]).toBe(action === 'edited' ? 'requirements.txt' : 'yarn.lock');
    if (action === 'end') expect(prompts).toEqual(['yarn.lock']);
    const end = await cli(fixture, ['continue', ref.sessionId, '--action', 'end-run']);
    expect(end.exitCode, end.stderr).toBe(0);
    const patch = readState(fixture, ref.sessionId).closed?.patch;
    if (!patch) throw new Error('Missing ordinary work');
    const diff = readFileSync(join(ref.projectDir, patch), 'utf8');
    const booked = readEvidenceLedger(ref)?.tasks.flatMap((task) => task.changedFiles);
    expect(diff).toContain(MARKER_FILE);
    expect(booked).toContain(MARKER_FILE);
    expect(diff).not.toContain('yarn.lock');
    expect(booked).not.toContain('yarn.lock');
    expect(backupContents(ref, 'yarn.lock')).toContain('unresolved bytes');
    if (action === 'end') {
      expect(diff).toContain('kept bytes');
      expect(booked).toContain('requirements.txt');
    } else {
      expect(diff).not.toContain('requirements.txt');
      expect(booked).not.toContain('requirements.txt');
      expect(backupContents(ref, 'requirements.txt')).toContain('new bytes');
    }
  },
);

it.each(['keep', 'put back'] as const)(
  'lets the operator %s a protected file with no writer after a crash',
  async (choice) => {
    const fixture = buildFixture();
    const cut = await startAndSignal(fixture, 'SIGKILL', fixture.isolationTreesDir);
    expect(cut.exitCode).toBeNull();
    await endImplementerHold(fixture);
    const ref = { projectDir: fixture.projectDir, sessionId: cut.sessionId };
    const prompts: string[] = [];
    await continueWithCorrection(fixture, cut.sessionId, '', {
      onTieredApproval: async (request) => {
        prompts.push(request.actionDescription);
        return choice === 'keep'
          ? { decision: 'confirm', phrase: CONFIRM_PHRASE, reason: 'keep my changes' }
          : { decision: 'deny', reason: 'user_denied' };
      },
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('requirements.txt');
    expect(prompts[0]).toContain('could not tell who wrote');
    expect(readFileSync(join(fixture.tmpDir, 'seen'), 'utf8')).toBe(String(choice === 'keep'));
    if (choice === 'keep') {
      expect(readEvidenceLedger(ref)?.approvals).toContainEqual(
        expect.objectContaining({
          actionDescription: 'write requirements.txt',
          reason: 'keep my changes',
        }),
      );
    } else {
      const backupRoot = join(sessionDir(ref.projectDir, ref.sessionId), 'reverted');
      const stamp = readdirSync(backupRoot).find((dir) =>
        existsSync(join(backupRoot, dir, 'requirements.txt')),
      );
      if (!stamp) throw new Error('Missing backup of requirements.txt');
      expect(readFileSync(join(backupRoot, stamp, 'requirements.txt'), 'utf8')).toBe('unconfirmed');
      const { events } = await readRunEvents(ref);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'warning',
          message: expect.stringMatching(new RegExp('requirements\\.txt.*reverted/' + stamp)),
        }),
      );
    }
  },
);

// Recreate the saved boundary between an approved BUILD and the next workflow step.
async function recordedBuild() {
  const cut = await cutWriter('operator');
  const { dir, ref, state } = cut;
  const record = await readWorkspaceRecordFile(ref);
  const start = state.changedFilesBaseline?.activeTaskSnapshot;
  if (!record || !start) throw new Error('Missing isolated snapshots');
  const file = 'requirements.txt';
  const manifest = join(dir, file);
  writeFileSync(manifest, 'BUILD version');
  const fingerprint = await readCheckoutFingerprint(dir, file);
  if (!fingerprint) throw new Error('Missing writer fingerprint');
  record.snapshot.protectedEntries = { [file]: { source: 'writer', fingerprint } };
  start.restoreFiles = [file, MARKER_FILE];
  await writeRetainedWorkspace(ref, record);
  saveState(ref, state);
  await clearPendingBuildWrites(ref);
  return { ...cut, file, manifest, record, start };
}

it.each(['settled', 'missing marker', 'inherited'] as const)(
  'checks a %s recorded write before the next BUILD',
  async (boundary) => {
    const { fixture, ref, dir, file, manifest, record } = await recordedBuild();
    if (boundary === 'missing marker') {
      rmSync(join(sessionDir(ref.projectDir, ref.sessionId), 'build-write-approval.json'));
    }
    if (boundary === 'inherited') {
      // The later attempt made no write. Only the task record names this file.
      record.snapshot = await captureWorkspaceSnapshot(dir, ref);
      await writeRetainedWorkspace(ref, record);
    } else {
      writeFileSync(manifest, 'operator after approval');
    }
    writeFileSync(join(dir, 'yarn.lock'), 'unrelated operator edit');
    const hold = await cli(fixture, ['continue', ref.sessionId]);
    expect(hold.exitCode, hold.stderr).toBe(1);
    expect(hold.stderr).toContain(file);
    expect(hold.stderr).not.toContain('yarn.lock');
    expect(existsSync(join(fixture.tmpDir, 'seen-bytes'))).toBe(false);
    const prompts: string[] = [];
    await continueWithCorrection(fixture, ref.sessionId, '', {
      onTieredApproval: async (request) => {
        prompts.push(request.actionDescription);
        return boundary !== 'inherited'
          ? { decision: 'confirm', phrase: CONFIRM_PHRASE, reason: 'keep edit' }
          : { decision: 'deny', reason: 'user_denied' };
      },
    });
    expect(prompts.filter((prompt) => prompt.includes('could not tell who wrote'))).toEqual([
      expect.stringContaining(file),
    ]);
    expect(readFileSync(join(fixture.tmpDir, 'seen-bytes'), 'utf8')).toBe(
      boundary !== 'inherited' ? 'operator after approval' : 'BUILD version',
    );
    expect(readFileSync(join(fixture.tmpDir, 'seen-ordinary'), 'utf8')).toBe('false');
    if (boundary === 'inherited') expect(backupContents(ref, file)).toContain('BUILD version');
  },
);

it.each(['in progress', 'finished'] as const)(
  'checks a recorded write on End run with the brief %s',
  async (status) => {
    const { fixture, ref, file, manifest, state } = await recordedBuild();
    if (status === 'finished') {
      rmSync(join(sessionDir(ref.projectDir, ref.sessionId), 'build-write-approval.json'));
      saveState(ref, {
        ...state,
        tasks: state.tasks.map((task) => ({ ...task, status: 'done' })),
        changedFilesBaseline: undefined,
      });
    }
    writeFileSync(manifest, 'operator after approval');
    const end = await cli(fixture, ['continue', ref.sessionId, '--action', 'end-run']);
    expect(end.exitCode, end.stderr).toBe(0);
    const patch = readState(fixture, ref.sessionId).closed?.patch;
    if (!patch) throw new Error('Missing ordinary work');
    const diff = readFileSync(join(ref.projectDir, patch), 'utf8');
    expect(diff).toContain(MARKER_FILE);
    expect(diff).not.toContain(file);
    expect(backupContents(ref, file)).toContain('operator after approval');
    if (status === 'in progress') {
      const booked = readEvidenceLedger(ref)?.tasks.flatMap((task) => task.changedFiles);
      expect(booked).toContain(MARKER_FILE);
      expect(booked).not.toContain(file);
    }
  },
);

it.each(['saved Keep', 'terminal Keep'] as const)(
  'checks recorded writes before Skip with a %s',
  async (choice) => {
    const { fixture, state, ref, dir, file, manifest, record, start } = await recordedBuild();
    const task = state.tasks[state.currentTaskIndex];
    if (!task) throw new Error('Missing brief');
    const issue = buildRetryExhaustedRecoveryIssue({
      id: 'halt',
      task,
      phase: 'implementing',
      attempts: 2,
      allowRetryOverride: true,
      createdAt: '2026-10-11T00:00:00.000Z',
    });
    saveState(ref, {
      ...state,
      pendingRecovery: issue,
      lineages: {
        ...state.lineages,
        [task.id]: {
          attempts: 2,
          dispatchedRevision: {},
          consultRecords: [],
          replacedParents: [],
          replacedStarts: [{ snapshot: start, doneAtStart: [] }],
        },
      },
    });
    writeFileSync(manifest, 'operator after approval');
    const skip = () => cli(fixture, ['continue', ref.sessionId, '--action', 'skip']);
    if (choice === 'terminal Keep') {
      await withBuiltCliTerminal(
        {
          argv: [
            'dist/cli.js',
            'continue',
            ref.sessionId,
            '--action',
            'skip',
            '--project',
            ref.projectDir,
            '--allow-repo-runners',
          ],
          env: { ...safeChildEnvironment(fixture.tmpDir), XDG_STATE_HOME: fixture.stateHome },
          viewport: { cols: 120, rows: 24 },
          requirement: 'required',
        },
        async (child, screen, _buffer, until) => {
          await until(() => expect(screen()).toContain('I confirm'), { timeout: 15_000 });
          expect(screen()).toContain(file);
          expect(screen().replaceAll('\n', '')).toContain(
            "Deny to back it up and undo the skipped brief's changes.",
          );
          child.write(CONFIRM_PHRASE + '\r');
          await until(() => expect(screen()).toContain('closed.'), { timeout: 15_000 });
        },
      );
    } else {
      const before = readEvidenceLedger(ref);
      const hold = await skip();
      expect(hold.exitCode, hold.stderr).toBe(1);
      expect(hold.stderr).toContain(file);
      expect(readState(fixture, ref.sessionId).pendingRecovery).toEqual(issue);
      expect(readEvidenceLedger(ref)).toEqual(before);
      expect(readFileSync(manifest, 'utf8')).toBe('operator after approval');
      expect(existsSync(join(dir, MARKER_FILE))).toBe(true);
      // A prior interrupted recovery saved Keep before the operator selected Skip.
      const fingerprint = await readCheckoutFingerprint(dir, file);
      if (!fingerprint) throw new Error('Missing kept version');
      record.snapshot.protectedEntries = { [file]: { source: 'keep', fingerprint } };
      await writeRetainedWorkspace(ref, record);
      const skipped = await skip();
      expect(skipped.exitCode, skipped.stderr).toBe(0);
    }
    const closed = readState(fixture, ref.sessionId);
    expect(closed.tasks[0]?.status).toBe('skipped');
    if (!closed.closed?.patch) throw new Error('Missing kept file');
    const diff = readFileSync(join(ref.projectDir, closed.closed.patch), 'utf8');
    expect(diff).toContain('operator after approval');
    expect(diff).not.toContain(MARKER_FILE);
  },
);
it('refuses an isolated workspace with a checkout marker and no attempt record', async () => {
  const { fixture, ref, state } = await cutWriter('operator');
  const root = sessionDir(ref.projectDir, ref.sessionId);
  writeFileSync(
    join(root, 'build-write-approval.json'),
    JSON.stringify(state.changedFilesBaseline?.activeTaskSnapshot),
  );
  writeFileSync(join(root, 'retained-workspace.json'), 'null');
  const end = await cli(fixture, ['continue', ref.sessionId, '--action', 'end-run']);
  expect(end.exitCode, end.stderr).toBe(1);
  expect(end.stderr).toContain('could not be verified');
  expect(readState(fixture, ref.sessionId).closed).toBeUndefined();
});
