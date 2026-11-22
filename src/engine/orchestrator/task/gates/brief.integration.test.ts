import { plainUserMessage } from '../../../../core/types/user-input.js';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { makeConfig, makeNoValidationConfig } from '#testing/helpers/factories/config.js';
import { makeBusRecorder, makeWctx } from '#testing/helpers/orchestrator-factories.js';
import { withApplyRun, type ApplyRun } from '#testing/helpers/apply-run.js';
import { setupGitSessionProject } from '#testing/helpers/git-session.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { loadState } from '../../../../core/state/persistence.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { CheckSchema } from '../../../../core/schemas/task.js';
import { isQueuedMessagePendingDelivery } from '../../../../core/queue/state.js';
import { processError } from '../../../../lib/process/errors.js';
import { enqueueUserMessage } from '../../queue/enqueue.js';
import { clearPendingQueue } from '../../queue/clear.js';
import type { ValidationCommandRunner } from '../../validation/types.js';
import type { BaseGate, BaseOutcome } from '../../validation/base-gate.js';
import type { EngineEvent } from '../../../events/types.js';
import { CORRECTION_AFTER_CHECKS, runBriefGate } from './brief.js';
import { captureWorkspaceSnapshot, restoreWorkspaceFiles } from '../../isolation/entry-snapshot.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { markHooksConfigTrusted } from '../../../../core/hooks/trust.js';
import type { HooksConfig } from '../../../../core/schemas/hooks.js';
import { createHookSink } from '../../../hooks/sink.js';
import * as hookProcess from '../../../../lib/process/spawn/progress.js';

const FILES = {
  'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
  'src/a.ts': 'export const a = 1;\n',
};

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) cleanupTempDir(dir);
});

function setup() {
  const ref = setupGitSessionProject({ prefix: 'brief-gate', sessionId: 'sess-gate' });
  dirs.push(ref.projectDir);
  return ref;
}

