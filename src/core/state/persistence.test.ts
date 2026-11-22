import { describe, it, expect, afterEach, vi } from 'vitest';
import { existsSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadState } from './persistence.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { createInitialState } from './machine.js';
import { taskId } from '../schemas/task.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeLegacyV3State } from '#testing/helpers/factories/workflow-state.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { enableDebugLog, loggedDiagnostics } from '#testing/helpers/debug-log.js';
import { resetLoggerForTests } from '../../lib/logger.js';
import { SPLITBRIEF_DIR, SESSIONS_DIR } from '../paths.js';

const fsControl = vi.hoisted(() => ({ disappearOnOpen: undefined as string | undefined }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const [path] = args;
      if (path === fsControl.disappearOnOpen) {
        fsControl.disappearOnOpen = undefined;
        actual.unlinkSync(path);
      }
      return actual.openSync(...args);
    },
  };
});

let tmp: string;
const SESSION_ID = '2024-01-01-test-feature';

afterEach(() => {
  fsControl.disappearOnOpen = undefined;
  resetLoggerForTests();
  if (tmp) cleanupTempDir(tmp);
});

function makeTmp(): string {
  tmp = createTempDir('state-persist');
  return tmp;
}

describe('saveState / loadState roundtrip', () => {
  it('writes JSON and reads it back identically', () => {
    const dir = makeTmp();
    const state = createInitialState('my-feature');
    saveState({ projectDir: dir, sessionId: SESSION_ID }, state);
    const loaded = loadState({ projectDir: dir, sessionId: SESSION_ID });
    expect(loaded).toEqual(state);
  });

  it('preserves tool/model fields in roundtrip', () => {
    const dir = makeTmp();
    const state = {
      ...createInitialState('model-test'),
      plannerTool: 'custom-endpoint',
      plannerModel: 'claude-sonnet-4-20250514',
      implementerTool: 'ollama',
      implementerModel: 'qwen2.5-coder:14b',
    };
    saveState({ projectDir: dir, sessionId: SESSION_ID }, state);
    const loaded = loadState({ projectDir: dir, sessionId: SESSION_ID });
    if (!loaded) throw new Error('expected loadState to return saved state');
    expect(loaded.plannerTool).toBe('custom-endpoint');
    expect(loaded.plannerModel).toBe('claude-sonnet-4-20250514');
    expect(loaded.implementerTool).toBe('ollama');
    expect(loaded.implementerModel).toBe('qwen2.5-coder:14b');
  });

  it('preserves external metadata in roundtrip', () => {
    const dir = makeTmp();
    const state = {
      ...createInitialState('external-meta'),
      external: { 'my-board': { lanes: { T001: 'in-review' } } },
    };
    saveState({ projectDir: dir, sessionId: SESSION_ID }, state);
    const loaded = loadState({ projectDir: dir, sessionId: SESSION_ID });
    expect(loaded?.external).toEqual({ 'my-board': { lanes: { T001: 'in-review' } } });
  });

  it('preserves an active changed-files snapshot in roundtrip', () => {
    const dir = makeTmp();
    const activeTaskSnapshot = {
      head: 'abc123',
      files: ['src/a.ts'],
      dirtyFileContents: { 'src/a.ts': 'before\n' },
      gitlinks: ['vendor/module'],
      baselineFileHashes: { 'src/a.ts': 'hash' },
      ignoreProjectDir: '/tmp/staged-project',
    };
    const state = {
      ...createInitialState('snapshot-roundtrip'),
      changedFilesBaseline: {
        head: 'abc123',
        fingerprints: { 'src/a.ts': 'hash' },
        activeTaskSnapshot,
      },
    };

    saveState({ projectDir: dir, sessionId: SESSION_ID }, state);
    const loaded = loadState({ projectDir: dir, sessionId: SESSION_ID });

    expect(loaded?.changedFilesBaseline?.activeTaskSnapshot).toEqual(activeTaskSnapshot);
  });

  it('preserves pending recovery in roundtrip', () => {
    const dir = makeTmp();
    const issue = makeRecoveryIssue({
      id: 'rec_2026_04_28_004',
      reason: 'context-overflow',
      phase: 'implementing',
      taskId: taskId('T002'),
      taskTitle: 'Split large task',
      files: ['src/large.ts'],
      affectedTaskIds: [taskId('T002')],
      message: 'Task prompt exceeds the selected worker context window',
      details: ['Estimated 42,000 tokens for a 32,768 token worker'],
      facts: {
        estimatedTokens: 42_000,
        contextLimit: 32_768,
      },
      availableActions: ['retry-same-worker', 'skip-current-task', 'end-run'],
      recommendedAction: 'retry-same-worker',
    });
    const state = {
      ...createInitialState('recoverable-feature'),
      phase: 'implementing' as const,
      pendingRecovery: issue,
    };

    saveState({ projectDir: dir, sessionId: SESSION_ID }, state);
    const loaded = loadState({ projectDir: dir, sessionId: SESSION_ID });

    expect(loaded?.pendingRecovery).toEqual(issue);
    expect(loaded?.phase).toBe('implementing');
  });

  it('rejects malformed saves before replacing the last valid snapshot', () => {
    const dir = makeTmp();
    const ref = { projectDir: dir, sessionId: SESSION_ID };
    const valid = createInitialState('durable-snapshot');
    saveState(ref, valid);
    const statePath = join(dir, SPLITBRIEF_DIR, SESSIONS_DIR, SESSION_ID, 'state.json');
    const before = readFileSync(statePath);

    const malformed = { ...valid };
    Reflect.deleteProperty(malformed, 'stateFence');
    saveState(ref, malformed);

    expect(readFileSync(statePath)).toEqual(before);
    expect(loadState(ref)).toEqual(valid);
  });

  it('rejects unsafe session ids before writing state', () => {
    const dir = makeTmp();

    expect(() =>
      saveState({ projectDir: dir, sessionId: '../outside' }, createInitialState('feat')),
    ).toThrow(/Invalid session id/);
    expect(existsSync(join(dir, 'outside', 'state.json'))).toBe(false);
  });
});

