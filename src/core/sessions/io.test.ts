import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  mkdirSync,
  writeFileSync,
  statSync,
  existsSync,
  rmSync,
  renameSync,
  readFileSync,
  utimesSync,
} from 'node:fs';
import { join } from 'node:path';
import { listSessions, saveSummary, readSession } from './io.js';
import { SPLITBRIEF_DIR, SESSIONS_DIR, LOCKFILE, sessionDir } from '../paths.js';
import { HEARTBEAT_STALENESS_MS } from './lock/status.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { enableDebugLog, loggedDiagnostics } from '#testing/helpers/debug-log.js';
import { makeSession } from '#testing/helpers/factories/session.js';
import { makeSummary } from '#testing/helpers/factories/summary.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { makeSessionLockfile } from '#testing/helpers/factories/session-lockfile.js';
import { writeConfigYamlText } from '#testing/helpers/config-io.js';
import { taskId } from '../schemas/task.js';
import { resetLoggerForTests } from '../../lib/logger.js';

let tmp: string;

afterEach(() => {
  vi.useRealTimers();
  resetLoggerForTests();
  if (tmp) cleanupTempDir(tmp);
});

import type { Session } from '../schemas/session.js';

function writeSessionSubdir(projectDir: string, sessionId: string, session: Session): void {
  const subdir = join(projectDir, SPLITBRIEF_DIR, SESSIONS_DIR, sessionId);
  mkdirSync(subdir, { recursive: true });
  writeFileSync(join(subdir, 'summary.json'), JSON.stringify(session));
}