describe('brief gate', () => {
  it.each(['check', 'format', 'pre_validation'] as const)(
    'records output from %s in both restore scopes before returning',
    async (stage) => {
      const ref = setup();
      const trustHome = useTrustHome('validation-restore');
      try {
        writeFileSync(join(ref.projectDir, 'source.txt'), 'before attempt\n');
        writeFileSync(
          join(ref.projectDir, 'validation-hook.mjs'),
          "import { writeFileSync } from 'node:fs';\nwriteFileSync('generated.txt', 'hook output');\n",
        );
        const hooks: HooksConfig = {};
        if (stage === 'pre_validation') {
          hooks[stage] = [
            {
              command: 'node',
              args: ['validation-hook.mjs'],
              timeout_ms: 30_000,
              on_failure: 'block',
            },
          ];
        }
        markHooksConfigTrusted(ref.projectDir, hooks, 'loaded');
        const task = makeTask({
          suggestedFiles: ['source.txt'],
          checks: [{ id: 'check', kind: 'cmd', value: 'node --version' }],
        });
        const taskStartSnapshot = {
          ...(await captureWorkspaceSnapshot(ref.projectDir, ref)),
          restoreFiles: ['source.txt'],
        };
        const attemptSnapshot = {
          ...(await captureWorkspaceSnapshot(ref.projectDir, ref)),
          restoreFiles: ['source.txt'],
        };
        const state = {
          ...makeImplState([task]),
          changedFilesBaseline: {
            head: taskStartSnapshot.head,
            fingerprints: {},
            activeTaskSnapshot: taskStartSnapshot,
          },
        };
        saveState(ref, state);
        writeFileSync(join(ref.projectDir, 'source.txt'), 'attempt edit\n');
        const { bus } = makeBusRecorder();
        bus.subscribe(createHookSink(hooks, () => ({ ...ref, workspaceDir: ref.projectDir }), bus));
        const wctx = makeWctx({
          ...ref,
          bus,
          config: makeNoValidationConfig({
            hooks,
            workflow: { isolation: 'none', review: 'task' },
          }),
          validator: {
            formatChangedFiles: async () => {
              if (stage === 'format')
                writeFileSync(join(ref.projectDir, 'generated.txt'), 'format output');
            },
          },
        });

        const result = await runBriefGate({
          wctx,
          state,
          task,
          changedFiles: ['source.txt'],
          taskStartSnapshot,
          attemptSnapshot,
          runCommand: async () => {
            if (stage === 'check')
              writeFileSync(join(ref.projectDir, 'generated.txt'), 'check output');
            throw processError.exitCode({ command: 'node', code: 1, stderr: 'check failed' });
          },
        });

        expect(result.acceptance.accepted).toBe(false);
        expect(existsSync(join(ref.projectDir, 'generated.txt'))).toBe(true);
        expect(taskStartSnapshot.restoreFiles).toContain('generated.txt');
        expect(attemptSnapshot.restoreFiles).toContain('generated.txt');
        expect(loadState(ref)?.changedFilesBaseline?.activeTaskSnapshot?.restoreFiles).toContain(
          'generated.txt',
        );
        writeFileSync(join(ref.projectDir, 'user.txt'), 'user notes\n');
        await restoreWorkspaceFiles({
          ref,
          dir: ref.projectDir,
          snapshot: attemptSnapshot,
          files: undefined,
        });
        expect(existsSync(join(ref.projectDir, 'generated.txt'))).toBe(false);
        expect(readFileSync(join(ref.projectDir, 'source.txt'), 'utf8')).toBe('before attempt\n');
        expect(readFileSync(join(ref.projectDir, 'user.txt'), 'utf8')).toBe('user notes\n');
      } finally {
        trustHome.restore();
      }
    },
  );

  it('returns after Stop while a post-validation hook runs and preserves its output on rollback', async () => {
    const ref = setup();
    const trustHome = useTrustHome('post-validation-output');
    const hookFinished = Promise.withResolvers<void>();
    const hooks: HooksConfig = {
      post_validation: [
        {
          command: 'node',
          args: ['--version'],
          timeout_ms: 300_000,
          on_failure: 'warn',
        },
      ],
    };
    markHooksConfigTrusted(ref.projectDir, hooks, 'loaded');
    const spawnHook = vi.spyOn(hookProcess, 'spawnWithTimeout').mockImplementation(async () => {
      writeFileSync(join(ref.projectDir, 'hook-output.txt'), 'user hook output\n');
      await hookFinished.promise;
      return { output: '', stderr: '', code: 0, timedOut: false };
    });
    const snapshot = {
      ...(await captureWorkspaceSnapshot(ref.projectDir, ref)),
      restoreFiles: ['attempt.txt'],
    };
    const task = makeTask({
      checks: [{ id: 'check', kind: 'cmd', value: 'node --version' }],
    });
    const state = {
      ...makeImplState([task]),
      changedFilesBaseline: { head: snapshot.head, fingerprints: {}, activeTaskSnapshot: snapshot },
    };
    saveState(ref, state);
    writeFileSync(join(ref.projectDir, 'attempt.txt'), 'attempt output\n');
    const { bus } = makeBusRecorder();
    bus.subscribe(createHookSink(hooks, () => ({ ...ref, workspaceDir: ref.projectDir }), bus));
    const controller = new AbortController();
    const wctx = makeWctx({
      ...ref,
      bus,
      signal: controller.signal,
      config: makeNoValidationConfig({ hooks, workflow: { isolation: 'none', review: 'task' } }),
    });
    let returned = false;
    const gated = runBriefGate({
      wctx,
      state,
      task,
      changedFiles: ['attempt.txt'],
      taskStartSnapshot: snapshot,
      attemptSnapshot: snapshot,
      runCommand: async () => {
        throw processError.exitCode({ command: 'node', code: 1, stderr: 'check failed' });
      },
    }).then((result) => {
      returned = true;
      return result;
    });
    try {
      await vi.waitFor(() => expect(spawnHook).toHaveBeenCalledOnce());
      controller.abort();
      await vi.waitFor(() => expect(returned).toBe(true));
      await gated;
      await restoreWorkspaceFiles({ ref, dir: ref.projectDir, snapshot, files: undefined });
      expect(existsSync(join(ref.projectDir, 'attempt.txt'))).toBe(false);
      expect(readFileSync(join(ref.projectDir, 'hook-output.txt'), 'utf8')).toBe(
        'user hook output\n',
      );
      expect(loadState(ref)?.changedFilesBaseline?.activeTaskSnapshot?.restoreFiles).not.toContain(
        'hook-output.txt',
      );
    } finally {
      hookFinished.resolve();
      await gated;
      trustHome.restore();
    }
  });

  it.each([
    { name: 'green checks with a pending message', green: true, queued: true },
    { name: 'green checks without a message', green: true, queued: false },
    { name: 'red checks with a pending message', green: false, queued: true },
  ])('returns the gate result for $name', async ({ green, queued }) => {
    const ref = setup();
    const task = makeTask({
      id: 'T001',
      checks: [{ id: 'K1', kind: 'cmd', value: 'node --version' }],
    });
    const state = makeImplState([task]);
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();
    const runCommand: ValidationCommandRunner = async () => {
      if (queued) {
        enqueueUserMessage({
          ...ref,
          state,
          message: plainUserMessage('keep the public name'),
          phase: state.phase,
          bus,
          reviewNone: false,
        });
      }
      if (!green) {
        throw processError.exitCode({ command: 'node', code: 1, stderr: 'broken' });
      }
      return { stdout: 'ok', stderr: '', code: 0 };
    };

    const result = await runBriefGate({
      wctx: makeWctx({
        ...ref,
        bus,
        config: makeNoValidationConfig({ workflow: { review: 'task' } }),
      }),
      state,
      task,
      changedFiles: [],
      taskStartSnapshot: null,
      runCommand,
    });

    expect(result.acceptance.accepted).toBe(green && !queued);
    expect(result.correction).toBe(green && queued);
    if (green) expect(result.error).toBe(queued ? CORRECTION_AFTER_CHECKS : '');
    else
      expect(result.error).toMatch(
        /^check K1 did not pass \(fail\): exited with code 1 without diagnostics\nOutput tail:\nbroken/,
      );
    expect(result.state.tasks[0]?.checkResults).toEqual([
      { id: 'K1', status: green ? 'pass' : 'fail' },
    ]);
    expect(result.state.messageQueue.filter(isQueuedMessagePendingDelivery)).toHaveLength(
      queued ? 1 : 0,
    );
    expect(events.filter((event) => event.type === 'queue_drained')).toEqual([]);
  });

  it('reads a message persisted after the checks are recorded before accepting', async () => {
    const ref = setup();
    const task = makeTask({
      id: 'T001',
      checks: [{ id: 'K1', kind: 'cmd', value: 'node --version' }],
    });
    const state = makeImplState([task]);
    saveState(ref, state);
    const { bus } = makeBusRecorder();
    bus.subscribe((event) => {
      if (event.type === 'checks_run') {
        enqueueUserMessage({
          ...ref,
          state,
          message: plainUserMessage('also update the alias'),
          phase: state.phase,
          bus,
          reviewNone: false,
        });
      }
    });

    const result = await runBriefGate({
      wctx: makeWctx({
        ...ref,
        bus,
        config: makeNoValidationConfig({ workflow: { review: 'task' } }),
      }),
      state,
      task,
      changedFiles: [],
      taskStartSnapshot: null,
      runCommand: async () => ({ stdout: 'ok', stderr: '', code: 0 }),
    });

    expect(result.correction).toBe(true);
    expect(result.acceptance.accepted).toBe(false);
    expect(result.state.messageQueue[0]?.text).toBe('also update the alias');
    expect(result.state.tasks[0]?.checkResults).toEqual([{ id: 'K1', status: 'pass' }]);
  });

  it('accepts when a correction is cleared after the checks are recorded', async () => {
    const ref = setup();
    const task = makeTask({
      id: 'T001',
      checks: [{ id: 'K1', kind: 'cmd', value: 'node --version' }],
    });
    const state = makeImplState([task]);
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();
    bus.subscribe((event) => {
      if (event.type !== 'checks_run') return;
      const checked = loadState(ref);
      if (checked === null) throw new Error('missing recorded checks');
      clearPendingQueue({ ...ref, state: checked, bus });
    });

    const result = await runBriefGate({
      wctx: makeWctx({
        ...ref,
        bus,
        config: makeNoValidationConfig({ workflow: { review: 'task' } }),
      }),
      state,
      task,
      changedFiles: [],
      taskStartSnapshot: null,
      runCommand: async () => {
        enqueueUserMessage({
          ...ref,
          state,
          message: plainUserMessage('cleared correction'),
          phase: state.phase,
          bus,
          reviewNone: false,
        });
        return { stdout: 'ok', stderr: '', code: 0 };
      },
    });

    expect(events.filter((event) => event.type === 'queue_cleared')).toHaveLength(1);
    expect(result.correction).toBe(false);
    expect(result.acceptance).toEqual({ accepted: true });
    expect(result.error).toBe('');
    expect(result.state.messageQueue).toEqual([]);
    expect(result.state.tasks[0]?.checkResults).toEqual([{ id: 'K1', status: 'pass' }]);
    expect(loadState(ref)?.messageQueue).toEqual([]);
  });

  it('accepts end cadence with no check run and still formats its own files', async () => {
    const ref = setup();
    const task = makeTask({ id: 'T001' });
    const { bus, events } = makeBusRecorder();
    const validator = { formatChangedFiles: vi.fn().mockResolvedValue(undefined) };
    const result = await runBriefGate({
      wctx: makeWctx({ ...ref, bus, validator }),
      state: makeImplState([task]),
      task,
      changedFiles: ['src/own.ts'],
      taskStartSnapshot: null,
    });
    expect(result.acceptance).toEqual({ accepted: true });
    expect(validator.formatChangedFiles).toHaveBeenCalledWith(
      expect.objectContaining({ changedFiles: ['src/own.ts'] }),
    );
    expect(
      events.filter((event) => event.type === 'validate' || event.type === 'checks_run'),
    ).toEqual([]);
  });

  it('runs a shared criterion check only when the last task serving it hands back', async () => {
    const ref = setup();
    const first = makeTask({ id: 'T001', criteria: ['C1'] });
    const last = makeTask({ id: 'T002', criteria: ['C1'] });
    const plan = {
      summary: 'shared criterion',
      decisions: [],
      validation: null,
      criteria: [{ id: 'C1', text: 'both work', checkIds: ['K1'] }],
      checks: [{ id: 'K1', kind: 'cmd' as const, value: 'node --version' }],
    };
    const runCommand = vi.fn().mockResolvedValue({ stdout: 'ok', stderr: '', code: 0 });
    const wctx = makeWctx({
      ...ref,
      config: makeNoValidationConfig({ workflow: { review: 'task' } }),
    });
    const early = await runBriefGate({
      wctx,
      task: first,
      state: makeImplState([first, last], { plan }),
      changedFiles: [],
      taskStartSnapshot: null,
      runCommand,
    });
    expect(early.state.tasks[0]?.checkResults).toBeUndefined();
    expect(runCommand).not.toHaveBeenCalled();
    const due = await runBriefGate({
      wctx,
      task: last,
      state: makeImplState([{ ...first, status: 'done' }, last], { plan }),
      changedFiles: [],
      taskStartSnapshot: null,
      runCommand,
    });
    expect(runCommand).toHaveBeenCalledTimes(1);
    expect(due.state.tasks[1]?.checkResults).toEqual([{ id: 'K1', status: 'pass' }]);
  });

  it('fails the brief on a red due check that an old plan marked optional', async () => {
    const ref = setup();
    const runCommand = vi
      .fn()
      .mockRejectedValue(
        processError.exitCode({ command: 'node', code: 1, stderr: 'src/own.ts(2,1): broken' }),
      );
    const wctx = makeWctx({
      ...ref,
      config: makeNoValidationConfig({ workflow: { review: 'task' } }),
    });
    const task = makeTask({
      id: 'T001',
      checks: [
        CheckSchema.parse({ id: 'K1', kind: 'cmd', value: 'node --version', required: false }),
      ],
    });
    const result = await runBriefGate({
      wctx,
      task,
      state: makeImplState([task]),
      changedFiles: [],
      taskStartSnapshot: null,
      runCommand,
    });
    expect(result.acceptance).toEqual({ accepted: false });
    expect(result.error).toMatch(/^check K1 did not pass \(fail\): .*broken/s);
    expect(result.state.tasks[0]?.checkResults).toEqual([{ id: 'K1', status: 'fail' }]);
  });
  // Live run 2026-10-09: the 4k tail of `npm run test-ci` was an event-log line.
  it('leads the retry text with the failing test and its message when the output tail is noise', async () => {
    const ref = setup();
    const noise = Array.from(
      { length: 200 },
      (_line, index) => `{"type":"task_end","id":${index},"endedAt":1760000000000,"durationMs":63}`,
    );
    const output = [
      ' FAIL  src/a.test.ts > a > adds',
      'AssertionError: expected 1 to be 2',
      ' ❯ src/a.test.ts:3:5',
      ...noise,
    ].join('\n');
    const task = makeTask({
      id: 'T001',
      checks: [{ id: 'K1', kind: 'cmd', value: 'node --version' }],
    });
    const result = await runBriefGate({
      wctx: makeWctx({ ...ref, config: makeNoValidationConfig({ workflow: { review: 'task' } }) }),
      task,
      state: makeImplState([task]),
      changedFiles: [],
      taskStartSnapshot: null,
      runCommand: vi
        .fn()
        .mockRejectedValue(processError.exitCode({ command: 'node', code: 1, stderr: output })),
    });
    expect(result.acceptance).toEqual({ accepted: false });
    expect(result.error).toMatch(
      /^check K1 did not pass \(fail\): 1 failure\nFailures:\n- src\/a\.test\.ts::a > adds\n {2}AssertionError: expected 1 to be 2\nOutput tail:\n/,
    );
    expect(result.error.endsWith(noise.at(-1) ?? '')).toBe(true);
  });

  it('runs the check of the red a fix task answers again at end cadence, and a red fails the gate', async () => {
    const ref = setup();
    const task = makeTask({
      id: 'T004',
      fix: {
        cycle: 1,
        findings: [
          {
            id: 'P1',
            text: 'No task changed it.\nRequired check K1 did not pass (fail): broken',
            acceptance: null,
            checkIds: ['K1'],
            commands: { K1: 'node --version' },
            output: 'broken',
          },
        ],
      },
    });
    const plan = {
      summary: 'fix',
      decisions: [],
      validation: null,
      criteria: [],
      checks: [{ id: 'K1', kind: 'cmd' as const, value: 'node --version' }],
    };
    const runCommand = vi
      .fn()
      .mockRejectedValue(processError.exitCode({ command: 'node', code: 1, stderr: 'broken' }));
    const result = await runBriefGate({
      wctx: makeWctx(ref),
      state: makeImplState([task], { plan }),
      task,
      changedFiles: ['src/own.ts'],
      taskStartSnapshot: null,
      runCommand,
    });
    expect(runCommand).toHaveBeenCalledTimes(1);
    expect(result.acceptance.accepted).toBe(false);
    expect(result.error).toMatch(
      /^check K1 did not pass \(fail\): exited with code 1 without diagnostics\nOutput tail:\nbroken/,
    );
  });

  it('fails the gate on a fix check that does not pass, whatever its status', async () => {
    const ref = setup();
    const missing = Object.assign(new Error('spawn nope ENOENT'), { code: 'ENOENT' });
    const cases = [
      { finding: { checkIds: ['V2'] }, status: 'unknown' },
      { finding: { checkIds: ['V1'], commands: { V1: 'node --version' } }, status: 'not-runnable' },
    ];
    for (const { finding, status } of cases) {
      const task = makeTask({
        id: 'T003',
        fix: {
          cycle: 1,
          findings: [{ id: 'F1', text: 'the reviewer check is red', acceptance: null, ...finding }],
        },
      });
      const result = await runBriefGate({
        wctx: makeWctx({ ...ref, config: makeConfig() }),
        state: makeImplState([task]),
        task,
        changedFiles: [],
        taskStartSnapshot: null,
        runCommand: vi.fn().mockRejectedValue(missing),
      });
      expect(result.acceptance).toEqual({ accepted: false });
      expect(result.error).toContain(`did not pass (${status})`);
    }
  });

  it('accepts a fix finding after both carried reviewer commands pass', async () => {
    const ref = setup();
    const task = makeTask({
      id: 'T003',
      fix: {
        cycle: 1,
        findings: [
          {
            id: 'F1',
            text: 'Both reviewer checks failed',
            acceptance: null,
            checkIds: ['V1', 'V2'],
            commands: { V1: 'node --version', V2: 'tsc --noEmit' },
          },
        ],
      },
    });
    const runCommand = vi.fn().mockResolvedValue({ stdout: 'ok', stderr: '', code: 0 });
    const result = await runBriefGate({
      wctx: makeWctx({ ...ref, config: makeConfig() }),
      state: makeImplState([task]),
      task,
      changedFiles: [],
      taskStartSnapshot: null,
      runCommand,
    });

    expect(runCommand.mock.calls.map(([cmd, args]) => [cmd, ...args].join(' '))).toEqual([
      'node --version',
      'tsc --noEmit',
    ]);
    expect(result.acceptance).toEqual({ accepted: true });
    expect(result.state.tasks[0]?.checkResults).toEqual([
      { id: 'V1', status: 'pass' },
      { id: 'V2', status: 'pass' },
    ]);
  });

  describe('a fix task that answers a plan check and a reviewer check', () => {
    async function gateBoth(config: ReturnType<typeof makeConfig>) {
      const ref = setup();
      const task = makeTask({
        id: 'T003',
        fix: {
          cycle: 1,
          findings: [
            {
              id: 'F1',
              text: 'The plan check and the reviewer check failed',
              acceptance: null,
              checkIds: ['K1', 'V1'],
              commands: { K1: 'node --version', V1: 'npm test' },
            },
          ],
        },
      });
      const plan = {
        summary: 'fix',
        decisions: [],
        validation: null,
        criteria: [],
        checks: [{ id: 'K1', kind: 'cmd' as const, value: 'node --version' }],
      };
      const runCommand = vi
        .fn()
        .mockRejectedValue(processError.exitCode({ command: 'node', code: 1, stderr: 'broken' }));
      const { bus, events } = makeBusRecorder();
      const result = await runBriefGate({
        wctx: makeWctx({ ...ref, bus, config }),
        state: makeImplState([task], { plan }),
        task,
        changedFiles: [],
        taskStartSnapshot: null,
        runCommand,
      });
      return {
        result,
        commands: runCommand.mock.calls.map(([cmd, args]) => [cmd, ...args].join(' ')),
        v1Rows: events.filter((event) => event.type === 'full_suite' && event.id === 'V1'),
      };
    }

    it('runs and gates the plan check, and drops the reviewer check while End-of-run checks are off', async () => {
      const { result, commands, v1Rows } = await gateBoth(
        makeConfig({ validation: { endChecks: false } }),
      );

      expect(commands).toEqual(['node --version']);
      expect(result.acceptance.accepted).toBe(false);
      expect(result.error).toMatch(/^check K1 did not pass \(fail\)/);
      expect(result.error).not.toContain('V1');
      expect(v1Rows).toEqual([
        expect.objectContaining({ moment: 'brief', id: 'V1', status: 'off', command: '' }),
      ]);
    });

    it('runs the reviewer check by the command the finding carries while End-of-run checks are on', async () => {
      const { result, commands, v1Rows } = await gateBoth(makeConfig());

      expect(commands).toEqual(['node --version', 'npm test']);
      expect(result.acceptance.accepted).toBe(false);
      expect(result.error).toContain('check V1 did not pass (fail)');
      expect(v1Rows).toContainEqual(
        expect.objectContaining({ moment: 'brief', id: 'V1', status: 'done', command: 'npm test' }),
      );
      expect(v1Rows).not.toContainEqual(expect.objectContaining({ status: 'off' }));
    });
  });

  describe('a fix task that answers a reviewer check', { timeout: 60_000 }, () => {
    const NEW_RED = 'src/a.ts(1,14): error TS2322: Type number is not assignable to type string.';
    const NEW_KEY = NEW_RED;
    const OLD_RED =
      'src/legacy.ts(3,7): error TS2322: Type number is not assignable to type string.';

    type GateOptions = {
      /** The command the plan gate names as V1; a fix task saved by an older run may carry another. */
      recorded?: string;
      config?: ReturnType<typeof makeConfig>;
      /** The failure keys the finding carries for V1; null is an older fix task saved without them. */
      keys?: string[] | null;
    };

    /** Runs the fix task's gate on a real run workspace and run base; `red` answers each place. */
    async function gate(
      run: ApplyRun,
      red: (at: 'workspace' | 'base') => string | null,
      options: GateOptions = {},
    ) {
      const task = makeTask({
        id: 'T002',
        fix: {
          cycle: 1,
          findings: [
            {
              id: 'V1.1',
              text: 'Reviewer check V1 (npm test) failed with new failures.',
              acceptance: null,
              file: 'src/a.ts',
              checkIds: ['V1'],
              commands: { V1: 'npm test' },
              output: NEW_RED,
              ...(options.keys !== null && {
                failureKeys: { V1: options.keys ?? [NEW_KEY] },
                redKeys: { V1: [...(options.keys ?? [NEW_KEY]), OLD_RED] },
              }),
            },
          ],
        },
      });
      const plan = {
        summary: 'Verify the change.',
        decisions: [],
        criteria: [],
        checks: [],
        gate: [options.recorded ?? 'npm test'],
        validation: null,
      };
      const state = makeImplState([task], { workspace: run.workspace, plan });
      const ref = { projectDir: run.dir, sessionId: run.sessionId };
      saveState(ref, state);
      const places: Array<'workspace' | 'base'> = [];
      const commands: string[] = [];
      const runCommand: ValidationCommandRunner = async (cmd, args, options) => {
        const at = options?.cwd === run.ws ? 'workspace' : 'base';
        places.push(at);
        commands.push([cmd, ...args].join(' '));
        const output = red(at);
        if (output === null) return { stdout: 'ok', stderr: '', code: 0 };
        throw processError.exitCode({
          command: [cmd, ...args].join(' '),
          code: 1,
          stderr: '',
          output,
        });
      };
      const { bus, events } = makeBusRecorder();
      const result = await runBriefGate({
        wctx: makeWctx({
          ...ref,
          bus,
          workspaceDir: run.ws,
          config: options.config ?? makeConfig(),
          validator: { formatChangedFiles: vi.fn().mockResolvedValue(undefined) },
        }),
        state,
        task,
        changedFiles: ['src/a.ts'],
        taskStartSnapshot: null,
        runCommand,
      });
      return { result, places, commands, events };
    }

    it('fails the gate while a failure the finding carries remains, and runs nothing at the run base', async () => {
      await withApplyRun(FILES, { sessionId: 'sess-fix-new-red' }, async (run) => {
        const { result, places } = await gate(run, (at) =>
          at === 'workspace' ? `${NEW_RED}\n${OLD_RED}` : null,
        );

        expect(places).toEqual(['workspace']);
        expect(result.acceptance.accepted).toBe(false);
        expect(result.error).toMatch(/^check V1 did not pass \(fail\): .*TS2322/s);
        expect(result.error).toContain(
          `failed\u00a0·\u00a01\u00a0failure, 1\u00a0other\u00a0left\u00a0for\u00a0their\u00a0fix\u00a0briefs\u00a0or\u00a0the\u00a0next\u00a0review\nYour failures that remain:\n- ${NEW_KEY}\nOther failures, not this brief's job:\n- ${OLD_RED}\nOutput tail:`,
        );
        expect(result.state.tasks[0]?.checkResults).toEqual([{ id: 'V1', status: 'fail' }]);
      });
    });

    // Live run 2026-10-09: T013 retried on the errors T014-T017 own.
    it('accepts the gate once the failures the finding carries are gone, whatever else stays red', async () => {
      await withApplyRun(FILES, { sessionId: 'sess-fix-own-gone' }, async (run) => {
        const { result, places } = await gate(run, () => OLD_RED);

        expect(places).toEqual(['workspace']);
        expect(result.acceptance.accepted).toBe(true);
        expect(result.error).toBe('');
        expect(result.state.tasks[0]?.checkResults).toEqual([{ id: 'V1', status: 'pass' }]);
      });
    });

    it('holds an older fix task saved without failure keys to a passing command', async () => {
      await withApplyRun(FILES, { sessionId: 'sess-fix-no-keys' }, async (run) => {
        const { result, places } = await gate(run, () => OLD_RED, { keys: null });

        expect(places).toEqual(['workspace']);
        expect(result.acceptance.accepted).toBe(false);
        expect(result.error).toMatch(/^check V1 did not pass \(fail\): .*legacy/s);
      });
    });

    it('runs the command the finding carries, not the V1 the plan gate names', async () => {
      await withApplyRun(FILES, { sessionId: 'sess-fix-carried' }, async (run) => {
        const { result, places, commands } = await gate(
          run,
          (at) => (at === 'workspace' ? NEW_RED : null),
          { recorded: 'node --version' },
        );

        expect(places).toEqual(['workspace']);
        expect(commands).toEqual(['npm test']);
        expect(result.acceptance.accepted).toBe(false);
        expect(result.error).toMatch(/^check V1 did not pass \(fail\): .*TS2322/s);
      });
    });

    it('runs no check and accepts the brief while End-of-run checks are off, with one neutral off row', async () => {
      await withApplyRun(FILES, { sessionId: 'sess-fix-off' }, async (run) => {
        const { result, commands, events } = await gate(
          run,
          (at) => (at === 'workspace' ? NEW_RED : null),
          { config: makeConfig({ validation: { endChecks: false } }) },
        );

        expect(commands).toEqual([]);
        expect(result.acceptance).toEqual({ accepted: true });
        expect(result.error).toBe('');
        expect(events.filter((event) => event.type === 'full_suite')).toEqual([
          expect.objectContaining({ moment: 'brief', id: 'V1', status: 'off', command: '' }),
        ]);
      });
    });

    it('refuses the carried command and fails the gate when the fix changed its script', async () => {
      await withApplyRun(FILES, { sessionId: 'sess-fix-script' }, async (run) => {
        writeFileSync(
          join(run.ws, 'package.json'),
          JSON.stringify({ scripts: { test: 'vitest run --passWithNoTests' } }),
        );
        const { result, places } = await gate(run, () => null);

        expect(places).toEqual([]);
        expect(result.acceptance.accepted).toBe(false);
        expect(result.error).toMatch(/^check V1 did not pass \(refused\): /);
        expect(result.state.tasks[0]?.checkResults).toEqual([{ id: 'V1', status: 'refused' }]);
      });
    });
  });
});

