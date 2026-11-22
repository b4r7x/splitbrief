import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  makeCallbacks,
  makeImplementer,
  makePlanner,
  makeBusRecorder,
  makeWorktreeIsolation,
  openRunWorkspace,
} from '#testing/helpers/orchestrator-factories.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeImplStateWithMetadata as implementingState } from '#testing/helpers/factories/workflow-state.js';
import {
  cleanupTaskProjects,
  makeTaskWorkflowContext as makeWorkflowContext,
  setupTaskProject as setupProject,
} from '#testing/helpers/orchestrator-task-context.js';
import { loadState } from '../../../core/state/persistence.js';
import { consultCallAnswering, guidanceConsult } from '#testing/helpers/typed-planner.js';
import type { ImplementerOptions } from '../../implementers/types.js';
import type { EngineEvent } from '../../events/types.js';
import type { ValidationCommandRunner } from '../validation/types.js';
import { processError } from '../../../lib/process/errors.js';
import * as commandRunner from '../../../lib/process/spawn/run-command.js';
import type { Check } from '../../../core/schemas/task.js';
import { createValidator } from '../validation/run.js';
import type { ChangedFilesSnapshot } from '../../../core/schemas/workflow/changed-files.js';
import { runSingleTask } from './step.js';
import { applyRecoveryAction } from '../recovery/actions/apply.js';
import * as escalationHandle from '../escalation/handle.js';
import { failedRetry } from '../escalation/types.js';
import { isolateCliPathPerTest } from '#testing/helpers/cli-path-fixture.js';

isolateCliPathPerTest();

afterEach(() => {
  vi.restoreAllMocks();
  cleanupTaskProjects();
});

const BRIEF_CHECKS: Check[] = [{ id: 'K1', kind: 'cmd', value: 'tsc --noEmit' }];

/** Every brief check command fails, so the brief gate rejects every attempt. */
function failBriefChecks(): void {
  vi.spyOn(commandRunner, 'runCommand').mockRejectedValue(
    processError.exitCode({ command: 'tsc', code: 2, stderr: 'test failed', output: '' }),
  );
}