describe('listSessions', () => {
  it('returns empty array when sessions directory does not exist', () => {
    tmp = createTempDir('sessions-io-test');
    expect(listSessions(join(tmp, 'does-not-exist'))).toEqual([]);
  });

  it('returns empty array when sessions directory is empty', () => {
    tmp = createTempDir('sessions-io-test');
    const sessionsRoot = join(tmp, SPLITBRIEF_DIR, SESSIONS_DIR);
    mkdirSync(sessionsRoot, { recursive: true });
    expect(listSessions(tmp)).toEqual([]);
  });

  it('parses summary.json files from subdirectories', () => {
    tmp = createTempDir('sessions-io-test');
    writeSessionSubdir(
      tmp,
      '2024-01-01-auth',
      makeSession({ id: '2024-01-01-auth', feature: 'auth' }),
    );

    const sessions = listSessions(tmp);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.id).toBe('2024-01-01-auth');
    expect(sessions[0]?.feature).toBe('auth');
  });

  it('uses the directory id when summary payload id differs', () => {
    tmp = createTempDir('sessions-io-test');
    writeSessionSubdir(
      tmp,
      '2024-01-01-real',
      makeSession({ id: '2024-01-01-other', feature: 'auth' }),
    );

    const sessions = listSessions(tmp);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.id).toBe('2024-01-01-real');
    expect(sessions[0]?.feature).toBe('auth');
  });

  it('skips session directories with invalid ids', () => {
    tmp = createTempDir('sessions-io-test');
    writeSessionSubdir(tmp, '.invalid', makeSession({ id: '.invalid', startedAt: 3000 }));
    writeSessionSubdir(tmp, '2024-01-02-good', makeSession({ id: '2024-01-02-good' }));

    const sessions = listSessions(tmp);
    expect(sessions.map((s) => s.id)).toEqual(['2024-01-02-good']);
  });

  it('warns once about a folder with an invalid name, and again when it comes back', () => {
    tmp = createTempDir('sessions-io-test');
    enableDebugLog(tmp);
    mkdirSync(join(tmp, SPLITBRIEF_DIR, SESSIONS_DIR, 'old runs'), { recursive: true });
    listSessions(tmp);
    listSessions(tmp);
    expect(loggedDiagnostics(tmp)).toEqual([
      "Skipping session directory 'old runs': invalid session id",
    ]);

    rmSync(join(tmp, SPLITBRIEF_DIR, SESSIONS_DIR, 'old runs'), { recursive: true });
    listSessions(tmp);
    mkdirSync(join(tmp, SPLITBRIEF_DIR, SESSIONS_DIR, 'old runs'));
    listSessions(tmp);
    expect(loggedDiagnostics(tmp)).toHaveLength(2);
  });

  it('warns again about a folder with an invalid name once the sessions folder was made again', () => {
    tmp = createTempDir('sessions-io-test');
    enableDebugLog(tmp);
    const root = join(tmp, SPLITBRIEF_DIR, SESSIONS_DIR);
    mkdirSync(join(root, 'old runs'), { recursive: true });
    listSessions(tmp);
    rmSync(root, { recursive: true });
    listSessions(tmp);
    mkdirSync(join(root, 'old runs'), { recursive: true });
    listSessions(tmp);
    expect(loggedDiagnostics(tmp)).toHaveLength(2);
  });

  it('sorts sessions by startedAt descending', () => {
    tmp = createTempDir('sessions-io-test');
    writeSessionSubdir(
      tmp,
      '2024-01-01-old',
      makeSession({ id: '2024-01-01-old', startedAt: 1000 }),
    );
    writeSessionSubdir(
      tmp,
      '2024-01-02-mid',
      makeSession({ id: '2024-01-02-mid', startedAt: 2000 }),
    );
    writeSessionSubdir(
      tmp,
      '2024-01-03-new',
      makeSession({ id: '2024-01-03-new', startedAt: 3000 }),
    );

    const sessions = listSessions(tmp);
    expect(sessions.map((s) => s.id)).toEqual([
      '2024-01-03-new',
      '2024-01-02-mid',
      '2024-01-01-old',
    ]);
  });

  it('lists a run while config.yaml does not load', () => {
    tmp = createTempDir('sessions-io-test');
    writeSessionSubdir(tmp, 'run-1', makeSession({ id: 'run-1', feature: 'kept run' }));
    writeConfigYamlText(tmp, 'version: 99\n');

    expect(listSessions(tmp).map((session) => session.feature)).toEqual(['kept run']);
  });

  it('returns every stored session newest first', () => {
    tmp = createTempDir('sessions-io-test');
    for (let i = 0; i < 35; i++) {
      const id = `2024-01-01-sess-${i}`;
      writeSessionSubdir(tmp, id, makeSession({ id, startedAt: i * 1000 }));
    }

    const sessions = listSessions(tmp);

    expect(sessions).toHaveLength(35);
    expect(sessions[0]?.startedAt).toBe(34000);
    expect(sessions[34]?.startedAt).toBe(0);
    expect(sessions.map((s) => s.id)).toEqual(
      Array.from({ length: 35 }, (_, i) => `2024-01-01-sess-${34 - i}`),
    );
  });

  it('skips subdirectories with neither summary.json nor a recoverable state.json', () => {
    tmp = createTempDir('sessions-io-test');
    const emptySubdir = join(tmp, SPLITBRIEF_DIR, SESSIONS_DIR, '2024-01-01-empty');
    mkdirSync(emptySubdir, { recursive: true });
    writeSessionSubdir(tmp, '2024-01-02-good', makeSession({ id: '2024-01-02-good' }));

    const sessions = listSessions(tmp);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.id).toBe('2024-01-02-good');
  });

  it('skips sessions with malformed summary.json and returns only the valid ones', () => {
    tmp = createTempDir('sessions-io-test');
    const badDir = join(tmp, SPLITBRIEF_DIR, SESSIONS_DIR, '2024-01-01-bad');
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, 'summary.json'), '{not valid json!!!');
    writeSessionSubdir(tmp, '2024-01-02-good', makeSession({ id: '2024-01-02-good' }));

    const sessions = listSessions(tmp);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.id).toBe('2024-01-02-good');
  });

  it('skips valid JSON with invalid schema', () => {
    tmp = createTempDir('sessions-io-test');
    const badDir = join(tmp, SPLITBRIEF_DIR, SESSIONS_DIR, '2024-01-01-bad');
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, 'summary.json'), JSON.stringify({ id: 'x' }));
    writeSessionSubdir(tmp, '2024-01-02-good', makeSession({ id: '2024-01-02-good' }));

    const sessions = listSessions(tmp);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.id).toBe('2024-01-02-good');
  });

  it('ignores non-directory entries', () => {
    tmp = createTempDir('sessions-io-test');
    const sessionsRoot = join(tmp, SPLITBRIEF_DIR, SESSIONS_DIR);
    mkdirSync(sessionsRoot, { recursive: true });
    writeFileSync(join(sessionsRoot, 'notes.txt'), 'not a session');
    writeSessionSubdir(tmp, '2024-01-01-valid', makeSession({ id: '2024-01-01-valid' }));

    const sessions = listSessions(tmp);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.id).toBe('2024-01-01-valid');
  });
});