describe('brief gate against the run base', () => {
  const OLD = 'src/a.test.ts::a > old';
  const NEW = 'src/a.test.ts::a > new';
  const RED_SUITE = 'node --version';

  /** A project gate that ran `command` at the run base, red with `keys`. */
  function baseGateRunning(command: string, keys: string[], onSettled?: () => void): BaseGate {
    return {
      outcome: () => Promise.reject(new Error('the brief gate asks by command text')),
      outcomeForCommand: (asked) => {
        if (asked !== command) return undefined;
        const outcome: BaseOutcome = {
          kind: 'ran',
          run: { checkId: 'V1', status: 'fail', output: '', command, failure: { keys } },
        };
        const settled = Promise.resolve(outcome);
        if (onSettled === undefined) return settled;
        return settled.then((value) => {
          onSettled();
          return value;
        });
      },
      stop: async () => {},
    };
  }

  async function gateRed(input: {
    command: string;
    failing: string[];
    baseGate: BaseGate | ((events: EngineEvent[]) => BaseGate);
  }) {
    const ref = setup();
    const { bus, events: recorded } = makeBusRecorder();
    const baseGate =
      typeof input.baseGate === 'function' ? input.baseGate(recorded) : input.baseGate;
    const task = makeTask({
      id: 'T001',
      checks: [{ id: 'K1', kind: 'cmd', value: input.command }],
    });
    const stderr = input.failing
      .map((key) => {
        const [file, name] = key.split('::');
        return ` FAIL  ${file} > ${name}`;
      })
      .join('\n');
    const result = await runBriefGate({
      wctx: makeWctx({
        ...ref,
        bus,
        config: makeNoValidationConfig({ workflow: { review: 'task' } }),
        baseGate,
      }),
      task,
      state: makeImplState([task], {
        workspace: {
          kind: 'checkout',
          path: ref.projectDir,
          base: { snapshotId: 'base', head: 'a'.repeat(40) },
        },
      }),
      changedFiles: [],
      taskStartSnapshot: null,
      runCommand: vi
        .fn()
        .mockRejectedValue(processError.exitCode({ command: 'node', code: 1, stderr })),
    });
    const events = recorded.filter(
      (event): event is Extract<EngineEvent, { type: 'full_suite' }> =>
        event.type === 'full_suite' && event.id === 'K1',
    );
    const rows = events.filter((event) => event.status === 'done');
    return { result, rows, events };
  }

  it('accepts a brief whose every failure the same command shows red at the run base', async () => {
    const { result, rows } = await gateRed({
      command: RED_SUITE,
      failing: [OLD],
      baseGate: baseGateRunning(RED_SUITE, [OLD]),
    });

    expect(result.acceptance).toEqual({ accepted: true });
    expect(result.error).toBe('');
    expect(rows).toMatchObject([
      {
        moment: 'plan',
        command: RED_SUITE,
        passed: false,
        newFailures: 0,
        preExisting: 1,
        preExistingKeys: [OLD],
      },
    ]);
  });

  it('fails a brief on a new failure and names the pre-existing one apart', async () => {
    const { result, rows } = await gateRed({
      command: RED_SUITE,
      failing: [OLD, NEW],
      baseGate: baseGateRunning(RED_SUITE, [OLD]),
    });

    expect(result.acceptance).toEqual({ accepted: false });
    expect(result.error).toMatch(
      /^check K1 did not pass \(fail\): 2 failures\nNew failures:\n- src\/a\.test\.ts::a > new\nPre-existing failures \(also red at the run base\):\n- src\/a\.test\.ts::a > old\n/,
    );
    expect(result.state.tasks[0]?.checkResults).toEqual([{ id: 'K1', status: 'fail' }]);
    expect(rows).toMatchObject([
      { passed: false, newFailures: 1, preExisting: 1, newKeys: [NEW], preExistingKeys: [OLD] },
    ]);
  });

  it('fails a brief on a red whose command no gate command runs at the run base, with a failed row and no counts', async () => {
    const { result, rows } = await gateRed({
      command: RED_SUITE,
      failing: [OLD],
      baseGate: baseGateRunning('npm test', [OLD]),
    });

    expect(result.acceptance).toEqual({ accepted: false });
    expect(result.error).toMatch(/^check K1 did not pass \(fail\): 1 failure\nFailures:\n- /);
    expect(result.state.tasks[0]?.checkResults).toEqual([{ id: 'K1', status: 'fail' }]);
    expect(rows).toMatchObject([
      { id: 'K1', taskId: 'T001', moment: 'plan', command: RED_SUITE, passed: false },
    ]);
    expect(rows[0]?.newFailures).toBeUndefined();
    expect(rows[0]?.preExisting).toBeUndefined();
  });

  it('marks a brief check as waiting on the run base before the base result settles', async () => {
    let settledAt = 0;
    let recorded: EngineEvent[] = [];
    const { events } = await gateRed({
      command: RED_SUITE,
      failing: [OLD],
      baseGate: (all) => {
        recorded = all;
        return baseGateRunning(RED_SUITE, [OLD], () => {
          settledAt = all.length;
        });
      },
    });

    expect(events).toMatchObject([
      {
        status: 'running',
        id: 'K1',
        taskId: 'T001',
        command: RED_SUITE,
        moment: 'plan',
        waitsOnBase: true,
      },
      {
        status: 'done',
        taskId: 'T001',
        moment: 'plan',
        command: RED_SUITE,
        passed: false,
        newFailures: 0,
        preExisting: 1,
        preExistingKeys: [OLD],
      },
    ]);
    const markIndex = recorded.findIndex(
      (event) => event.type === 'full_suite' && event.id === 'K1' && event.waitsOnBase === true,
    );
    expect(markIndex).toBeGreaterThanOrEqual(0);
    expect(markIndex).toBeLessThan(settledAt);
  });

  it('sends no wait mark for a red whose command no gate command runs', async () => {
    const { result, events } = await gateRed({
      command: RED_SUITE,
      failing: [OLD],
      baseGate: baseGateRunning('npm test', [OLD]),
    });

    expect(result.acceptance).toEqual({ accepted: false });
    expect(events.some((event) => event.waitsOnBase === true)).toBe(false);
  });
});