describe('runSingleTask — recovery', () => {
  it("keeps the brief's files when the ladder halts on a signed-out seat", {
    timeout: 90_000,
  }, async () => {
    const { projectDir, sessionId } = setupProject({ 'src/main.ts': 'export const main = 0;\n' });
    const task = makeTask({
      id: 'T001',
      action: 'modify',
      suggestedFiles: ['src/main.ts', 'src/extra.ts'],
      scope: { inBounds: ['src/main.ts', 'src/extra.ts'] },
      checks: BRIEF_CHECKS,
    });
    const implementer = makeImplementer({
      implement: vi.fn().mockImplementation(async ({ projectDir: runDir }: ImplementerOptions) => {
        writeFileSync(join(runDir, 'src/main.ts'), 'export const main = 999; // broken\n');
        writeFileSync(join(runDir, 'src/extra.ts'), 'export const extra = 1;\n');
        return { success: true, output: 'ok', usage: { inputTokens: 10, outputTokens: 5 } };
      }),
      retry: vi.fn().mockResolvedValue({
        success: false,
        error: CODEX_BURNED_REFRESH,
        outcome: 'unauthenticated',
        usage: { inputTokens: 2, outputTokens: 0 },
      }),
    });
    failBriefChecks();
    const { bus, events } = makeBusRecorder();
    const wctx = await openRunWorkspace(
      makeWorkflowContext({
        projectDir,
        sessionId,
        isolation: makeWorktreeIsolation({ projectDir, sessionId }),
        implementer,
        planner: makePlanner({ typedCall: consultCallAnswering(() => guidanceConsult()) }),
        bus,
        config: makeConfig({
          workflow: { review: 'task' },

          implementer: { kind: 'cli', tool: 'codex' },
          validation: { endChecks: false, testCommand: 'noop' },
        }),
      }),
    );
    const result = await runSingleTask({
      wctx,
      task,
      index: 0,
      totalTasks: 1,
      state: implementingState([task]),
      taskBreakdowns: [],
      setTrackedState: vi.fn(),
      setCurrentTask: vi.fn(),
    });

    expect(result.pendingRecovery?.reason).toBe('runner-unauthenticated');
    // Every file the brief changed since its task start stays: the edit and the new file.
    expect(readFileSync(join(wctx.workspaceDir, 'src/main.ts'), 'utf-8')).toBe(
      'export const main = 999; // broken\n',
    );
    expect(readFileSync(join(wctx.workspaceDir, 'src/extra.ts'), 'utf-8')).toBe(
      'export const extra = 1;\n',
    );
    // The halt restores nothing; only Skip puts the files back.
    const restored = events.filter(
      (event) => event.type === 'warning' && event.message.startsWith('Restored'),
    );
    expect(restored).toEqual([]);
    expect(events.findIndex((event) => event.type === 'recovery_prompted')).toBeGreaterThan(-1);
  });

  it("does not leak a skipped task's exhausted changes into the next task's validation", {
    timeout: 90_000,
  }, async () => {
    const { projectDir, sessionId } = setupProject({
      'src/one.ts': 'export const one = 0;\n',
      'src/two.ts': 'export const two = 0;\n',
    });
    const taskOne = makeTask({
      id: 'T001',
      action: 'modify',
      suggestedFiles: ['src/one.ts'],
      scope: { inBounds: ['src/one.ts'] },
      checks: BRIEF_CHECKS,
    });
    const taskTwo = makeTask({
      id: 'T002',
      action: 'modify',
      suggestedFiles: ['src/two.ts'],
      scope: { inBounds: ['src/two.ts'] },
      checks: [{ id: 'K2', kind: 'cmd', value: 'tsc --noEmit' }],
    });
    const state = implementingState([taskOne, taskTwo]);

    const implementer = makeImplementer({
      implement: vi
        .fn()
        .mockImplementation(async ({ task, projectDir: runDir }: ImplementerOptions) => {
          if (task.id === 'T001') {
            writeFileSync(join(runDir, 'src/one.ts'), 'export const one = 999; // broken\n');
          } else {
            writeFileSync(join(runDir, 'src/two.ts'), 'export const two = 1;\n');
          }
          return { success: true, output: 'ok', usage: { inputTokens: 10, outputTokens: 5 } };
        }),
      retry: vi.fn().mockResolvedValue({
        success: false,
        error: 'still broken',
        usage: { inputTokens: 5, outputTokens: 2 },
      }),
    });

    // The whole-tree check observes src/one.ts every time it runs; task 1 fails
    // forever, task 2 passes. Each call records what src/one.ts looks like on disk.
    const oneSeenByValidation: string[] = [];
    vi.spyOn(commandRunner, 'runCommand').mockImplementation(async (_cmd, _args, options) => {
      const dir = options?.cwd ?? projectDir;
      oneSeenByValidation.push(readFileSync(join(dir, 'src/one.ts'), 'utf-8'));
      if (readFileSync(join(dir, 'src/two.ts'), 'utf-8') === 'export const two = 1;\n') {
        return { stdout: '', stderr: '', code: 0 };
      }
      throw processError.exitCode({ command: 'tsc', code: 2, stderr: 'test failed', output: '' });
    });
    const { callbacks } = makeCallbacks();
    const { bus } = makeBusRecorder();

    const wctx = await openRunWorkspace(
      makeWorkflowContext({
        projectDir,
        sessionId,
        isolation: makeWorktreeIsolation({ projectDir, sessionId }),
        callbacks,
        implementer,
        bus,
        config: makeConfig({
          workflow: { review: 'task' },

          validation: { endChecks: false, testCommand: 'noop' },
        }),
        planner: makePlanner({
          typedCall: consultCallAnswering(() => {
            throw new Error('The planner process stopped unexpectedly.');
          }),
        }),
      }),
    );

    let taskOneStart: ChangedFilesSnapshot | undefined;
    const afterTaskOne = await runSingleTask({
      wctx,
      task: taskOne,
      index: 0,
      totalTasks: 2,
      state,
      taskBreakdowns: [],
      setTrackedState: vi.fn(),
      setCurrentTask: vi.fn(),
      onTaskStartSnapshot: (startState, snapshot) => {
        taskOneStart = snapshot;
        return startState;
      },
    });

    expect(afterTaskOne.pendingRecovery?.reason).toBe('planner-call-failed');

    // Skip the exhausted task via the real recovery action: the skip restores its files.
    const skipResult = await applyRecoveryAction({
      projectDir,
      sessionId,
      state: {
        ...afterTaskOne,
        workspace: {
          kind: 'worktree',
          path: wctx.workspaceDir,
          base: { snapshotId: 'workspace-base', head: null },
        },
        changedFilesBaseline: { head: null, fingerprints: {}, activeTaskSnapshot: taskOneStart },
      },
      action: 'skip-current-task',
      bus,
    });
    expect(skipResult.ok).toBe(true);
    expect(skipResult.state.tasks[0]?.status).toBe('skipped');
    expect(skipResult.state.currentTaskIndex).toBe(1);
    expect(readFileSync(join(wctx.workspaceDir, 'src/one.ts'), 'utf-8')).toBe(
      'export const one = 0;\n',
    );

    const validationsBeforeTaskTwo = oneSeenByValidation.length;

    const afterTaskTwo = await runSingleTask({
      wctx,
      task: taskTwo,
      index: 1,
      totalTasks: 2,
      state: skipResult.state,
      taskBreakdowns: [],
      setTrackedState: vi.fn(),
      setCurrentTask: vi.fn(),
    });

    // Task 2 completes; its validation never saw task 1's abandoned half-fix.
    expect(afterTaskTwo.tasks[1]?.status).toBe('done');
    expect(afterTaskTwo.pendingRecovery).toBeUndefined();
    const validatedDuringTaskTwo = oneSeenByValidation.slice(validationsBeforeTaskTwo);
    expect(validatedDuringTaskTwo.length).toBeGreaterThan(0);
    for (const observed of validatedDuringTaskTwo) {
      expect(observed).toBe('export const one = 0;\n');
    }
  });
});