describe('saveSummary', () => {
  it('creates the session directory and writes summary.json', () => {
    tmp = createTempDir('sessions-io-test');
    const session = makeSession({ id: '2024-01-01-save-1' });
    saveSummary({ projectDir: tmp, sessionId: '2024-01-01-save-1' }, session);
    const path = join(tmp, SPLITBRIEF_DIR, SESSIONS_DIR, '2024-01-01-save-1', 'summary.json');
    expect(existsSync(join(tmp, SPLITBRIEF_DIR, SESSIONS_DIR, '2024-01-01-save-1'))).toBe(true);
    expect(readSession({ projectDir: tmp, sessionId: '2024-01-01-save-1' })).toEqual(session);
    const stats = statSync(path);
    expect(stats.mode & 0o777).toBe(0o600);
  });

  it('validates session data and throws on invalid', () => {
    tmp = createTempDir('sessions-io-test');
    const invalid = { id: 'bad', feature: 123 };
    expect(() => saveSummary({ projectDir: tmp, sessionId: 'bad' }, invalid as never)).toThrow(
      'Invalid session data',
    );
  });

  it('rejects mismatched path id and summary payload id', () => {
    tmp = createTempDir('sessions-io-test');
    const session = makeSession({ id: '2024-01-01-real' });
    expect(() => saveSummary({ projectDir: tmp, sessionId: '2024-01-01-other' }, session)).toThrow(
      "Cannot save session summary for '2024-01-01-other'",
    );
    expect(existsSync(join(tmp, SPLITBRIEF_DIR, SESSIONS_DIR, '2024-01-01-other'))).toBe(false);
  });

  it('rejects invalid session ids', () => {
    tmp = createTempDir('sessions-io-test');
    const session = makeSession({ id: '../outside' });
    expect(() => saveSummary({ projectDir: tmp, sessionId: '../outside' }, session)).toThrow(
      'Invalid session id',
    );
  });

  it('round-trips through listSessions with complete session and taskBreakdown rows', () => {
    tmp = createTempDir('sessions-io-test');
    const id = '2024-01-01-breakdown';
    const firstRow = {
      taskId: taskId('T001'),
      taskTitle: 'first task',
      method: 'local' as const,
      implementerTokens: 500_000,
      escalationTokens: 0,
      retryCount: 0,
      tool: 'custom-endpoint',
      model: 'acme/reasoner-1',
    };
    const secondRow = {
      taskId: taskId('T002'),
      taskTitle: 'second task',
      method: 'local' as const,
      implementerTokens: 300_000,
      escalationTokens: 0,
      retryCount: 0,
      tool: 'custom-endpoint',
      model: 'acme/reasoner-1',
    };

    const session = makeSession({
      id,
      feature: 'roundtrip',
      startedAt: 5000,
      status: 'complete',
      summary: makeSummary({ taskBreakdown: [firstRow, secondRow] }),
    });
    saveSummary({ projectDir: tmp, sessionId: id }, session);

    const sessions = listSessions(tmp);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.id).toBe(id);
    expect(sessions[0]?.feature).toBe('roundtrip');
    const breakdown = sessions[0]?.summary?.taskBreakdown ?? [];
    expect(breakdown.map((row) => row.taskId)).toEqual([taskId('T001'), taskId('T002')]);
    expect(breakdown.find((row) => row.taskId === taskId('T001'))).toMatchObject({
      tool: 'custom-endpoint',
    });
  });
});