describe('loadState freshness', () => {
  it('re-reads from disk when the file changes out of band', () => {
    const dir = makeTmp();
    const original = createInitialState('cache-feature');
    saveState({ projectDir: dir, sessionId: SESSION_ID }, original);
    loadState({ projectDir: dir, sessionId: SESSION_ID });

    const updated = { ...original, feature: 'cache-feature-renamed' };
    const statePath = join(dir, SPLITBRIEF_DIR, SESSIONS_DIR, SESSION_ID, 'state.json');
    writeFileSync(statePath, JSON.stringify(updated));

    const loaded = loadState({ projectDir: dir, sessionId: SESSION_ID });
    expect(loaded?.feature).toBe('cache-feature-renamed');
    expect(loadState({ projectDir: dir, sessionId: SESSION_ID })).toBe(loaded);
  });
});

describe('loadState', () => {
  it('returns null when file does not exist', () => {
    const dir = makeTmp();
    expect(loadState({ projectDir: dir, sessionId: SESSION_ID })).toBeNull();
  });

  it.each([3, 4])('keeps brief history from a v%i state with accounting fields', (version) => {
    const ref = { projectDir: makeTmp(), sessionId: SESSION_ID };
    const dir = join(ref.projectDir, SPLITBRIEF_DIR, SESSIONS_DIR, ref.sessionId);
    mkdirSync(dir, { recursive: true });
    const current = version === 3 ? makeLegacyV3State('old run') : createInitialState('old run');
    const brief = {
      taskId: 'T001',
      taskTitle: 'Write a greeting',
      method: 'consulted',
      retryCount: 2,
      tool: 'codex',
      model: 'gpt-5',
      kind: 'cli',
      implementerProfile: 'default',
      routingReason: 'The default profile fits.',
    };
    const stored = {
      ...current,
      stateVersion: version,
      tokenUsage: {
        plannerInput: 120,
        plannerOutput: 30,
        implementerInput: 40,
        implementerOutput: 10,
        escalationInput: 3,
        escalationOutput: 2,
      },
      taskBreakdowns: [{ ...brief, implementerTokens: 50, escalationTokens: 5, cost: 0.01 }],
    };
    writeFileSync(join(dir, 'state.json'), JSON.stringify(stored));

    const loaded = loadState(ref);

    expect(loaded).toMatchObject({ feature: 'old run', stateVersion: 5, taskBreakdowns: [brief] });
  });

  it('loads an old v4 snapshot with the retired decision-confirm field without rewriting it', () => {
    const dir = makeTmp();
    const stateDir = join(dir, SPLITBRIEF_DIR, SESSIONS_DIR, SESSION_ID);
    mkdirSync(stateDir, { recursive: true });
    const current = createInitialState('old-decision-confirms');
    const legacy = {
      ...current,
      stateVersion: 4,
      decisionConfirms: { used: 20, allowance: 20 },
    };
    const snapshot = JSON.stringify(legacy);
    const statePath = join(stateDir, 'state.json');
    writeFileSync(statePath, snapshot);

    expect(loadState({ projectDir: dir, sessionId: SESSION_ID })).toEqual(current);
    expect(readFileSync(statePath, 'utf-8')).toBe(snapshot);
  });

  it('loads an old snapshot with the reviewer-chosen checks and pending commands, and drops them', () => {
    const dir = makeTmp();
    const stateDir = join(dir, SPLITBRIEF_DIR, SESSIONS_DIR, SESSION_ID);
    mkdirSync(stateDir, { recursive: true });
    const current = createInitialState('old-review-checks');
    const legacy = {
      ...current,
      reviewChecks: {
        scope: 'final',
        plan: { commands: [{ id: 'V1', command: 'npm test', reason: 'runs the tests' }] },
      },
      pendingReviewCommands: ['npm test'],
    };
    writeFileSync(join(stateDir, 'state.json'), JSON.stringify(legacy));

    expect(loadState({ projectDir: dir, sessionId: SESSION_ID })).toEqual(current);
  });

  it('loads an old snapshot whose task and plan checks carry the required flag, and drops it', () => {
    const dir = makeTmp();
    const stateDir = join(dir, SPLITBRIEF_DIR, SESSIONS_DIR, SESSION_ID);
    mkdirSync(stateDir, { recursive: true });
    const check = { id: 'K1', kind: 'cmd' as const, value: 'node --version' };
    const current = {
      ...createInitialState('old-required-checks'),
      tasks: [makeTask({ checks: [check] })],
      plan: { summary: 'Plan', decisions: [], criteria: [], checks: [check], validation: null },
    };
    const legacy = {
      ...current,
      tasks: current.tasks.map((task) => ({
        ...task,
        checks: [{ ...check, required: false }],
      })),
      plan: { ...current.plan, checks: [{ ...check, required: true }] },
    };
    writeFileSync(join(stateDir, 'state.json'), JSON.stringify(legacy));

    expect(loadState({ projectDir: dir, sessionId: SESSION_ID })).toEqual(current);
  });

  it('loads an old snapshot with a saved review answer and a reviewer verify, and drops them', () => {
    const dir = makeTmp();
    const stateDir = join(dir, SPLITBRIEF_DIR, SESSIONS_DIR, SESSION_ID);
    mkdirSync(stateDir, { recursive: true });
    const result = { fixTasks: [], rejected: [], ask: null };
    const current = {
      ...createInitialState('old-review-verify'),
      triage: [{ cycle: 1, at: '2026-10-20T10:00:00.000Z', inputIds: ['F1'], result }],
    };
    const verify = [{ findingId: 'F1', checkIds: ['V1'] }];
    const legacy = {
      ...current,
      reviewAnswer: {
        scope: 'final',
        cycle: 0,
        answer: { tasks: [], criteria: [], findings: [], ...result, verify },
        preExistingChecks: [],
        at: '2026-10-20T09:59:00.000Z',
      },
      triage: [
        {
          ...current.triage[0],
          result: { ...result, verify },
          verification: [{ id: 'finding:F1', status: 'pass', output: 'V1: pass' }],
        },
      ],
    };
    writeFileSync(join(stateDir, 'state.json'), JSON.stringify(legacy));

    expect(loadState({ projectDir: dir, sessionId: SESSION_ID })).toEqual(current);
  });

  it('loads an old snapshot with planner-call and consult allowances, and drops them', () => {
    const dir = makeTmp();
    const stateDir = join(dir, SPLITBRIEF_DIR, SESSIONS_DIR, SESSION_ID);
    mkdirSync(stateDir, { recursive: true });
    const current = createInitialState('old-allowances');
    const legacy = {
      ...current,
      plannerCalls: { used: 10, allowance: 10 },
      lineages: {
        T001: { consults: 2, attempts: 8, consultAllowance: 2, attemptAllowance: 8 },
      },
    };
    writeFileSync(join(stateDir, 'state.json'), JSON.stringify(legacy));

    const loaded = loadState({ projectDir: dir, sessionId: SESSION_ID });
    expect(loaded).not.toHaveProperty('plannerCalls');
    expect(loaded?.lineages?.T001).not.toHaveProperty('consults');
    expect(loaded?.lineages?.T001).not.toHaveProperty('consultAllowance');
    expect(loaded?.lineages?.T001).not.toHaveProperty('attemptAllowance');
    expect(loaded?.lineages?.T001?.attempts).toBe(8);
  });

  it('drops the retired deviation and confirm consult records of an old snapshot', () => {
    const dir = makeTmp();
    const stateDir = join(dir, SPLITBRIEF_DIR, SESSIONS_DIR, SESSION_ID);
    mkdirSync(stateDir, { recursive: true });
    const guidance = {
      reason: 'failed',
      action: 'guidance',
      diagnosis: 'The import is wrong.',
      at: '2026-10-01T00:00:00.000Z',
      taskId: 'T001',
      revision: 1,
      answer: {
        answer: {
          diagnosis: 'The import is wrong.',
          action: 'guidance',
          instructions: 'Import the schema.',
          context: null,
        },
      },
    };
    const legacy = {
      ...createInitialState('old-deviation-consults'),
      lineages: {
        T001: {
          consults: 3,
          attempts: 2,
          consultAllowance: 4,
          attemptAllowance: 8,
          consultRecords: [
            guidance,
            { ...guidance, reason: 'deviation' },
            {
              ...guidance,
              action: 'confirm',
              answer: { answer: { diagnosis: 'Fine.', action: 'confirm', decisions: [] } },
            },
          ],
        },
      },
    };
    writeFileSync(join(stateDir, 'state.json'), JSON.stringify(legacy));

    const loaded = loadState({ projectDir: dir, sessionId: SESSION_ID });

    expect(loaded?.lineages?.T001?.consultRecords).toEqual([guidance]);
  });

  it('loads an old snapshot that recorded input hashes and a stale consult, and drops both', () => {
    const dir = makeTmp();
    const stateDir = join(dir, SPLITBRIEF_DIR, SESSIONS_DIR, SESSION_ID);
    mkdirSync(stateDir, { recursive: true });
    const guidance = {
      reason: 'failed',
      action: 'guidance',
      diagnosis: 'The import is wrong.',
      at: '2026-10-01T00:00:00.000Z',
      taskId: 'T001',
      revision: 1,
      answer: {
        answer: {
          diagnosis: 'The import is wrong.',
          action: 'guidance',
          instructions: 'Import the schema.',
          context: null,
        },
      },
    };
    const initial = createInitialState('old-stale-consults');
    const legacy = {
      ...initial,
      phase: 'implementing',
      tasks: [
        {
          ...makeTask({ id: 'T001', suggestedFiles: ['src/a.ts'] }),
          inputHashes: { 'src/a.ts': 'e3b0c442' },
        },
      ],
      lineages: {
        T001: {
          consults: 2,
          attempts: 1,
          consultAllowance: 4,
          attemptAllowance: 8,
          staleConsultedRevision: { T001: 1 },
          consultRecords: [guidance, { ...guidance, reason: 'stale' }],
        },
      },
    };
    writeFileSync(join(stateDir, 'state.json'), JSON.stringify(legacy));

    const loaded = loadState({ projectDir: dir, sessionId: SESSION_ID });

    expect(loaded?.lineages?.T001?.consultRecords).toEqual([guidance]);
    expect(loaded?.lineages?.T001).not.toHaveProperty('staleConsultedRevision');
    expect(loaded?.tasks[0]).not.toHaveProperty('inputHashes');
  });

  it.each([
    [
      'missing phase',
      () => {
        const malformed = { ...createInitialState('missing-phase') };
        Reflect.deleteProperty(malformed, 'phase');
        return malformed;
      },
    ],
    ['tasks not an array', () => ({ ...createInitialState('invalid-tasks'), tasks: 'not-array' })],
    ['unknown phase', () => ({ ...createInitialState('broken'), phase: 'not-a-real-phase' })],
  ])('returns null and warns that the state file content is not valid for %s', (_name, build) => {
    const dir = makeTmp();
    const stateDir = join(dir, SPLITBRIEF_DIR, SESSIONS_DIR, SESSION_ID);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'state.json'), JSON.stringify(build()));

    enableDebugLog(dir);
    expect(loadState({ projectDir: dir, sessionId: SESSION_ID })).toBeNull();
    const output = loggedDiagnostics(dir).join('\n');
    expect(output).toContain(
      `Warning: skipped .splitbrief/sessions/${SESSION_ID}/state.json: its content is not valid`,
    );
    expect(output).not.toContain('schema');
    expect(output).not.toContain('is incompatible');
  });

  it('returns null when state file contains invalid JSON', () => {
    const dir = makeTmp();
    const stateDir = join(dir, SPLITBRIEF_DIR, SESSIONS_DIR, SESSION_ID);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'state.json'), '{not valid json!!!');
    expect(loadState({ projectDir: dir, sessionId: SESSION_ID })).toBeNull();
  });

  it('warns about the incompatible version when state is from an older version', () => {
    const dir = makeTmp();
    const stateDir = join(dir, SPLITBRIEF_DIR, SESSIONS_DIR, SESSION_ID);
    mkdirSync(stateDir, { recursive: true });
    const older = { ...createInitialState('legacy'), stateVersion: 2 };
    writeFileSync(join(stateDir, 'state.json'), JSON.stringify(older));

    enableDebugLog(dir);
    expect(loadState({ projectDir: dir, sessionId: SESSION_ID })).toBeNull();
    expect(loggedDiagnostics(dir).join('\n')).toContain('version 2 is incompatible');
  });

  it('returns null without throwing when the file disappears after the existence check', () => {
    const dir = makeTmp();
    saveState({ projectDir: dir, sessionId: SESSION_ID }, createInitialState('vanishing'));
    enableDebugLog(dir);

    fsControl.disappearOnOpen = join(dir, SPLITBRIEF_DIR, SESSIONS_DIR, SESSION_ID, 'state.json');
    expect(loadState({ projectDir: dir, sessionId: SESSION_ID })).toBeNull();
    expect(loggedDiagnostics(dir).join('\n')).toContain('state.json: it could not be read');
  });
});

describe('loadState v3 migration', () => {
  it('loadState migrates a v3 snapshot to the current version without a recovery map', () => {
    const dir = makeTmp();
    const ref = { projectDir: dir, sessionId: SESSION_ID };
    const task = makeTask({ id: 'T001' });
    const legacy = { ...makeLegacyV3State('legacy-migration'), tasks: [task] };
    saveState(ref, legacy);

    const loaded = loadState(ref);

    expect(loaded?.stateVersion).toBe(5);
    expect(loaded?.tasks).toEqual([task]);
    expect(loaded).not.toHaveProperty('briefRecovery');
  });
});