// Captured verbatim from `codex exec --json` (codex-cli 0.146.0, 2026-08-06).
const CODEX_BURNED_REFRESH =
  'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.';

describe('runSingleTask — the retry-exhausted halt keeps the check output', () => {
  it('quotes the failing check when the ladder names no last error', {
    timeout: 90_000,
  }, async () => {
    const { projectDir, sessionId } = setupProject({ 'src/main.ts': 'export const main = 0;\n' });
    const task = makeTask({
      id: 'T001',
      action: 'modify',
      suggestedFiles: ['src/main.ts'],
      scope: { inBounds: ['src/main.ts'] },
      checks: BRIEF_CHECKS,
    });
    const implementer = makeImplementer({
      implement: vi.fn().mockImplementation(async ({ projectDir: runDir }: ImplementerOptions) => {
        writeFileSync(join(runDir, 'src/main.ts'), 'export const main = 1;\n');
        return { success: true, output: 'ok', usage: { inputTokens: 10, outputTokens: 5 } };
      }),
    });
    failBriefChecks();
    vi.spyOn(escalationHandle, 'handleRetryAndEscalation').mockImplementation(
      async ({ currentState }) => ({ state: currentState, result: failedRetry(1) }),
    );
    const wctx = await openRunWorkspace(
      makeWorkflowContext({
        projectDir,
        sessionId,
        isolation: makeWorktreeIsolation({ projectDir, sessionId }),
        callbacks: makeCallbacks().callbacks,
        implementer,
        bus: makeBusRecorder().bus,
        config: makeConfig({ workflow: { review: 'task' } }),
      }),
    );

    const result = await runSingleTask({
      wctx,
      task,
      index: 0,
      totalTasks: 1,
      state: implementingState([task]),
      taskBreakdowns: [],
      setTrackedState: vi.fn(),
      setCurrentTask: vi.fn(),
    });

    expect(result.pendingRecovery?.reason).toBe('retry-exhausted');
    expect(result.pendingRecovery?.details[0]).toBe(
      'Last error: check K1 did not pass (fail): exited with code 2: test failed Output tail: test failed',
    );
  });
});