describe('readSession', () => {
  it('loads the seat and brief history from a summary with accounting fields', () => {
    tmp = createTempDir('sessions-io-test');
    const sessionId = '2024-01-01-accounting';
    const session = makeSession({ id: sessionId, feature: 'old run' });
    const brief = {
      taskId: taskId('T001'),
      taskTitle: 'Write a greeting',
      method: 'local',
      retryCount: 1,
      tool: 'codex',
      kind: 'cli',
      model: 'gpt-5',
    } as const;
    const stored = {
      ...session,
      status: 'complete' as const,
      summary: {
        ...makeSummary({ plannerTool: 'claude-code', plannerKind: 'cli' }),
        tokenUsage: {
          plannerInput: 120,
          plannerOutput: 30,
          implementerInput: 40,
          implementerOutput: 10,
          escalationInput: 0,
          escalationOutput: 0,
          reviewerInput: 0,
          reviewerOutput: 0,
        },
        costBreakdown: { actualPlannerCost: 0, actualImplementerCost: 0.01, totalActualCost: 0.01 },
        taskBreakdown: [{ ...brief, implementerTokens: 50, escalationTokens: 0, cost: 0.01 }],
      },
    };
    writeSessionSubdir(tmp, sessionId, stored);

    expect(readSession({ projectDir: tmp, sessionId })).toMatchObject({
      status: 'complete',
      summary: { plannerTool: 'claude-code', plannerKind: 'cli', taskBreakdown: [brief] },
    });
  });

  it('readSession returns the summary saved by saveSummary', () => {
    tmp = createTempDir('sessions-io-test');
    const session = makeSession({ id: '2024-01-01-read-1', feature: 'read-me' });
    saveSummary({ projectDir: tmp, sessionId: '2024-01-01-read-1' }, session);

    expect(readSession({ projectDir: tmp, sessionId: '2024-01-01-read-1' })).toEqual(session);
  });

  it('readSession returns null for a missing or invalid record', () => {
    tmp = createTempDir('sessions-io-test');
    expect(readSession({ projectDir: tmp, sessionId: '2024-01-01-missing' })).toBeNull();

    const badDir = join(tmp, SPLITBRIEF_DIR, SESSIONS_DIR, '2024-01-01-invalid');
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, 'summary.json'), JSON.stringify({ id: 'x' }));
    expect(readSession({ projectDir: tmp, sessionId: '2024-01-01-invalid' })).toBeNull();
  });
});

