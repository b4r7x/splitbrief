import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { mockStdoutWrite } from '#testing/helpers/stdout-write.js';
import { registerContinueCommand } from '../../../src/cli/commands/continue/register.js';
import { defaultContinueDeps } from '../../../src/cli/commands/continue/command.js';
import { makeImplementer, makePlanner } from '#testing/helpers/orchestrator-factories.js';
import { makePassingTask } from '#testing/helpers/planning-phase.js';
import { persistReadyExecutionState } from '#testing/helpers/persisted-execution.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import {
  createHeadlessGitProject,
  preparedHeadlessExecution,
  writeMinimalHeadlessConfigYaml,
} from '#testing/helpers/headless-project.js';
import { createInitialState } from '../../../src/core/state/machine.js';
import { ensureSessionDir } from '../../../src/core/sessions/spec-files.js';
import { writeActive } from '../../../src/core/sessions/active-pointer.js';
import { listSessions } from '../../../src/core/sessions/io.js';
import type { WorkflowState } from '../../../src/core/schemas/workflow/state.js';
import { HeadlessJsonRecordSchema } from '../../../src/engine/events/public-json.js';
import type { Planner } from '../../../src/engine/planners/types.js';
import { runHeadless } from '../../../src/cli/headless/run.js';

let stderrSpy: ReturnType<typeof vi.spyOn>;
let dirs: string[] = [];

describe('runHeadless — SIGINT/SIGTERM stops the run', () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let planner: Planner;

  beforeEach(() => {
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    stdoutSpy = mockStdoutWrite();
    planner = makePlanner();
  });

  afterEach(() => {
    stderrSpy.mockRestore();
    stdoutSpy.mockRestore();
    vi.clearAllMocks();
    process.exitCode = undefined;
    for (const d of dirs) cleanupTempDir(d);
    dirs = [];
  });

  function makeTaskForFile(id: string, file: string) {
    return {
      ...makePassingTask(id),
      suggestedFiles: [file] as [string],
      scope: {
        inBounds: [file],
        outOfBounds: ['Do not touch anything outside the task file.'],
      },
    };
  }

  function makeTwoTaskState(): WorkflowState {
    return {
      ...createInitialState('stop me'),
      phase: 'implementing',
      tasks: [makeTaskForFile('T001', 'src/one.ts'), makeTaskForFile('T002', 'src/two.ts')],
      plannerTool: 'claude-code',
      implementerTool: 'ollama',
    };
  }

  function setupSignalProject(): { projectDir: string; sessionId: string } {
    const projectDir = createHeadlessGitProject('headless-signal');
    dirs.push(projectDir);
    writeMinimalHeadlessConfigYaml(projectDir);
    const sessionId = 'sess-headless-signal';
    ensureSessionDir(projectDir, sessionId);
    writeActive({ projectDir, sessionId });
    persistReadyExecutionState({ projectDir, sessionId }, makeTwoTaskState());
    return { projectDir, sessionId };
  }

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)('%s closes this invocation as stopped with exit %i', async (signal, exitCode) => {
    const { projectDir, sessionId } = setupSignalProject();
    const implement = vi.fn().mockImplementation(async () => {
      process.emit(signal, signal);
      return { success: true, output: 'done', usage: { inputTokens: 10, outputTokens: 5 } };
    });
    const implementer = makeImplementer({ implement });
    const state = makeTwoTaskState();

    const resumeState = persistReadyExecutionState({ projectDir, sessionId }, state);
    const program = new Command().exitOverride();
    registerContinueCommand(program, {
      ...defaultContinueDeps,
      prepareExecution: async () => ({
        kind: 'prepared',
        execution: preparedHeadlessExecution({
          projectDir,
          sessionId,
          feature: state.feature,
          resumeState,
        }),
      }),
      runHeadless: (options) =>
        runHeadless({ ...options, _planner: planner, _implementer: implementer }),
    });
    await program.parseAsync(['continue', sessionId, '--json', '--project', projectDir], {
      from: 'user',
    });

    expect(implement).toHaveBeenCalledTimes(1);
    const session = listSessions(projectDir).find((s) => s.id === sessionId);
    expect(session?.status).toBe('open');
    expect(process.exitCode).toBe(exitCode);
    const writes: [unknown][] = stdoutSpy.mock.calls;
    const records = writes.map(([chunk]) =>
      HeadlessJsonRecordSchema.parse(JSON.parse(String(chunk))),
    );
    expect(records[0]).toEqual({ type: 'session', sessionId });
    expect(records.filter((record) => record.type === 'result')).toHaveLength(1);
    expect(records.at(-1)).toMatchObject({
      type: 'result',
      sessionId,
      outcome: 'stopped',
      exitCode,
      status: { kind: 'open' },
    });
  });

  it('does not emit retry or escalation events after a mid-run SIGINT (no paid churn)', async () => {
    const { projectDir, sessionId } = setupSignalProject();
    const stdoutChunks: string[] = [];
    stdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
      stdoutChunks.push(String(chunk));
      return true;
    });
    const implement = vi.fn().mockImplementation(async () => {
      process.emit('SIGINT', 'SIGINT');
      return { success: false, output: '', error: 'broken code', usage: null };
    });
    const implementer = makeImplementer({ implement });
    const state = makeTwoTaskState();

    const resumeState = persistReadyExecutionState({ projectDir, sessionId }, state);
    await runHeadless({
      prepared: preparedHeadlessExecution({
        projectDir,
        sessionId,
        feature: 'stop me',
        resumeState,
      }),
      _planner: planner,
      _implementer: implementer,
    });

    expect(implement).toHaveBeenCalledTimes(1);

    const emittedTypes = stdoutChunks
      .join('')
      .trim()
      .split('\n')
      .filter((line) => line.trim().startsWith('{'))
      .map((line) => {
        const parsed = JSON.parse(line) as { type?: string; data?: { type?: string } };
        return parsed.type === 'event' ? parsed.data?.type : parsed.type;
      });
    expect(emittedTypes).not.toContain('task_escalating');
    expect(emittedTypes).not.toContain('escalate');

    const session = listSessions(projectDir).find((s) => s.id === sessionId);
    expect(session?.status).toBe('open');
  });

  it('leaves a broken-pipe guard on stdout and stderr so a closed consumer cannot crash the run', async () => {
    const { projectDir, sessionId } = setupSignalProject();
    const implement = vi.fn().mockImplementation(async () => {
      process.emit('SIGINT', 'SIGINT');
      return { success: true, output: 'done', usage: { inputTokens: 10, outputTokens: 5 } };
    });
    const implementer = makeImplementer({ implement });
    const state = makeTwoTaskState();
    const resumeState = persistReadyExecutionState({ projectDir, sessionId }, state);

    await runHeadless({
      prepared: preparedHeadlessExecution({
        projectDir,
        sessionId,
        feature: 'stop me',
        resumeState,
      }),
      _planner: planner,
      _implementer: implementer,
    });

    const epipe: NodeJS.ErrnoException = new Error('write EPIPE');
    epipe.code = 'EPIPE';
    expect(() => process.stdout.emit('error', epipe)).not.toThrow();
    expect(() => process.stderr.emit('error', epipe)).not.toThrow();
  });
});