describe('runSingleTask — a layout-only lint failure', () => {
  it('formats every file the brief wrote across its attempts, so only the type error costs a consult', {
    timeout: 90_000,
  }, async () => {
    const { projectDir, sessionId } = setupProject({
      'biome.json': '{}\n',
      'src/a.ts': 'export const a = 0;\n',
      'src/a.test.ts': "import { a } from './a.js';\n",
      'src/b.ts': 'export const b = 0;\n',
    });
    const task = makeTask({
      id: 'T001',
      action: 'modify',
      suggestedFiles: ['src/a.ts', 'src/a.test.ts', 'src/b.ts'],
      scope: { inBounds: ['src/a.ts', 'src/a.test.ts', 'src/b.ts'] },
      checks: [
        { id: 'K1', kind: 'cmd', value: 'tsc --noEmit' },
        { id: 'K2', kind: 'cmd', value: 'biome check .' },
      ],
    });
    // Attempt 1 writes an unformatted test and leaves a type error in src/b.ts; the
    // consult-guided retry fixes src/b.ts only, as T008's attempts 8 to 10 did in a real run.
    const implementer = makeImplementer({
      implement: vi.fn().mockImplementation(async ({ projectDir: runDir }: ImplementerOptions) => {
        writeFileSync(join(runDir, 'src/a.ts'), 'export const a = 1;\n');
        writeFileSync(join(runDir, 'src/a.test.ts'), 'UNFORMATTED\n');
        return { success: true, output: 'ok', usage: { inputTokens: 10, outputTokens: 5 } };
      }),
      retry: vi.fn().mockImplementation(async ({ projectDir: runDir }: ImplementerOptions) => {
        writeFileSync(join(runDir, 'src/b.ts'), 'export const b = 1;\n');
        return { success: true, output: 'ok', usage: { inputTokens: 10, outputTokens: 5 } };
      }),
    });
    const commands: string[] = [];
    const runCommand: ValidationCommandRunner = async (cmd, args, options) => {
      const line = [cmd, ...args].join(' ');
      commands.push(line);
      const dir = options?.cwd ?? projectDir;
      const read = (file: string) => readFileSync(join(dir, file), 'utf-8');
      if (line === 'tsc --noEmit' && read('src/b.ts') !== 'export const b = 1;\n') {
        throw processError.exitCode({
          command: line,
          code: 2,
          stderr: '',
          output: "src/b.ts(1,14): error TS2322: Type 'number' is not assignable to type 'string'.",
        });
      }
      if (line.startsWith('npx biome format --write ')) {
        for (const file of args.slice(3)) {
          if (read(file) === 'UNFORMATTED\n') writeFileSync(join(dir, file), 'export {};\n');
        }
      }
      if (line === 'biome check .' && read('src/a.test.ts') === 'UNFORMATTED\n') {
        throw processError.exitCode({
          command: line,
          code: 1,
          stderr:
            'src/a.test.ts format ━━━━━━━━━━\n\n  × Formatter would have printed the following content:',
          output: '',
        });
      }
      return { stdout: '', stderr: '', code: 0 };
    };
    const consult = vi.fn(() => guidanceConsult());
    const { bus, events } = makeBusRecorder();
    const wctx = await openRunWorkspace(
      makeWorkflowContext({
        projectDir,
        sessionId,
        isolation: makeWorktreeIsolation({ projectDir, sessionId }),
        callbacks: makeCallbacks().callbacks,
        implementer,
        bus,
        config: makeConfig({
          workflow: { review: 'task' },
        }),
        planner: makePlanner({ typedCall: consultCallAnswering(consult) }),
        validator: createValidator({ runCommand }),
      }),
    );
    vi.spyOn(commandRunner, 'runCommand').mockImplementation(runCommand);

    const result = await runSingleTask({
      wctx,
      task,
      index: 0,
      totalTasks: 1,
      state: implementingState([task]),
      taskBreakdowns: [],
      setTrackedState: vi.fn(),
      setCurrentTask: vi.fn(),
    });

    expect(result.pendingRecovery).toBeUndefined();
    expect(result.tasks[0]?.status).toBe('done');
    expect(consult).toHaveBeenCalledTimes(1);
    expect(events.filter((event) => event.type === 'task_escalating')).toHaveLength(1);
    expect(readFileSync(join(wctx.workspaceDir, 'src/a.test.ts'), 'utf-8')).toBe('export {};\n');
    expect(commands).toContainEqual(
      expect.stringMatching(/^npx biome format --write .*src\/a\.test\.ts/),
    );
    expect(
      events.filter((event) => event.type === 'warning' && event.code === 'validation_formatted'),
    ).toEqual([]);
  });
});