describe('rows derived from state.json', () => {
  it('lists a summary-less session that has a state.json as open, with its phase', () => {
    tmp = createTempDir('sessions-io-test');
    const sessionId = '2024-01-01-crashed';
    const state = makeImplState([makeTask()], { feature: 'crashed-feature', mode: 'standard' });
    saveState({ projectDir: tmp, sessionId }, state);
    expect(existsSync(join(tmp, SPLITBRIEF_DIR, SESSIONS_DIR, sessionId, 'summary.json'))).toBe(
      false,
    );

    const sessions = listSessions(tmp);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: sessionId,
      feature: 'crashed-feature',
      status: 'open',
      stop: 'stopped',
      phase: 'implementing',
    });
    expect(sessions[0]).not.toHaveProperty('mode');
    expect(sessions[0]?.summary).toBeNull();
  });

  it('lists a run ready to apply as open, ready to apply, with no stop', () => {
    tmp = createTempDir('sessions-io-test');
    const sessionId = '2024-01-01-ready';
    saveState(
      { projectDir: tmp, sessionId },
      makeImplState([makeTask()], {
        phase: 'complete',
        reviewStatus: 'passed',
        workspace: { kind: 'worktree', path: '/tmp/wt', base: { snapshotId: 'b', head: null } },
      }),
    );

    const row = listSessions(tmp)[0];
    expect(row?.status).toBe('open');
    expect(row?.apply).toBe('ready');
    expect(row).not.toHaveProperty('stop');
  });

  it.each([
    ['applied', 'ended'],
    ['discarded', 'ended'],
  ] as const)('lists a run closed as %s with its Apply outcome', (as, status) => {
    tmp = createTempDir('sessions-io-test');
    const sessionId = `2024-01-01-${as}`;
    saveState(
      { projectDir: tmp, sessionId },
      makeImplState([makeTask()], {
        phase: 'complete',
        reviewStatus: 'passed',
        workspace: { kind: 'worktree', path: '/tmp/wt', base: { snapshotId: 'b', head: null } },
        closed: { at: '2024-01-01T00:00:00.000Z', as },
      }),
    );

    expect(listSessions(tmp)[0]).toMatchObject({ status, apply: as });
  });

  it('lists a run whose Apply was undone as undone, not applied', () => {
    tmp = createTempDir('sessions-io-test');
    const sessionId = '2024-01-01-undone';
    saveState(
      { projectDir: tmp, sessionId },
      makeImplState([makeTask()], {
        phase: 'complete',
        reviewStatus: 'passed',
        workspace: { kind: 'worktree', path: '/tmp/wt', base: { snapshotId: 'b', head: null } },
        closed: { at: '2024-01-01T00:00:00.000Z', as: 'applied' },
        applied: {
          at: '2024-01-01T00:00:00.000Z',
          backupId: 'backup',
          files: ['src/a.ts'],
          undone: { at: '2024-01-01T00:01:00.000Z', conflicts: [] },
        },
      }),
    );

    expect(listSessions(tmp)[0]).toMatchObject({ status: 'ended', apply: 'undone' });
  });

  it('names a halted run as waiting for you', () => {
    tmp = createTempDir('sessions-io-test');
    const sessionId = '2024-01-01-halted';
    saveState(
      { projectDir: tmp, sessionId },
      makeImplState([makeTask({ id: 'T001' })], {
        phase: 'validating-task',
        pendingRecovery: makeRecoveryIssue(),
      }),
    );

    expect(listSessions(tmp)[0]).toMatchObject({ status: 'open', stop: 'waiting-for-you' });
  });

  it('derives the status from the state even when a summary.json is present', () => {
    tmp = createTempDir('sessions-io-test');
    const sessionId = '2024-01-01-both';
    saveState(
      { projectDir: tmp, sessionId },
      makeImplState([makeTask()], { phase: 'complete', reviewStatus: 'passed' }),
    );
    saveSummary(
      { projectDir: tmp, sessionId },
      makeSession({ id: sessionId, status: 'complete', feature: 'finished' }),
    );

    const sessions = listSessions(tmp);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.status).toBe('complete');
    expect(sessions[0]?.feature).toBe('finished');
  });

  it('keeps the recorded status of a run whose state no longer loads', () => {
    tmp = createTempDir('sessions-io-test');
    const sessionId = '2024-01-01-legacy';
    writeSessionSubdir(
      tmp,
      sessionId,
      makeSession({ id: sessionId, status: 'complete', feature: 'legacy-complete' }),
    );

    expect(listSessions(tmp)[0]?.status).toBe('complete');
  });

  it('lists a legacy summary.json written with an interrupted status as open', () => {
    tmp = createTempDir('sessions-io-test');
    const sessionId = '2024-01-01-legacy-open';
    const subdir = join(tmp, SPLITBRIEF_DIR, SESSIONS_DIR, sessionId);
    mkdirSync(subdir, { recursive: true });
    writeFileSync(
      join(subdir, 'summary.json'),
      JSON.stringify({
        id: sessionId,
        feature: 'legacy feature',
        startedAt: 1000,
        completedAt: 2000,
        stateVersion: 4,
        status: 'interrupted',
        summary: null,
      }),
    );

    expect(listSessions(tmp)[0]).toMatchObject({ status: 'open', feature: 'legacy feature' });
  });
});