describe('runSingleTask — signed-out runner', () => {
  it('halts on an unauthenticated first attempt with the login command instead of retrying or escalating', async () => {
    const { projectDir, sessionId } = setupProject();
    const task = makeTask({ id: 'T001', action: 'create', suggestedFiles: ['src/main.ts'] });
    const state = implementingState([task]);

    const implementer = makeImplementer({
      implement: vi.fn().mockResolvedValue({
        success: false,
        output: '',
        error: CODEX_BURNED_REFRESH,
        outcome: 'unauthenticated',
        usage: { inputTokens: 3, outputTokens: 0 },
      }),
      retry: vi.fn(),
    });
    const planner = makePlanner();
    const { callbacks } = makeCallbacks();
    const { bus, events } = makeBusRecorder();

    const result = await runSingleTask({
      wctx: makeWorkflowContext({
        projectDir,
        sessionId,
        callbacks,
        implementer,
        planner,
        bus,
        config: makeConfig({
          workflow: { review: 'task' },

          implementer: { kind: 'cli', tool: 'codex' },
          validation: { endChecks: false, testCommand: 'noop' },
        }),
      }),
      task,
      index: 0,
      totalTasks: 1,
      state,
      taskBreakdowns: [],
      setTrackedState: vi.fn(),
      setCurrentTask: vi.fn(),
    });

    expect(result.pendingRecovery).toMatchObject({
      reason: 'runner-unauthenticated',
      taskId: 'T001',
    });
    expect(result.pendingRecovery?.message).toContain('Signed out of OpenAI Codex CLI');
    expect(result.pendingRecovery?.message).toContain('codex logout');
    expect(result.pendingRecovery?.message).toContain('codex login');
    expect(result.pendingRecovery?.details.join('\n')).toContain(CODEX_BURNED_REFRESH);
    expect(result.pendingRecovery?.availableActions).toContain('retry-same-worker');

    expect(implementer.retry).not.toHaveBeenCalled();

    const errorEvent = events.find(
      (event) => event.type === 'error' && event.message.includes('codex login'),
    );
    expect(errorEvent).toBeDefined();
    expect(events.find((event) => event.type === 'recovery_prompted')).toMatchObject({
      reason: 'runner-unauthenticated',
    });
    expect(loadState({ projectDir, sessionId })?.pendingRecovery).toMatchObject({
      reason: 'runner-unauthenticated',
    });

    // After the user logs in externally, the retry action resumes the same task.
    const retryResult = await applyRecoveryAction({
      projectDir,
      sessionId,
      state: result,
      action: 'retry-same-worker',
      bus,
    });
    expect(retryResult.ok).toBe(true);
    expect(retryResult.state.pendingRecovery).toBeUndefined();
  });

  it('halts on the consult-guided attempt that reports unauthenticated instead of consulting the planner again', async () => {
    const { projectDir, sessionId } = setupProject({ 'src/main.ts': 'export const main = 0;\n' });
    const task = makeTask({
      id: 'T001',
      action: 'modify',
      suggestedFiles: ['src/main.ts'],
      scope: { inBounds: ['src/main.ts'] },
      checks: BRIEF_CHECKS,
    });
    const state = implementingState([task]);

    const implementer = makeImplementer({
      implement: vi.fn().mockImplementation(async ({ projectDir: runDir }: ImplementerOptions) => {
        writeFileSync(join(runDir, 'src/main.ts'), 'export const main = 999; // broken\n');
        return { success: true, output: 'ok', usage: { inputTokens: 10, outputTokens: 5 } };
      }),
      // The login expires between the first attempt and the consult-guided retry.
      retry: vi.fn().mockResolvedValue({
        success: false,
        error: CODEX_BURNED_REFRESH,
        outcome: 'unauthenticated',
        usage: { inputTokens: 2, outputTokens: 0 },
      }),
    });
    const consult = vi.fn(() => guidanceConsult());
    const planner = makePlanner({ typedCall: consultCallAnswering(consult) });
    failBriefChecks();
    const { callbacks } = makeCallbacks();
    const { bus, events } = makeBusRecorder();

    const result = await runSingleTask({
      wctx: makeWorkflowContext({
        projectDir,
        sessionId,
        callbacks,
        implementer,
        planner,
        bus,
        config: makeConfig({
          workflow: { review: 'task' },

          implementer: { kind: 'cli', tool: 'codex' },
          validation: { endChecks: false, testCommand: 'noop' },
        }),
      }),
      task,
      index: 0,
      totalTasks: 1,
      state,
      taskBreakdowns: [],
      setTrackedState: vi.fn(),
      setCurrentTask: vi.fn(),
    });

    expect(result.pendingRecovery).toMatchObject({
      reason: 'runner-unauthenticated',
      taskId: 'T001',
    });
    // The failed login stops further retries.
    expect(implementer.retry).toHaveBeenCalledTimes(1);
    // The failed check earned one consult; the seat-down attempt after it earns none.
    expect(consult).toHaveBeenCalledTimes(1);
    expect(
      events.find((event) => event.type === 'error' && event.message.includes('codex login')),
    ).toBeDefined();
    // A signed-out seat keeps the brief's work for the retry or the next seat.
    expect(readFileSync(join(projectDir, 'src/main.ts'), 'utf-8')).toBe(
      'export const main = 999; // broken\n',
    );
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: 'warning', message: expect.stringMatching(/^Restored /) }),
    );
  });
});

// Captured live from `codex exec --json` on 2026-08-06 against an account at
// its usage limit; codex fails the turn with this message until the reset.
const CODEX_USAGE_LIMIT =
  "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Aug 8th, 2026 3:27 PM.";

/**
 * The halt's error row carries the reset as the instant codex named, for the row to spell the way
 * the header does; its stored words name no clock, and codex's own words drop theirs.
 */
function expectResetNamedOnce(events: EngineEvent[]): void {
  const row = events.find(
    (event) => event.type === 'error' && event.message.includes('hit its usage limit'),
  );
  expect(row?.type === 'error' && row.resetAt).toBe(new Date(2026, 7, 8, 15, 27).toISOString());
  const text = row?.type === 'error' ? row.message : '';
  expect(text).toContain(
    "(OpenAI Codex CLI reported: You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits.)",
  );
  expect(text).not.toMatch(/15:27|3:27 PM/);
}

describe('runSingleTask — usage-limited runner', () => {
  it('halts on a first-attempt usage limit with the reset time instead of retrying, escalating, or advising a re-login', async () => {
    const { projectDir, sessionId } = setupProject();
    const task = makeTask({ id: 'T001', action: 'create', suggestedFiles: ['src/main.ts'] });
    const state = implementingState([task]);

    const implementer = makeImplementer({
      implement: vi.fn().mockResolvedValue({
        success: false,
        output: '',
        error: CODEX_USAGE_LIMIT,
        outcome: 'usage-limit',
        usage: { inputTokens: 3, outputTokens: 0 },
      }),
      retry: vi.fn(),
    });
    const planner = makePlanner();
    const { callbacks } = makeCallbacks();
    const { bus, events } = makeBusRecorder();

    const result = await runSingleTask({
      wctx: makeWorkflowContext({
        projectDir,
        sessionId,
        callbacks,
        implementer,
        planner,
        bus,
        config: makeConfig({
          workflow: { review: 'task' },

          implementer: { kind: 'cli', tool: 'codex' },
          validation: { endChecks: false, testCommand: 'noop' },
        }),
      }),
      task,
      index: 0,
      totalTasks: 1,
      state,
      taskBreakdowns: [],
      setTrackedState: vi.fn(),
      setCurrentTask: vi.fn(),
    });

    expect(result.pendingRecovery).toMatchObject({
      reason: 'runner-usage-limit',
      taskId: 'T001',
    });
    expect(result.pendingRecovery?.message).toContain('hit its usage limit');
    expect(result.pendingRecovery?.message).not.toMatch(/log ?in|log ?out/i);
    expect(result.pendingRecovery?.details.join('\n')).toContain(CODEX_USAGE_LIMIT);
    expect(result.pendingRecovery?.facts?.resetsAt).toMatch(/^2026-08-08T/);
    expect(result.pendingRecovery?.availableActions).toEqual([
      'retry-same-worker',
      'retry-later',
      'skip-current-task',
      'end-run',
    ]);

    expect(implementer.retry).not.toHaveBeenCalled();

    expect(events.find((event) => event.type === 'recovery_prompted')).toMatchObject({
      reason: 'runner-usage-limit',
    });
    expect(loadState({ projectDir, sessionId })?.pendingRecovery).toMatchObject({
      reason: 'runner-usage-limit',
    });
    expectResetNamedOnce(events);

    // Once the limit has reset, the retry action resumes the same task.
    const retryResult = await applyRecoveryAction({
      projectDir,
      sessionId,
      state: result,
      action: 'retry-same-worker',
      bus,
    });
    expect(retryResult.ok).toBe(true);
    expect(retryResult.state.pendingRecovery).toBeUndefined();
  });

  it('halts on the consult-guided attempt that hits the limit instead of silently consulting the planner again', async () => {
    const { projectDir, sessionId } = setupProject({ 'src/main.ts': 'export const main = 0;\n' });
    const task = makeTask({
      id: 'T001',
      action: 'modify',
      suggestedFiles: ['src/main.ts'],
      scope: { inBounds: ['src/main.ts'] },
      checks: BRIEF_CHECKS,
    });
    const state = implementingState([task]);

    const implementer = makeImplementer({
      implement: vi.fn().mockImplementation(async ({ projectDir: runDir }: ImplementerOptions) => {
        writeFileSync(join(runDir, 'src/main.ts'), 'export const main = 999; // broken\n');
        return { success: true, output: 'ok', usage: { inputTokens: 10, outputTokens: 5 } };
      }),
      // The quota runs out between the first attempt and the consult-guided retry.
      retry: vi.fn().mockResolvedValue({
        success: false,
        error: CODEX_USAGE_LIMIT,
        outcome: 'usage-limit',
        usage: { inputTokens: 2, outputTokens: 0 },
      }),
    });
    const consult = vi.fn(() => guidanceConsult());
    const planner = makePlanner({ typedCall: consultCallAnswering(consult) });
    failBriefChecks();
    const { callbacks } = makeCallbacks();
    const { bus, events } = makeBusRecorder();

    const result = await runSingleTask({
      wctx: makeWorkflowContext({
        projectDir,
        sessionId,
        callbacks,
        implementer,
        planner,
        bus,
        config: makeConfig({
          workflow: { review: 'task' },

          implementer: { kind: 'cli', tool: 'codex' },
          validation: { endChecks: false, testCommand: 'noop' },
        }),
      }),
      task,
      index: 0,
      totalTasks: 1,
      state,
      taskBreakdowns: [],
      setTrackedState: vi.fn(),
      setCurrentTask: vi.fn(),
    });

    expect(result.pendingRecovery).toMatchObject({
      reason: 'runner-usage-limit',
      taskId: 'T001',
    });
    // The exhausted quota stops further retries.
    expect(implementer.retry).toHaveBeenCalledTimes(1);
    // The failed check earned one consult; the seat-down attempt after it earns none.
    expect(consult).toHaveBeenCalledTimes(1);
    expectResetNamedOnce(events);
    // A seat that stops on its limit keeps the brief's work for the retry or the next seat.
    expect(readFileSync(join(projectDir, 'src/main.ts'), 'utf-8')).toBe(
      'export const main = 999; // broken\n',
    );
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: 'warning', message: expect.stringMatching(/^Restored /) }),
    );
  });
});