describe('a listing read again', () => {
  it('returns the same row for a run whose files did not change', () => {
    tmp = createTempDir('sessions-io-test');
    saveState(
      { projectDir: tmp, sessionId: '2024-01-01-still' },
      makeImplState([makeTask()], { feature: 'still' }),
    );

    const [first] = listSessions(tmp);
    const [second] = listSessions(tmp);
    expect(first).toMatchObject({ feature: 'still' });
    expect(second).toBe(first);
  });

  it('reads a row again once its state file changes, at the same size', () => {
    tmp = createTempDir('sessions-io-test');
    const ref = { projectDir: tmp, sessionId: '2024-01-01-moved' };
    const file = join(sessionDir(tmp, ref.sessionId), 'state.json');
    saveState(ref, makeImplState([makeTask()], { feature: 'before' }));
    expect(listSessions(tmp)[0]).toMatchObject({ feature: 'before' });
    const size = statSync(file).size;

    saveState(ref, makeImplState([makeTask()], { feature: 'latest' }));
    expect(statSync(file).size).toBe(size);
    expect(listSessions(tmp)[0]).toMatchObject({ feature: 'latest' });
  });

  it('reads a row again once its summary file changes', () => {
    tmp = createTempDir('sessions-io-test');
    const sessionId = '2024-01-01-summary';
    saveSummary(
      { projectDir: tmp, sessionId: sessionId },
      makeSession({ id: sessionId, feature: 'before' }),
    );
    expect(listSessions(tmp)[0]).toMatchObject({ feature: 'before' });

    saveSummary(
      { projectDir: tmp, sessionId: sessionId },
      makeSession({ id: sessionId, feature: 'after the change' }),
    );
    expect(listSessions(tmp)[0]).toMatchObject({ feature: 'after the change' });
  });

  it('reads a row again once another process replaces its summary in the same second', () => {
    tmp = createTempDir('sessions-io-test');
    const sessionId = '2024-01-01-second';
    const file = join(sessionDir(tmp, sessionId), 'summary.json');
    const second = 1_700_000_000;
    saveSummary({ projectDir: tmp, sessionId }, makeSession({ id: sessionId, feature: 'before' }));
    utimesSync(file, second, second);
    expect(listSessions(tmp)[0]).toMatchObject({ feature: 'before' });
    const before = statSync(file);

    writeFileSync(`${file}.tmp`, readFileSync(file, 'utf8').replace('"before"', '"latest"'));
    renameSync(`${file}.tmp`, file);
    utimesSync(file, second, second);
    const after = statSync(file);
    expect([after.mtimeMs, after.size]).toEqual([before.mtimeMs, before.size]);
    expect(after.ino).not.toBe(before.ino);
    expect(listSessions(tmp)[0]).toMatchObject({ feature: 'latest' });
  });

  it('reads a row again once another process takes the run', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    tmp = createTempDir('sessions-io-test');
    const ref = { projectDir: tmp, sessionId: '2024-01-01-taken' };
    saveState(ref, makeImplState([makeTask()], { feature: 'taken' }));
    expect(listSessions(tmp)[0]).toMatchObject({ status: 'open', stop: 'stopped' });

    writeFileSync(
      join(sessionDir(tmp, ref.sessionId), LOCKFILE),
      JSON.stringify(makeSessionLockfile(ref.sessionId)),
    );
    expect(listSessions(tmp)[0]).not.toHaveProperty('stop');
  });

  it('reads a running row again, so an owner that died without a word reads as stopped', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    tmp = createTempDir('sessions-io-test');
    const ref = { projectDir: tmp, sessionId: '2024-01-01-owner' };
    saveState(ref, makeImplState([makeTask()], { feature: 'owner' }));
    writeFileSync(
      join(sessionDir(tmp, ref.sessionId), LOCKFILE),
      JSON.stringify(makeSessionLockfile(ref.sessionId)),
    );
    expect(listSessions(tmp)[0]).toMatchObject({ status: 'open' });
    expect(listSessions(tmp)[0]).not.toHaveProperty('stop');

    vi.setSystemTime(Date.now() + HEARTBEAT_STALENESS_MS + 1);
    expect(listSessions(tmp)[0]).toMatchObject({ status: 'open', stop: 'stopped' });
  });

  it('drops a removed session from the next listing', () => {
    tmp = createTempDir('sessions-io-test');
    saveSummary(
      { projectDir: tmp, sessionId: '2024-01-01-kept' },
      makeSession({ id: '2024-01-01-kept', feature: 'kept' }),
    );
    saveSummary(
      { projectDir: tmp, sessionId: '2024-01-01-gone' },
      makeSession({ id: '2024-01-01-gone', feature: 'gone' }),
    );
    expect(listSessions(tmp)).toHaveLength(2);

    rmSync(sessionDir(tmp, '2024-01-01-gone'), { recursive: true });
    expect(listSessions(tmp).map((row) => row.feature)).toEqual(['kept']);
  });
});