describe('runSingleTask — a fix brief answers only its own failures', () => {
  const own = 'src/main.ts(1,14): error TS2322: Type number is not assignable to type string.';
  const shared = 'src/name.ts(2,7): error TS2322: Type number is not assignable to type string.';
  const other = 'src/other.ts(3,1): error TS2322: Type number is not assignable to type string.';

  function fixOf(id: string, keys: string[], status: 'pending' | 'in_progress', checkId = 'K1') {
    return makeTask({
      id,
      action: 'modify',
      status,
      suggestedFiles: ['src/main.ts'],
      scope: { inBounds: ['src/main.ts'] },
      checks: BRIEF_CHECKS,
      fix: {
        cycle: 1,
        findings: [
          {
            id: `${id}.P1`,
            text: `Required check ${checkId} did not pass`,
            acceptance: null,
            checkIds: [checkId],
            commands: { [checkId]: 'tsc --noEmit' },
            failureKeys: { [checkId]: keys },
          },
        ],
      },
    });
  }

  async function build(input: {
    status: 'pending' | 'in_progress';
    output: string;
    siblingCheckId?: string;
  }) {
    const { projectDir, sessionId } = setupProject({ 'src/main.ts': 'export const main = 0;\n' });
    const task = fixOf('T023', [own, shared], input.status);
    let writes = 0;
    const write = async ({ projectDir: runDir }: ImplementerOptions) => {
      writes += 1;
      writeFileSync(join(runDir, 'src/main.ts'), `export const main = [ ${writes} ];\n`);
      return { success: true, output: 'ok', usage: { inputTokens: 10, outputTokens: 5 } };
    };
    const implementer = makeImplementer({
      implement: vi.fn().mockImplementation(write),
      retry: vi.fn().mockImplementation(write),
    });
    vi.spyOn(commandRunner, 'runCommand').mockRejectedValue(
      processError.exitCode({ command: 'tsc', code: 2, stderr: '', output: input.output }),
    );
    const wctx = await openRunWorkspace(
      makeWorkflowContext({
        projectDir,
        sessionId,
        isolation: makeWorktreeIsolation({ projectDir, sessionId }),
        callbacks: makeCallbacks().callbacks,
        implementer,
        bus: makeBusRecorder().bus,
        config: makeConfig({ workflow: { review: 'task' } }),
        planner: makePlanner({ typedCall: consultCallAnswering(() => guidanceConsult()) }),
      }),
    );
    const state = await runSingleTask({
      wctx,
      task,
      index: 0,
      totalTasks: 2,
      state: implementingState([task, fixOf('T025', [shared], 'pending', input.siblingCheckId)]),
      taskBreakdowns: [],
      setTrackedState: vi.fn(),
      setCurrentTask: vi.fn(),
    });
    return { state, implementer };
  }

  it('completes on the first attempt when the failure left is one a pending sibling also carries', {
    timeout: 90_000,
  }, async () => {
    const { state, implementer } = await build({
      status: 'pending',
      output: [shared, other].join('\n'),
    });

    expect(state.tasks[0]?.status).toBe('done');
    expect(implementer.retry).not.toHaveBeenCalled();
  });

  it('completes on the first attempt when the pending sibling carries that failure under a reviewer check of the same command', {
    timeout: 90_000,
  }, async () => {
    const { state, implementer } = await build({
      status: 'pending',
      output: [shared, other].join('\n'),
      siblingCheckId: 'V2',
    });

    expect(state.tasks[0]?.status).toBe('done');
    expect(implementer.retry).not.toHaveBeenCalled();
  });

  it('completes a resumed brief whose remaining failure the sibling carries under another check id', {
    timeout: 90_000,
  }, async () => {
    const { state } = await build({
      status: 'in_progress',
      output: [shared, other].join('\n'),
      siblingCheckId: 'V2',
    });

    expect(state.tasks[0]?.status).toBe('done');
  });

  it('completes a resumed brief the same way', { timeout: 90_000 }, async () => {
    const { state } = await build({ status: 'in_progress', output: other });

    expect(state.tasks[0]?.status).toBe('done');
  });
});

describe('runSingleTask — a brief the consult rewrites after its first attempt failed', () => {
  it.each(['returned a failure', 'threw'] as const)(
    'runs the rewritten brief in the same dispatch when the first call %s',
    async (ending) => {
      const { projectDir, sessionId } = setupProject();
      const task = makeTask({ id: 'T001', title: 'Original brief', criteria: [], checks: [] });
      const implement = vi.fn(async (opts: ImplementerOptions) => {
        if (opts.task.title === 'Original brief') {
          if (ending === 'threw') throw new Error('socket hang up');
          return { success: false, output: '', error: 'The build broke.' };
        }
        return { success: true, output: 'done' };
      });
      const wctx = makeWorkflowContext({
        projectDir,
        sessionId,
        implementer: makeImplementer({ implement, retry: vi.fn() }),
        planner: makePlanner({
          typedCall: consultCallAnswering(() => ({
            answer: {
              action: 'rewrite-task',
              diagnosis: 'The brief names the wrong file.',
              task: makeTaskSpec({
                id: 'T001',
                title: 'Rewritten brief',
                criteria: [],
                checks: [],
              }),
            },
          })),
        }),
        config: makeConfig({ validation: { endChecks: false, testCommand: 'noop' } }),
      });

      const result = await runSingleTask({
        wctx,
        task,
        index: 0,
        totalTasks: 1,
        state: implementingState([task]),
        taskBreakdowns: [],
        setTrackedState: vi.fn(),
        setCurrentTask: vi.fn(),
      });

      expect(implement.mock.calls.map(([opts]) => opts.task.title)).toEqual([
        'Original brief',
        'Rewritten brief',
      ]);
      expect(result.tasks[0]).toMatchObject({
        title: 'Rewritten brief',
        revision: 2,
        status: 'done',
      });
    },
  );
});
