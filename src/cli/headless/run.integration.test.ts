import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { mockStdoutWrite } from '#testing/helpers/stdout-write.js';
import { Command } from 'commander';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { makeImplementer, makePlanner } from '#testing/helpers/orchestrator-factories.js';
import { cleanupTempDir, createTempDir, createTempProjectDir } from '#testing/helpers/temp-dir.js';
import { prependPath, trustedShimGate } from '#testing/helpers/command-shim.js';
import { createCliImplementer } from '../../engine/implementers/cli.js';
import { settleTrackedWorkflows } from '#testing/helpers/tracked-workflow.js';
import {
  createHeadlessGitProject,
  preparedHeadlessExecution,
  writeHeadlessConfigYaml,
  writeMinimalHeadlessConfigYaml,
} from '#testing/helpers/headless-project.js';
import { createInitialState, transition } from '../../core/state/machine.js';
import { ensureSessionDir } from '../../core/sessions/spec-files.js';
import { loadState } from '../../core/state/persistence.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { writeActive } from '#testing/helpers/active-pointer.js';
import { recordSeatIdentities } from '../../core/state/seats/record.js';
import { readConfigDocument } from '../../core/config/load/document.js';
import { loadConfig } from '../../core/config/load/io.js';
import {
  HeadlessJsonRecordSchema,
  writeHeadlessJsonRecord,
} from '../../engine/events/public-json.js';
import { reactivateExistingSession } from '../../core/sessions/active-pointer.js';
import { buildContextOverflowRecoveryIssue } from '../../engine/orchestrator/recovery/builders/context-overflow.js';
import { buildSeatDownIssue } from '../../engine/orchestrator/recovery/builders/seat-down.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { runHeadless, type RunHeadlessOptions } from './run.js';
import { emitRecoveryAndFailIfPending } from './outcome.js';
import { saveSummary } from '../../core/sessions/io.js';
import { makeSummary } from '#testing/helpers/factories/summary.js';
import type { WorkflowState } from '../../core/schemas/workflow/state.js';
import type { PlanResult } from '../../core/schemas/plan.js';
import type { Task } from '../../core/schemas/task.js';
import type { RecoveryIssue } from '../../core/schemas/recovery/schemas.js';
import type { Implementer } from '../../engine/implementers/types.js';
import type { Planner } from '../../engine/planners/types.js';
import type { RunWorkflowOptions } from '../../engine/orchestrator/run/init/options.js';
import {
  consultCallAnswering,
  guidanceConsult,
  passingReviewVerdict,
  planFromTasks,
  typedCallAnswering,
  typedCallFromTasks,
  typedCallPlanAndReview,
} from '#testing/helpers/typed-planner.js';
import { readWorkspaceRecord } from '../../engine/orchestrator/isolation/retention.js';
import { createRunIsolation } from '../../engine/orchestrator/isolation/create.js';
import { createSnapshot } from '../../engine/snapshots/create.js';
import { buildRetryExhaustedRecoveryIssue } from '../../engine/orchestrator/recovery/builders/retry.js';
import { sessionDir, SPLITBRIEF_DIR } from '../../core/paths.js';
import { loggedDiagnostics } from '#testing/helpers/debug-log.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { cliDetectionsFor, rememberDetectedTools } from '#testing/helpers/factories/detection.js';
import { makeAttemptBrief } from '#testing/helpers/factories/attempt-brief.js';
import { writeCursorRefusalShim } from '#testing/helpers/cursor-refusal.js';
import { admittedCliSeat } from '#testing/helpers/runner-gate.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { makeBaseConfig } from '#testing/helpers/factories/implementer-base.js';
import { makeRunnerCallResult } from '#testing/helpers/factories/runner-call.js';
import { evidenceLedgerPath, readEvidenceLedger } from '../../core/evidence/ledger-storage.js';
import { createImplementerBase } from '../../engine/implementers/pipeline/run.js';
import { defaultStartDeps, registerStartCommand } from '../commands/start/register.js';
import { isolateCliPathPerTest } from '#testing/helpers/cli-path-fixture.js';

isolateCliPathPerTest();

// The two terminal guards read state and session after the run; skipping the run
// itself is what makes them reachable without driving a whole workflow.
// `signal` arrives while the skipped run would be running; `onRun` sees each skipped pass.
const skipTheRun: {
  enabled: boolean;
  signal?: 'SIGINT' | 'SIGTERM' | 'SIGHUP' | undefined;
  onRun?: ((opts: RunWorkflowOptions) => void) | undefined;
} = {
  enabled: false,
};
vi.mock('../../engine/orchestrator/run/workflow.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../engine/orchestrator/run/workflow.js')>();
  const { trackWorkflow } = await import('#testing/helpers/tracked-workflow.js');
  return {
    ...actual,
    runWorkflow: async (opts: Parameters<typeof actual.runWorkflow>[0]) => {
      if (!skipTheRun.enabled) return trackWorkflow(actual.runWorkflow, opts);
      skipTheRun.onRun?.(opts);
      if (skipTheRun.signal !== undefined) process.emit(skipTheRun.signal, skipTheRun.signal);
      return undefined;
    },
  };
});

function runThroughStart(options: RunHeadlessOptions): Promise<Command> {
  const program = new Command().exitOverride();
  registerStartCommand(program, {
    ...defaultStartDeps,
    prepareExecution: async () => ({ kind: 'prepared', execution: options.prepared }),
    runHeadless: (dispatched) => runHeadless({ ...options, ...dispatched }),
  });
  return program.parseAsync(
    [
      'start',
      options.prepared.runtime.feature,
      '--project',
      options.prepared.session.ref.projectDir,
      options.plain === true ? '--plain' : '--json',
    ],
    { from: 'user' },
  );
}

let stderrSpy: ReturnType<typeof vi.spyOn>;
let dirs: string[] = [];

describe('runHeadless — every pending recovery status fails the run', () => {
  let stdoutChunks: string[];
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let planner: Planner;
  let implementer: Implementer;

  beforeEach(() => {
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    planner = makePlanner();
    implementer = makeImplementer();
    stdoutChunks = [];
    stdoutSpy = mockStdoutWrite((chunk) => stdoutChunks.push(chunk));
  });

  afterEach(async () => {
    await settleTrackedWorkflows();
    stderrSpy.mockRestore();
    stdoutSpy.mockRestore();
    vi.clearAllMocks();
    for (const d of dirs) cleanupTempDir(d);
    dirs = [];
  });

  it.each(['awaiting-user', 'applying'] as const)(
    'a run ending with a %s recovery exits 1, emits the record and names the resolution route',
    async (status) => {
      const projectDir = createHeadlessGitProject(`headless-pending-${status}`);
      dirs.push(projectDir);
      writeMinimalHeadlessConfigYaml(projectDir);
      const sessionId = `sess-headless-${status}`;
      ensureSessionDir(projectDir, sessionId);
      writeActive({ projectDir: projectDir, sessionId: sessionId });

      const task = makeTask({ id: 'T001' });
      const issue = {
        ...buildContextOverflowRecoveryIssue({
          task,
          phase: 'implementing',
          createdAt: '2026-04-28T12:00:00.000Z',
        }),
        status,
      };
      const state = transition(
        {
          ...createInitialState('recover me'),
          phase: 'implementing',
          tasks: [task],
          plannerTool: 'claude-code',
          implementerTool: 'ollama',
        },
        { type: 'SET_PENDING_RECOVERY', issue },
      );
      saveState({ projectDir, sessionId }, state);

      const error = await runThroughStart({
        prepared: preparedHeadlessExecution({
          projectDir,
          sessionId,
          feature: 'recover me',
          resumeState: state,
        }),
        _planner: planner,
        _implementer: implementer,
      }).then(
        () => {
          throw new Error('runHeadless unexpectedly resolved');
        },
        (err: { exitCode?: number; message?: string }) => err,
      );

      expect(error).toMatchObject({
        exitCode: 1,
        message: expect.stringMatching(/^Seat down \(context-overflow\): /),
      });
      expect(error.message).toContain('Recommended: retry-same-worker');
      expect(error.message).toContain(
        `Continue with: splitbrief continue ${sessionId} --project ${projectDir} --action retry --json`,
      );

      const jsonLines = stdoutChunks
        .join('')
        .trim()
        .split('\n')
        .filter((line) => line.trim().startsWith('{'))
        .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
      expect(jsonLines[0]).toMatchObject({ type: 'readiness_report', sessionId });
      expect(jsonLines.filter((record) => record.type === 'result')).toHaveLength(1);
      expect(jsonLines.at(-2)).toMatchObject({ type: 'recovery_required', sessionId });
      expect(jsonLines.at(-1)).toMatchObject({
        type: 'result',
        sessionId,
        outcome: 'error',
        exitCode: error.exitCode,
        status: { kind: 'open' },
      });
      expect(jsonLines).toContainEqual(
        expect.objectContaining({
          type: 'recovery_required',
          halt: 'seat-down',
          reason: 'context-overflow',
          status,
          resumeCommand: `splitbrief continue ${sessionId} --project ${projectDir} --action retry --json`,
        }),
      );
    },
  );

  it('pending recovery prints the continue line', async () => {
    const projectDir = createHeadlessGitProject('headless-continue-line');
    dirs.push(projectDir);
    writeMinimalHeadlessConfigYaml(projectDir);
    const sessionId = 'sess-headless-continue-line';
    ensureSessionDir(projectDir, sessionId);
    writeActive({ projectDir, sessionId });

    const task = makeTask({ id: 'T001' });
    const issue = makeRecoveryIssue({ recommendedAction: 'skip-current-task' });
    const state = transition(
      { ...createInitialState('recover me'), phase: 'implementing', tasks: [task] },
      { type: 'SET_PENDING_RECOVERY', issue },
    );
    saveState({ projectDir, sessionId }, state);

    const error = await runHeadless({
      prepared: preparedHeadlessExecution({
        projectDir,
        sessionId,
        feature: 'recover me',
        resumeState: state,
      }),
      _planner: planner,
      _implementer: implementer,
    }).then(
      () => {
        throw new Error('runHeadless unexpectedly resolved');
      },
      (err: { exitCode?: number; message?: string }) => err,
    );

    expect(error.exitCode).toBe(1);
    expect(error.message).toContain(
      `Continue with: splitbrief continue ${sessionId} --project ${projectDir} --action skip --json`,
    );
  });

  it('writes no NDJSON record under --plain; the failure still names the route', async () => {
    const projectDir = createHeadlessGitProject('headless-pending-plain');
    dirs.push(projectDir);
    writeMinimalHeadlessConfigYaml(projectDir);
    const sessionId = 'sess-headless-plain';
    ensureSessionDir(projectDir, sessionId);
    writeActive({ projectDir, sessionId });

    const task = makeTask({ id: 'T001' });
    const issue = buildContextOverflowRecoveryIssue({
      task,
      phase: 'implementing',
      createdAt: '2026-04-28T12:00:00.000Z',
    });
    const state = transition(
      {
        ...createInitialState('recover me'),
        phase: 'implementing',
        tasks: [task],
        plannerTool: 'claude-code',
        implementerTool: 'ollama',
      },
      { type: 'SET_PENDING_RECOVERY', issue },
    );
    saveState({ projectDir, sessionId }, state);

    const error = await runHeadless({
      prepared: preparedHeadlessExecution({
        projectDir,
        sessionId,
        feature: 'recover me',
        resumeState: state,
      }),
      plain: true,
      _planner: planner,
      _implementer: implementer,
    }).then(
      () => {
        throw new Error('runHeadless unexpectedly resolved');
      },
      (err: { exitCode?: number; message?: string }) => err,
    );

    expect(error).toMatchObject({ exitCode: 1 });
    expect(error.message).toContain('Seat down (context-overflow)');
    expect(stdoutChunks.join('')).not.toContain('recovery_required');
  });
});

describe('emitRecoveryAndFailIfPending — a usage-limit halt', () => {
  // The halt's stored words name no clock, so the line spells the reset when it is printed, in the
  // words the workflow header uses: dated only once the reset is not today.
  it.each([
    [new Date(2026, 6, 13, 9, 30), 'resets 17:00'],
    [new Date(2026, 6, 14, 9, 30), 'resets Jul 13, 17:00'],
  ])('printed at %s, names the reset as %j', (now, note) => {
    const message =
      'Ollama hit its usage limit. Wait for the limit to reset or change the BUILD tool, then continue.';
    const state = {
      ...createInitialState('recover me'),
      pendingRecovery: makeRecoveryIssue({
        reason: 'runner-usage-limit',
        message,
        resetAt: new Date(2026, 6, 13, 17).toISOString(),
      }),
    };
    vi.useFakeTimers({ toFake: ['Date'], now });
    try {
      expect(() =>
        emitRecoveryAndFailIfPending({
          projectDir: '/project',
          plain: false,
          reviewNone: false,
          state,
          sessionId: 'sess-limit',
          writeRecord: vi.fn(),
        }),
      ).toThrow(`Seat down (runner-usage-limit): ${message} (${note})\n`);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('emitRecoveryAndFailIfPending — a halt that offers Accept as is', () => {
  function haltLine(issue: Partial<RecoveryIssue>): string {
    const state = { ...createInitialState('accept me'), pendingRecovery: makeRecoveryIssue(issue) };
    try {
      emitRecoveryAndFailIfPending({
        projectDir: '/project',
        plain: false,
        reviewNone: false,
        state,
        sessionId: 'sess-accept',
        writeRecord: vi.fn(),
      });
    } catch (thrown) {
      if (thrown instanceof Error) return thrown.message;
    }
    throw new Error('the halt did not fail the run');
  }

  it('names the accept command after the continue line', () => {
    expect(
      haltLine({
        reason: 'review-failed',
        phase: 'final-review',
        message: 'Final review failed with 1 blocking finding',
        availableActions: ['revise', 'accept-as-is', 'end-run'],
        recommendedAction: 'revise',
      }),
    ).toBe(
      [
        'Needs you (review-failed): Final review failed with 1 blocking finding',
        'Recommended: revise',
        'Continue with: splitbrief continue sess-accept --project /project\nIn the terminal, choose Review again in the recovery panel.',
        'Accept as is: splitbrief continue sess-accept --project /project --action accept-as-is --json',
      ].join('\n'),
    );
  });

  it('names the accept of a review input that is too large by its own row', () => {
    expect(
      haltLine({
        reason: 'review-input-too-large',
        phase: 'final-review',
        message: 'The change is too large for the REVIEW seat',
        availableActions: ['accept-as-is', 'end-run'],
        recommendedAction: 'end-run',
      }),
    ).toBe(
      [
        'Seat down (review-input-too-large): The change is too large for the REVIEW seat',
        'Recommended: end-run',
        'Continue with: splitbrief continue sess-accept --project /project --action end-run --json',
        'Skip review with a note: splitbrief continue sess-accept --project /project --action accept-as-is --json',
      ].join('\n'),
    );
  });

  it('names no accept command on a halt that does not offer it', () => {
    expect(
      haltLine({
        reason: 'review-failed',
        phase: 'final-review',
        message: 'Final review failed with 1 blocking finding',
        availableActions: ['revise', 'end-run'],
        recommendedAction: 'revise',
      }),
    ).not.toContain('--action accept-as-is');
  });
});

describe('emitRecoveryAndFailIfPending — an answered partial Apply', () => {
  const partial = makeRecoveryIssue({
    reason: 'apply-partial',
    phase: 'complete',
    message: 'Apply stopped part way',
    availableActions: ['retry-same-worker', 'restore-backup', 'end-run'],
    recommendedAction: 'retry-same-worker',
  });

  it.each(['retry-same-worker', 'restore-backup'] as const)(
    'lets a partial Apply answered with %s reach the run, which carries it out',
    (selectedAction) => {
      const state = {
        ...createInitialState('apply me'),
        pendingRecovery: { ...partial, status: 'applying' as const, selectedAction },
      };
      expect(() =>
        emitRecoveryAndFailIfPending({
          projectDir: '/project',
          plain: false,
          reviewNone: false,
          state,
          sessionId: 'sess-apply',
          writeRecord: vi.fn(),
        }),
      ).not.toThrow();
    },
  );

  it('still stops on a partial Apply nobody answered, as a halt that needs you', () => {
    const state = { ...createInitialState('apply me'), pendingRecovery: partial };
    const writeRecord = vi.fn();
    expect(() =>
      emitRecoveryAndFailIfPending({
        projectDir: '/project',
        plain: false,
        reviewNone: false,
        state,
        sessionId: 'sess-apply',
        writeRecord,
      }),
    ).toThrow('Needs you (apply-partial): Apply stopped part way\nRecommended: retry-same-worker');
    expect(writeRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'recovery_required',
        halt: 'needs-you',
        reason: 'apply-partial',
      }),
      process.stdout,
    );
  });
});

describe('runHeadless — with a reviewer configured', () => {
  let stdoutChunks: string[];
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    stdoutChunks = [];
    stdoutSpy = mockStdoutWrite((chunk) => stdoutChunks.push(chunk));
  });

  afterEach(async () => {
    await settleTrackedWorkflows();
    stderrSpy.mockRestore();
    stdoutSpy.mockRestore();
    vi.clearAllMocks();
    for (const d of dirs) cleanupTempDir(d);
    dirs = [];
  });

  it('reports a resumed pending recovery before the workflow starts, reviewer or not', async () => {
    const projectDir = createHeadlessGitProject('headless-reviewer');
    dirs.push(projectDir);
    writeMinimalHeadlessConfigYaml(projectDir, { reviewerTool: 'codex' });
    const sessionId = 'sess-headless-reviewer';
    ensureSessionDir(projectDir, sessionId);
    writeActive({ projectDir, sessionId });

    const task = makeTask({ id: 'T001' });
    const state = transition(
      {
        ...createInitialState('review me'),
        phase: 'implementing',
        tasks: [task],
        plannerTool: 'claude-code',
        implementerTool: 'ollama',
      },
      {
        type: 'SET_PENDING_RECOVERY',
        issue: buildContextOverflowRecoveryIssue({
          task,
          phase: 'implementing',
          createdAt: '2026-04-28T12:00:00.000Z',
        }),
      },
    );
    saveState({ projectDir, sessionId }, state);

    const prepared = preparedHeadlessExecution({
      projectDir,
      sessionId,
      feature: 'review me',
      resumeState: state,
    });
    expect(prepared.config.reviewer).toMatchObject({ kind: 'cli', tool: 'codex' });

    await expect(
      runHeadless({
        prepared,
        _planner: makePlanner(),
        _implementer: makeImplementer(),
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining('Seat down (context-overflow)') });

    const lines = stdoutChunks
      .join('')
      .trim()
      .split('\n')
      .filter((line) => line.trim().startsWith('{'))
      .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
    expect(lines).toContainEqual(expect.objectContaining({ type: 'recovery_required' }));
  });

  async function runWithReviewNone(name: string, plain: boolean): Promise<string> {
    const projectDir = createHeadlessGitProject(name);
    dirs.push(projectDir);
    writeHeadlessConfigYaml(projectDir, [
      'version: 3',
      'planner:',
      '  kind: cli',
      '  tool: claude-code',
      'reviewer: none',
      'implementer:',
      '  kind: api',
      '  provider: ollama',
      '  service: ollama',
      '  offering: local',
      '  api_base: http://localhost:11434/v1',
      '  model: qwen2.5-coder:7b',
      '  context_length: 32768',
      'validation:',
      '  test_command: "true"',
      'workflow:',
      '  approve: none',
    ]);
    const sessionId = `sess-${name}`;
    ensureSessionDir(projectDir, sessionId);
    writeActive({ projectDir, sessionId });

    await runThroughStart({
      prepared: preparedHeadlessExecution({ projectDir, sessionId, feature: 'no review' }),
      ...(plain && { plain: true }),
      _planner: makePlanner({
        typedCall: typedCallFromTasks([
          makeTask({
            scope: { inBounds: ['src/hello.ts'], outOfBounds: ['everything else'] },
            evidence: ['src/hello.test.ts passes'],
            typeDefs: 'export type Hello = string;',
          }),
        ]),
      }),
      _implementer: makeImplementer(),
    });

    return stdoutChunks.join('');
  }

  it('one result follows REVIEW None', async () => {
    const stdout = await runWithReviewNone('headless-none-json', false);

    const records = stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
    expect(
      records.flatMap((record) => (record.type === 'event' ? [record.data] : [])),
    ).toContainEqual(expect.objectContaining({ type: 'workflow_complete', review: 'none' }));
    expect(records[0]).toMatchObject({
      type: 'readiness_report',
      sessionId: 'sess-headless-none-json',
    });
    expect(records.filter((record) => record.type === 'result')).toHaveLength(1);
    expect(records.at(-1)).toMatchObject({
      type: 'result',
      sessionId: 'sess-headless-none-json',
      outcome: 'success',
      exitCode: 0,
      status: { kind: 'ready-to-apply', override: false },
      reviewStatus: 'none',
    });
    expect(records.at(-2)).toMatchObject(
      expect.objectContaining({ type: 'ready_to_apply', override: false }),
    );
  }, 30_000);

  it('--plain None', async () => {
    const stdout = await runWithReviewNone('headless-none-plain', true);

    expect(stdout.split('\n')).toContain('review: none (REVIEW is None)');
  }, 30_000);

  it('runs the workflow through to the configured reviewer seat', async () => {
    const projectDir = createHeadlessGitProject('headless-reviewer-run');
    dirs.push(projectDir);
    writeHeadlessConfigYaml(projectDir, [
      'version: 3',
      'planner:',
      '  kind: cli',
      '  tool: claude-code',
      'reviewer:',
      '  kind: shell',
      '  command: /bin/cat',
      '  output_format: text',
      'implementer:',
      '  kind: api',
      '  provider: ollama',
      '  service: ollama',
      '  offering: local',
      '  api_base: http://localhost:11434/v1',
      '  model: qwen2.5-coder:7b',
      '  context_length: 32768',
      'validation:',
      '  end_checks: false',
      '  test_command: "true"',
      'workflow:',
      '  approve: none',
    ]);
    const sessionId = 'sess-headless-reviewer-run';
    ensureSessionDir(projectDir, sessionId);
    writeActive({ projectDir, sessionId });

    const prepared = preparedHeadlessExecution({
      projectDir,
      sessionId,
      feature: 'review me for real',
    });
    expect(prepared.purpose).toBe('new-workflow');
    expect(prepared.gates).toContainEqual(expect.objectContaining({ slot: { role: 'reviewer' } }));

    const planner = makePlanner({
      typedCall: typedCallFromTasks([
        makeTask({
          scope: { inBounds: ['src/hello.ts'], outOfBounds: ['everything else'] },
          evidence: ['src/hello.test.ts passes'],
          typeDefs: 'export type Hello = string;',
        }),
      ]),
    });

    // `/bin/cat` echoes the prompt back, so the verdict never parses: the review
    // fails after its repair and the run exits 1 with a seat-protocol-error recovery.
    const error = await runThroughStart({
      prepared,
      _planner: planner,
      _implementer: makeImplementer(),
    }).then(
      () => {
        throw new Error('runHeadless unexpectedly resolved');
      },
      (err: { exitCode?: number; message?: string }) => err,
    );
    expect(error).toMatchObject({
      exitCode: 1,
      message: expect.stringContaining('Seat down (seat-protocol-error)'),
    });

    const lines = stdoutChunks
      .join('')
      .trim()
      .split('\n')
      .filter((line) => line.trim().startsWith('{'))
      .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
    const events = lines.flatMap((line) => (line.type === 'event' ? [line.data] : []));
    expect(events).toContainEqual(expect.objectContaining({ type: 'workflow_started' }));
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'workflow_config', reviewerTool: 'shell' }),
    );
    expect(planner.review).not.toHaveBeenCalled();
    // The reviewer named no verdict, so nothing is settled: the run halts on the
    // review seat at the phase it can be re-entered on, with no review status.
    const halted = loadState({ projectDir, sessionId });
    expect(halted?.reviewStatus).toBeUndefined();
    expect(halted?.phase).toBe('final-review');
    expect(halted?.pendingRecovery).toMatchObject({
      reason: 'seat-protocol-error',
      seat: 'review',
    });
  }, 30_000);
});

describe('headless PLAN defaults', () => {
  const moduleQuestion = 'Which module should change?';
  const greetingQuestion = 'What greeting should it use?';
  const qa = [
    { question: moduleQuestion, answer: 'src/hello.ts' },
    { question: greetingQuestion, answer: 'Hello, world!' },
  ];
  const answer =
    '1. Which module should change?\nsrc/hello.ts\n\n2. What greeting should it use?\nHello, world!';
  const round: PlanResult = {
    kind: 'questions',
    questions: [
      {
        id: 'module',
        text: moduleQuestion,
        choices: ['src/other.ts', 'src/hello.ts'],
        default: 'src/hello.ts',
      },
      { id: 'greeting', text: greetingQuestion, choices: null, default: 'Hello, world!' },
    ],
  };
  let projectDir: string;
  let stdout: string[];
  const sessionId = 'headless-plan-defaults';

  beforeEach(() => {
    projectDir = createHeadlessGitProject('headless-plan-defaults');
    writeConfig(
      projectDir,
      makeConfig({
        reviewer: 'none',
        workflow: { approve: 'none', isolation: 'none' },
        validation: { testCommand: 'true', endChecks: false },
      }),
    );
    ensureSessionDir(projectDir, sessionId);
    stdout = [];
    mockStdoutWrite((chunk) => stdout.push(chunk));
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(async () => {
    await settleTrackedWorkflows();
    vi.restoreAllMocks();
    cleanupTempDir(projectDir);
  });

  function records() {
    return stdout
      .join('')
      .split('\n')
      .filter(Boolean)
      .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
  }

  function start(typedCall: Planner['typedCall'], plain = false, worker = makeImplementer()) {
    return runHeadless({
      prepared: preparedHeadlessExecution({
        projectDir,
        sessionId,
        feature: 'Change the greeting',
      }),
      plain,
      _planner: makePlanner({ typedCall }),
      _implementer: worker,
    });
  }

  it.each(['--json', '--plain'])('start %s takes both PLAN defaults in order', async (mode) => {
    const prompts: string[] = [];
    const plan = planFromTasks([makeTask()]);
    const typedCall = typedCallAnswering((prompt) => {
      prompts.push(prompt);
      return prompts.length === 1 ? round : plan;
    });

    await start(typedCall, mode === '--plain');

    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain(`User:\n${answer}`);
    expect(loadState({ projectDir, sessionId })).toMatchObject({
      phase: 'complete',
      plan: { summary: plan.summary },
      userAnswers: [{ answer }],
    });
    expect(loadState({ projectDir, sessionId })?.decideForMe).toBeUndefined();
    if (mode === '--json') {
      expect(records()).toContainEqual(
        expect.objectContaining({
          type: 'event',
          data: expect.objectContaining({ type: 'user_message', qa }),
        }),
      );
    }
  });

  it('headless answers round two and halts on round three', async () => {
    const prompts: string[] = [];
    const typedCall = typedCallAnswering((prompt) => {
      prompts.push(prompt);
      const number = prompts.length;
      return {
        kind: 'questions',
        questions: [
          {
            id: `round-${number}`,
            text: `Round ${number}?`,
            choices: null,
            default: `answer ${number}`,
          },
        ],
      };
    });

    await expect(start(typedCall)).rejects.toMatchObject({
      exitCode: 1,
      message: expect.stringContaining('plan-questions-exhausted'),
    });

    expect(prompts).toHaveLength(3);
    expect(prompts[1]).toContain('User:\n1. Round 1?\nanswer 1');
    expect(prompts[2]).toContain('User:\n1. Round 2?\nanswer 2');
    const state = loadState({ projectDir, sessionId });
    expect(state?.pendingRecovery).toMatchObject({
      reason: 'plan-questions-exhausted',
      details: ['Round 3?'],
    });
    expect(state?.pendingPlannerConversation?.answers.map(({ answer }) => answer)).toEqual([
      '1. Round 1?\nanswer 1',
      '1. Round 2?\nanswer 2',
    ]);
    expect(
      records().flatMap((record) =>
        record.type === 'event' && record.data.type === 'user_message'
          ? (record.data.qa ?? [])
          : [],
      ),
    ).toEqual([
      { question: 'Round 1?', answer: 'answer 1' },
      { question: 'Round 2?', answer: 'answer 2' },
    ]);
  });

  it('failed PLAN call after defaults preserves the answered round and reports the seat failure', async () => {
    const prompts: string[] = [];
    const ref = { projectDir, sessionId };
    const savedWhileCalling: (WorkflowState | null)[] = [];
    const typedCall = typedCallAnswering((prompt) => {
      prompts.push(prompt);
      if (prompts.length === 1) return round;
      savedWhileCalling.push(loadState(ref));
      throw new Error('Planner process refused the call');
    });

    await expect(start(typedCall)).rejects.toMatchObject({
      exitCode: 1,
      message: expect.stringContaining('Planner process refused the call'),
    });

    expect(prompts[1]).toContain(`User:\n${answer}`);
    const answered = { pendingPlannerConversation: { answered: true, answers: [{ answer }] } };
    expect(savedWhileCalling[0]).toMatchObject(answered);
    expect(loadState(ref)).toMatchObject({
      ...answered,
      pendingRecovery: { reason: 'planner-call-failed', seat: 'plan' },
    });
    const output = records();
    const reply = output.findIndex(
      (record) =>
        record.type === 'event' &&
        record.data.type === 'user_message' &&
        record.data.text === answer,
    );
    const failure = output.findIndex((record) => record.type === 'recovery_required');
    expect(output[reply]).toMatchObject({ data: { qa } });
    expect(output[failure]).toMatchObject({ reason: 'planner-call-failed' });
    expect(failure).toBeGreaterThan(reply);
  });

  it('one result follows pending planner input', async () => {
    const state = {
      ...createInitialState('Change the greeting'),
      pendingPlannerConversation: {
        call: 'plan' as const,
        text: 'Which module?',
        questions: [{ id: 'module', type: 'input' as const, text: 'Which module?' }],
        answers: [],
        answered: false,
      },
    };
    saveState({ projectDir, sessionId }, state);
    await expect(
      runThroughStart({
        prepared: preparedHeadlessExecution({
          projectDir,
          sessionId,
          feature: state.feature,
          resumeState: state,
        }),
      }),
    ).rejects.toMatchObject({ exitCode: 1 });

    expect(records()).toEqual([
      expect.objectContaining({ type: 'readiness_report', sessionId }),
      expect.objectContaining({ type: 'input_required', sessionId }),
      expect.objectContaining({
        type: 'result',
        sessionId,
        outcome: 'error',
        exitCode: 1,
        status: { kind: 'open' },
      }),
    ]);
  });

  it('consult without a default still needs the operator', async () => {
    const question = 'Which value must the greeting contain?';
    const consult = vi.fn(() => ({
      answer: {
        action: 'ask-user' as const,
        diagnosis: 'The brief lacks the required greeting',
        question,
        whyOnlyUserCanAnswer: 'The greeting belongs to the user.',
        choices: null,
        default: null,
      },
    }));
    const worker = vi
      .fn()
      .mockResolvedValueOnce({ success: false, output: '', error: 'Greeting missing' })
      .mockResolvedValue({ success: true, output: 'code', usage: null });
    const typedCall = typedCallPlanAndReview(
      () => planFromTasks([makeTask()]),
      passingReviewVerdict,
      consult,
    );

    await expect(
      start(
        typedCall,
        false,
        makeImplementer({
          implement: worker,
          retry: worker,
        }),
      ),
    ).rejects.toMatchObject({
      exitCode: 1,
      message: expect.stringContaining(`Question: ${question}`),
    });

    expect(consult).toHaveBeenCalledOnce();
    expect(worker).toHaveBeenCalledOnce();
    expect(records()).toContainEqual(
      expect.objectContaining({
        type: 'recovery_required',
        reason: 'retry-exhausted',
        question,
      }),
    );
  });
});

describe('runHeadless — the run\u2019s terminal outcome sets the exit code', () => {
  let stdoutChunks: string[];
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  function records() {
    return stdoutChunks
      .join('')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
  }

  function expectResult(
    sessionId: string,
    exitCode: number | undefined,
    status: object,
    other: object = {},
  ) {
    const output = records();
    expect(output[0]).toMatchObject({ type: 'readiness_report', sessionId });
    expect(output.filter((record) => record.type === 'result')).toHaveLength(1);
    expect(output.at(-1)).toMatchObject({
      type: 'result',
      sessionId,
      outcome: exitCode === 0 ? 'success' : 'error',
      exitCode,
      status,
      ...other,
    });
    return output.slice(1, -1);
  }

  beforeEach(() => {
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    stdoutChunks = [];
    stdoutSpy = mockStdoutWrite((chunk) => stdoutChunks.push(chunk));
    skipTheRun.enabled = true;
  });

  afterEach(async () => {
    await settleTrackedWorkflows();
    skipTheRun.enabled = false;
    skipTheRun.signal = undefined;
    process.exitCode = undefined;
    stderrSpy.mockRestore();
    stdoutSpy.mockRestore();
    for (const d of dirs) cleanupTempDir(d);
    dirs = [];
  });

  function seedFinishedSession(
    name: string,
    state: Partial<WorkflowState>,
  ): { projectDir: string; sessionId: string } {
    const projectDir = createHeadlessGitProject(name);
    dirs.push(projectDir);
    writeMinimalHeadlessConfigYaml(projectDir);
    const sessionId = `sess-${name}`;
    ensureSessionDir(projectDir, sessionId);
    writeActive({ projectDir, sessionId });
    saveState(
      { projectDir, sessionId },
      { ...createInitialState('finish me'), phase: 'complete', ...state },
    );
    return { projectDir, sessionId };
  }

  async function runAndCatch(projectDir: string, sessionId: string) {
    return runThroughStart({
      prepared: preparedHeadlessExecution({ projectDir, sessionId, feature: 'finish me' }),
    }).then(
      () => {
        throw new Error('runHeadless unexpectedly resolved');
      },
      (err: { exitCode?: number; message?: string }) => err,
    );
  }

  it('one result follows failed review', async () => {
    const { projectDir, sessionId } = seedFinishedSession('review-failed', {
      reviewStatus: 'failed',
    });
    saveSummary(
      { projectDir, sessionId },
      {
        id: sessionId,
        feature: 'finish me',
        startedAt: Date.now(),
        completedAt: Date.now(),
        stateVersion: 4,
        status: 'complete',
        summary: makeSummary({ review: { verdict: 'fail', critical: 2, warnings: 0, notes: 0 } }),
      },
    );

    const error = await runAndCatch(projectDir, sessionId);

    expect(error).toMatchObject({
      exitCode: 1,
      message: 'Final review failed with 2 blocking findings; see review.md',
    });
    expect(
      expectResult(sessionId, error.exitCode, { kind: 'open' }, { reviewStatus: 'failed' }),
    ).toContainEqual({
      type: 'final_review_failed',
      sessionId,
      blocking: 2,
    });
  });

  it('one result follows incomplete review', async () => {
    const { projectDir, sessionId } = seedFinishedSession('review-incomplete', {
      phase: 'final-review',
    });

    const error = await runAndCatch(projectDir, sessionId);

    expect(error).toMatchObject({
      exitCode: 1,
      message: 'Final review did not pass \u2014 workflow is incomplete.',
    });
    expect(expectResult(sessionId, error.exitCode, { kind: 'open' })).toEqual([
      { type: 'final_review_incomplete', sessionId },
    ]);
  });

  it('cancelled session exits 1', async () => {
    const { projectDir, sessionId } = seedFinishedSession('cancelled', {});
    saveSummary(
      { projectDir, sessionId },
      {
        id: sessionId,
        feature: 'finish me',
        startedAt: Date.now(),
        completedAt: Date.now(),
        stateVersion: 4,
        status: 'ended',
        summary: null,
      },
    );

    const error = await runAndCatch(projectDir, sessionId);

    expect(error).toMatchObject({ exitCode: 1, message: 'Workflow was cancelled.' });
  });

  it('one result follows a completed checkout', async () => {
    const { projectDir, sessionId } = seedFinishedSession('checkout-complete', {
      reviewStatus: 'passed',
      workspace: { kind: 'checkout', path: '/checkout', base: { snapshotId: 'base', head: null } },
    });
    await runThroughStart({
      prepared: preparedHeadlessExecution({ projectDir, sessionId, feature: 'finish me' }),
    });
    expect(
      expectResult(sessionId, 0, { kind: 'closed', as: 'complete' }, { reviewStatus: 'passed' }),
    ).toEqual([]);
  });

  it.each(['worktree', 'staged-copy'] as const)('one result follows a ready %s', async (kind) => {
    const { projectDir, sessionId } = seedFinishedSession('ready', {
      reviewStatus: 'passed',
      workspace: {
        kind,
        path: '/nonexistent/splitbrief-ready-workspace',
        base: { snapshotId: 'workspace-base', head: null },
      },
    });
    saveSummary(
      { projectDir, sessionId },
      {
        id: sessionId,
        feature: 'finish me',
        startedAt: Date.now(),
        completedAt: null,
        stateVersion: 4,
        status: 'open',
        summary: null,
      },
    );

    await runThroughStart({
      prepared: preparedHeadlessExecution({ projectDir, sessionId, feature: 'finish me' }),
    });

    expect(stderrSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('')).toContain(
      [
        `Run ${sessionId} is ready to apply.`,
        `Apply with: splitbrief continue ${sessionId} --project ${projectDir} --action apply --json`,
        `Discard with: splitbrief continue ${sessionId} --project ${projectDir} --action discard --json`,
      ].join('\n'),
    );
    expect(expectResult(sessionId, 0, { kind: 'ready-to-apply', override: false })).toEqual([
      {
        type: 'ready_to_apply',
        sessionId,
        override: false,
        applyCommand: `splitbrief continue ${sessionId} --project ${projectDir} --action apply --json`,
        discardCommand: `splitbrief continue ${sessionId} --project ${projectDir} --action discard --json`,
      },
    ]);
  });

  it('one result follows accepted-as-is with a failed verdict', async () => {
    const { projectDir, sessionId } = seedFinishedSession('ready-override', {
      reviewStatus: 'failed',
      acceptedAsIs: {
        at: '2026-09-01T00:00:00.000Z',
        findings: ['F1'],
        note: 'The old error type is public API',
        by: 'planner',
      },
      workspace: {
        kind: 'worktree',
        path: '/nonexistent/splitbrief-ready-workspace',
        base: { snapshotId: 'workspace-base', head: null },
      },
    });

    const error = await runAndCatch(projectDir, sessionId);

    expect(error).toMatchObject({
      exitCode: 1,
      message: 'Final review failed with 0 blocking findings; see review.md',
    });
    expect(stderrSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('')).toContain(
      [
        `Run ${sessionId} is ready to apply.`,
        `Apply with: splitbrief continue ${sessionId} --project ${projectDir} --action apply-as-is --json`,
        `Discard with: splitbrief continue ${sessionId} --project ${projectDir} --action discard --json`,
      ].join('\n'),
    );
    expect(
      expectResult(
        sessionId,
        error.exitCode,
        { kind: 'ready-to-apply', override: true },
        { reviewStatus: 'failed' },
      ),
    ).toEqual([
      {
        type: 'ready_to_apply',
        sessionId,
        override: true,
        applyCommand: `splitbrief continue ${sessionId} --project ${projectDir} --action apply-as-is --json`,
        discardCommand: `splitbrief continue ${sessionId} --project ${projectDir} --action discard --json`,
      },
      {
        type: 'final_review_failed',
        sessionId,
        blocking: 0,
        accepted: { by: 'planner', note: 'The old error type is public API' },
      },
    ]);
  });

  it.each(['checkout', 'no-workspace'] as const)(
    'a legacy %s run accepted by the user exits successfully',
    async (kind) => {
      const { projectDir, sessionId } = seedFinishedSession(`accepted-${kind}`, {
        reviewStatus: 'failed',
        acceptedAsIs: { at: '2026-09-01T00:00:00.000Z', findings: ['F1'] },
        ...(kind === 'checkout' && {
          workspace: {
            kind: 'checkout',
            path: '/checkout',
            base: { snapshotId: 'base', head: null },
          },
        }),
      });
      await runThroughStart({
        prepared: preparedHeadlessExecution({ projectDir, sessionId, feature: 'finish me' }),
      });
      expect(
        expectResult(
          sessionId,
          0,
          { kind: 'closed', as: 'complete', acceptedBy: 'user' },
          { reviewStatus: 'accepted' },
        ),
      ).toEqual([]);
    },
  );

  it('a legacy workspace accepted by the user keeps the red checks and requires Apply as is', async () => {
    const redChecks = [
      { id: 'V1', command: 'npm test', lastLine: 'Error: 2 specs failed' },
      { id: 'K004', lastLine: 'src/a.ts(3,1): TS2322' },
    ];
    const { projectDir, sessionId } = seedFinishedSession('accepted-red-checks', {
      reviewStatus: 'failed',
      acceptedAsIs: { at: '2026-09-01T00:00:00.000Z', findings: ['F1'], redChecks },
      workspace: {
        kind: 'worktree',
        path: '/nonexistent/splitbrief-ready-workspace',
        base: { snapshotId: 'workspace-base', head: null },
      },
    });

    await runThroughStart({
      prepared: preparedHeadlessExecution({ projectDir, sessionId, feature: 'finish me' }),
    });
    expect(loadState({ projectDir, sessionId })?.acceptedAsIs?.redChecks).toEqual(redChecks);
    expect(
      expectResult(
        sessionId,
        0,
        { kind: 'ready-to-apply', override: true, acceptedBy: 'user' },
        { reviewStatus: 'accepted' },
      ),
    ).toEqual([
      {
        type: 'ready_to_apply',
        sessionId,
        override: true,
        applyCommand: `splitbrief continue ${sessionId} --project ${projectDir} --action apply-as-is --json`,
        discardCommand: `splitbrief continue ${sessionId} --project ${projectDir} --action discard --json`,
      },
    ]);
  });

  it('one result follows failed workflow', async () => {
    const { projectDir, sessionId } = seedFinishedSession('failed', {
      phase: 'implementing',
      lastFailure: {
        step: { kind: 'planner', call: 'plan' },
        message: 'Planning failed.',
        at: '2026-09-01T00:00:00.000Z',
      },
    });

    const error = await runAndCatch(projectDir, sessionId);

    expect(error).toMatchObject({
      exitCode: 1,
      message: 'Workflow failed \u2014 see the error output above.',
    });
    expect(expectResult(sessionId, error.exitCode, { kind: 'open' })).toEqual([
      { type: 'error', message: `Session ${sessionId} failed.` },
    ]);
  });

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)('%s closes this invocation as stopped with exit %i', async (signal, code) => {
    const { projectDir, sessionId } = seedFinishedSession(`signal-${signal}`, {
      phase: 'implementing',
    });
    skipTheRun.signal = signal;

    await runThroughStart({
      prepared: preparedHeadlessExecution({ projectDir, sessionId, feature: 'finish me' }),
    });

    expect(process.exitCode).toBe(code);
    expect(stderrSpy.mock.calls.map(([chunk]: [unknown]) => String(chunk))).toEqual([
      `Run ${sessionId} stopped. Continue with: splitbrief continue ${sessionId} --project ${projectDir} --json\n`,
    ]);
    expect(records()).toEqual([
      expect.objectContaining({ type: 'readiness_report', sessionId }),
      { type: 'result', sessionId, outcome: 'stopped', exitCode: code, status: { kind: 'open' } },
    ]);
  });

  const STOPPED_EARLY = 'Workflow did not complete \u2014 the run stopped early.';

  it.each([
    ['stopped', { status: 'open', stop: 'stopped' }, 'stopped', STOPPED_EARLY],
    ['waiting', { status: 'open', stop: 'waiting-for-you' }, 'waiting for you', STOPPED_EARLY],
    ['ended', { status: 'ended' }, 'ended', 'Workflow was cancelled.'],
  ] as const)(
    'a %s run with no recorded failure names its status in the words the session list uses',
    async (name, row, word, message) => {
      const { projectDir, sessionId } = seedFinishedSession(name, { phase: 'implementing' });
      saveSummary(
        { projectDir, sessionId },
        {
          id: sessionId,
          feature: 'finish me',
          startedAt: Date.now(),
          completedAt: null,
          stateVersion: 4,
          ...row,
          summary: null,
        },
      );

      const error = await runAndCatch(projectDir, sessionId);

      expect(error).toMatchObject({ exitCode: 1, message });
      expect(expectResult(sessionId, error.exitCode, { kind: 'open' })).toEqual([
        { type: 'error', message: `Session ${sessionId} did not complete (status: ${word}).` },
      ]);
    },
  );
});

describe('runHeadless — a failure in a session folder that takes no new file', () => {
  let stdoutChunks: string[];
  let stderrChunks: string[];

  beforeEach(() => {
    stdoutChunks = [];
    stderrChunks = [];
    mockStdoutWrite((chunk) => stdoutChunks.push(chunk));
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });
  });

  afterEach(async () => {
    await settleTrackedWorkflows();
    vi.restoreAllMocks();
    for (const d of dirs) cleanupTempDir(d);
    dirs = [];
  });

  type Origin = 'brief' | 'planning' | 'halt' | 'final review';

  // Each origin takes the folder's write access away at its own moment, so the
  // failure it ends on is the state write that comes next.
  function seatsFor(origin: Origin, readOnly: () => void) {
    const plan = () => planFromTasks([makeTask({ id: 'T001' })]);
    if (origin === 'planning')
      return {
        _planner: makePlanner({
          typedCall: typedCallAnswering(() => {
            readOnly();
            return plan();
          }),
        }),
      };
    if (origin === 'halt')
      return {
        _planner: makePlanner({
          typedCall: typedCallAnswering(() => {
            readOnly();
            throw new Error('planner down');
          }),
        }),
      };
    if (origin === 'final review')
      return {
        _planner: makePlanner({
          typedCall: typedCallPlanAndReview(plan, (prompt) => {
            readOnly();
            return passingReviewVerdict(prompt);
          }),
        }),
      };
    return {
      _implementer: makeImplementer({
        implement: vi.fn().mockImplementation(async () => {
          readOnly();
          return { success: true, output: '', usage: null };
        }),
      }),
    };
  }

  async function runReadOnly(name: string, plain: boolean, origin: Origin) {
    const projectDir = createHeadlessGitProject(name);
    dirs.push(projectDir);
    writeHeadlessConfigYaml(projectDir, [
      'version: 3',
      'planner:',
      '  kind: cli',
      '  tool: claude-code',
      'implementer:',
      '  kind: api',
      '  provider: ollama',
      '  service: ollama',
      '  offering: local',
      '  api_base: http://localhost:11434/v1',
      '  model: qwen2.5-coder:7b',
      '  context_length: 32768',
      'validation:',
      '  end_checks: false',
      '  test_command: "true"',
      'workflow:',
      '  approve: none',
    ]);
    const sessionId = `sess-${name}`;
    ensureSessionDir(projectDir, sessionId);
    writeActive({ projectDir, sessionId });
    const dir = sessionDir(projectDir, sessionId);
    const error = await runThroughStart({
      prepared: preparedHeadlessExecution({ projectDir, sessionId, feature: 'read only' }),
      plain,
      _planner: makePlanner({ typedCall: typedCallFromTasks([makeTask({ id: 'T001' })]) }),
      _implementer: makeImplementer(),
      ...seatsFor(origin, () => chmodSync(dir, 0o555)),
    })
      .then(
        () => {
          throw new Error('runHeadless unexpectedly resolved');
        },
        (err: { exitCode?: number; message?: string }) => err,
      )
      .finally(() => chmodSync(dir, 0o755));
    const stateCause = `Could not save the run state: permission denied · .splitbrief/sessions/${sessionId}/state.json`;
    // The planning origin fails first on plan.json, the run file the plan goes to.
    const cause =
      origin === 'planning'
        ? `Could not save a run file: permission denied · .splitbrief/sessions/${sessionId}/plan.json`
        : stateCause;
    return {
      error,
      sessionId,
      cause,
      stateCause,
      // The run sets the debug log up itself, at .splitbrief/logs/debug.log of the project.
      logged: loggedDiagnostics(join(projectDir, SPLITBRIEF_DIR, 'logs')),
      stderr: stderrChunks.join(''),
      stdout: stdoutChunks.join(''),
    };
  }

  const origins: readonly Origin[] = ['brief', 'planning', 'halt', 'final review'];

  it.each(origins)(
    '--plain prints the cause and exits as failed: %s',
    async (origin) => {
      const run = await runReadOnly(`read-only-plain-${origin.replace(' ', '-')}`, true, origin);

      expect(run.error).toMatchObject({
        exitCode: 1,
        message: 'Workflow failed \u2014 see the error output above.',
      });
      expect(run.stderr.split('\n')).toContain(run.cause);
      expect(run.logged).toContainEqual(
        expect.stringContaining(`Could not record why the run failed: ${run.stateCause}`),
      );
      expect(run.stderr).toContain(
        `Could not save the run summary: permission denied · .splitbrief/sessions/${run.sessionId}/summary.json`,
      );
      expect(`${run.stderr}${run.stdout}`).not.toMatch(/EACCES|\.tmp\./);
    },
    30_000,
  );

  it.each(origins)(
    '--json records the failed status after the cause: %s',
    async (origin) => {
      const run = await runReadOnly(`read-only-json-${origin.replace(' ', '-')}`, false, origin);
      const records = run.stdout
        .trim()
        .split('\n')
        .filter((line) => line.trim().startsWith('{'))
        .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));

      expect(run.error).toMatchObject({
        exitCode: 1,
        message: 'Workflow failed \u2014 see the error output above.',
      });
      expect(records).toContainEqual({
        type: 'event',
        data: expect.objectContaining({ type: 'error', message: run.cause }),
      });
      expect(records.at(-2)).toEqual({
        type: 'error',
        message: `Session ${run.sessionId} failed.`,
      });
      expect(records.at(-1)).toMatchObject({
        type: 'result',
        sessionId: run.sessionId,
        outcome: 'error',
        exitCode: 1,
      });
      expect(`${run.stderr}${run.stdout}`).not.toMatch(/EACCES|\.tmp\./);
    },
    30_000,
  );
});

describe('runHeadless — the seat-down policy and the record', () => {
  let stdoutChunks: string[];
  let stdoutSpy: ReturnType<typeof mockStdoutWrite>;

  beforeEach(() => {
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    stdoutChunks = [];
    stdoutSpy = mockStdoutWrite((chunk) => stdoutChunks.push(chunk));
    skipTheRun.enabled = true;
  });

  afterEach(async () => {
    await settleTrackedWorkflows();
    skipTheRun.enabled = false;
    skipTheRun.onRun = undefined;
    stderrSpy.mockRestore();
    stdoutSpy.mockRestore();
    vi.clearAllMocks();
    for (const d of dirs) cleanupTempDir(d);
    dirs = [];
  });

  function records() {
    return stdoutChunks
      .join('')
      .trim()
      .split('\n')
      .filter((line) => line.trim().startsWith('{'))
      .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
  }

  async function retainedSession(name: string, state: WorkflowState) {
    const projectDir = createHeadlessGitProject(name);
    dirs.push(projectDir);
    const sessionId = `sess-${name}`;
    const ref = { projectDir, sessionId };
    ensureSessionDir(projectDir, sessionId);
    writeMinimalHeadlessConfigYaml(projectDir);
    const base = await createSnapshot({ ...ref, phase: 'manual', name: 'workspace-base' });
    const isolation = createRunIsolation({ ...ref, strategy: 'staged-copy', onFallback: () => {} });
    const workspace = await isolation.acquire({
      role: 'implementer',
      config: makeConfig(),
      brief: makeAttemptBrief(),
    });
    await workspace.retain?.();
    await isolation.dispose();
    const retained = {
      ...state,
      workspace: {
        kind: 'staged-copy' as const,
        path: workspace.projectDir,
        base: { snapshotId: base.manifest.id, head: workspace.snapshot.head },
      },
    };
    saveState(ref, retained);
    return { ref, state: retained };
  }

  it.each([
    ['malformed', 'halt'],
    ['unreadable', 'halt'],
    ['malformed', 'failure'],
    ['unreadable', 'failure'],
  ] as const)(
    'reports the retained %s record diagnostic and preserves the %s report',
    async (record, outcome) => {
      const { ref, state } = await retainedSession(
        `headless-${record}-${outcome}`,
        makeImplState([], {
          ...(outcome === 'halt' && { pendingRecovery: makeRecoveryIssue() }),
          ...(outcome === 'failure' && {
            lastFailure: {
              message: 'call failed',
              step: { kind: 'review', cycle: 0 },
              at: '2026-10-10T00:00:00.000Z',
            },
          }),
        }),
      );
      const path = join(sessionDir(ref.projectDir, ref.sessionId), 'retained-workspace.json');
      if (record === 'malformed') writeFileSync(path, '{invalid');
      else chmodSync(path, 0o000);
      await expect(readWorkspaceRecord(ref)).rejects.toThrow(
        record === 'malformed' ? 'The stopped workspace could not be verified.' : 'EACCES',
      );
      await expect(
        runHeadless({
          prepared: preparedHeadlessExecution({
            ...ref,
            feature: state.feature,
            resumeState: state,
          }),
        }),
      ).rejects.toMatchObject({ exitCode: 1 });
      expect(records()).toContainEqual(
        expect.objectContaining({
          type: 'event',
          data: expect.objectContaining({
            type: 'error',
            message:
              record === 'malformed'
                ? 'The stopped workspace could not be verified. Its files were left in place; automatic continuation is blocked.'
                : `Could not read the kept workspace record: permission denied · ${relative(ref.projectDir, path)}`,
          }),
        }),
      );
      expect(
        records().filter(
          (record) =>
            record.type === 'event' &&
            record.data.type === 'warning' &&
            record.data.message.startsWith('Workspace kept at '),
        ),
      ).toEqual([]);
      expect(records()).toContainEqual(
        expect.objectContaining({ type: outcome === 'halt' ? 'recovery_required' : 'error' }),
      );
    },
  );

  it.each(['retry-same-worker', 'restore-backup'] as const)(
    'does not publish retention before an answered Apply %s continues',
    async (selectedAction) => {
      skipTheRun.enabled = false;
      const { ref, state } = await retainedSession(
        `headless-answered-${selectedAction}`,
        makeImplState([], {
          phase: 'complete',
          reviewStatus: 'passed',
          pendingRecovery: makeRecoveryIssue({
            reason: 'apply-partial',
            phase: 'complete',
            status: 'applying',
            selectedAction,
            availableActions: ['retry-same-worker', 'restore-backup', 'end-run'],
            recommendedAction: 'retry-same-worker',
          }),
        }),
      );
      const outcome = await runHeadless({
        prepared: preparedHeadlessExecution({ ...ref, feature: state.feature, resumeState: state }),
        _planner: makePlanner(),
      }).then(
        () => ({ ok: true }),
        (error: unknown) => ({ ok: false, error }),
      );
      expect(outcome.ok).toBe(selectedAction === 'retry-same-worker');
      const emitted = records();
      const resumedAt = emitted.findIndex(
        (record) => record.type === 'event' && record.data.type === 'workflow_resumed',
      );
      expect(resumedAt).toBeGreaterThan(-1);
      const noticesAtEntry = emitted
        .slice(0, resumedAt)
        .flatMap((record) =>
          record.type === 'event' &&
          record.data.type === 'warning' &&
          record.data.message.startsWith('Workspace kept at ')
            ? [record.data.message]
            : [],
        );
      expect(noticesAtEntry).toEqual([]);
      const messages = records().flatMap((record) =>
        record.type === 'event' &&
        record.data.type === 'warning' &&
        record.data.message.startsWith('Workspace kept at ')
          ? [record.data.message]
          : [],
      );
      expect(messages).toEqual(
        selectedAction === 'restore-backup'
          ? [
              `Workspace kept at ${state.workspace.path} for Continue, with its private CLI state and caches.`,
            ]
          : [],
      );
    },
  );

  it('reports an unverifiable retained workspace in plain mode before the halt', async () => {
    const { ref, state } = await retainedSession(
      'headless-plain-invalid-retention',
      makeImplState([], {
        pendingRecovery: makeRecoveryIssue(),
      }),
    );
    writeFileSync(
      join(sessionDir(ref.projectDir, ref.sessionId), 'retained-workspace.json'),
      '{invalid',
    );
    await expect(
      runHeadless({
        prepared: preparedHeadlessExecution({ ...ref, feature: state.feature, resumeState: state }),
        plain: true,
      }),
    ).rejects.toMatchObject({ exitCode: 1 });
    expect(stderrSpy.mock.calls.map((call: unknown[]) => String(call[0]).trim())).toContain(
      'The stopped workspace could not be verified. Its files were left in place; automatic continuation is blocked.',
    );
    expect(records()).toEqual([]);
  });

  function seedAutoSwitchSession(name: string) {
    const projectDir = createHeadlessGitProject(name);
    dirs.push(projectDir);
    const sessionId = `sess-${name}`;
    ensureSessionDir(projectDir, sessionId);
    writeActive({ projectDir, sessionId });
    writeConfig(
      projectDir,
      makeConfig({
        implementer: { kind: 'cli', tool: 'opencode', fallback: { tool: 'claude-code' } },
      }),
    );
    const configRevision = readConfigDocument(projectDir).revision?.rawSha256;
    const task = makeTask({ id: 'T001' });
    const state = makeImplState([task], {
      pendingRecovery: makeRecoveryIssue({
        reason: 'runner-usage-limit',
        taskId: task.id,
        affectedTaskIds: [task.id],
        availableActions: ['retry-same-worker', 'switch-seat', 'end-run'],
        recommendedAction: 'switch-seat',
        switchSeat: {
          seat: 'build',
          candidates: [{ tool: 'claude-code' }],
          ...(configRevision !== undefined && {
            auto: { candidate: { tool: 'claude-code' }, configRevision },
          }),
        },
      }),
    });
    saveState({ projectDir, sessionId }, state);
    return { projectDir, sessionId, state };
  }

  it('names the halt, cause, provider words, request id, reset and fallback', () => {
    const runner = makeConfig({ implementer: { kind: 'cli', tool: 'codex' } }).implementer;
    const issue = buildSeatDownIssue({
      seat: 'build',
      runner,
      classification: { class: 'account', cause: 'balance' },
      words: 'provider.quota: Insufficient Balance',
      requestId: 'req_123',
      resetAt: new Date('2026-04-28T18:00:00.000Z'),
      seatSwap: {
        seat: 'build',
        currentTool: 'codex',
        detectedTools: [],
        fallback: { tool: 'claude-code', model: 'sonnet' },
      },
      task: makeTask({ id: 'T001' }),
      phase: 'implementing',
      createdAt: '2026-04-28T12:00:00.000Z',
    });
    const state = {
      ...createInitialState('recover me'),
      phase: 'implementing' as const,
      pendingRecovery: issue,
    };
    const writeRecord = vi.fn();

    expect(() =>
      emitRecoveryAndFailIfPending({
        projectDir: '/project',
        plain: false,
        reviewNone: false,
        state,
        sessionId: 'sess-record',
        writeRecord,
      }),
    ).toThrow(/Seat down/);

    expect(writeRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'recovery_required',
        halt: 'seat-down',
        reason: 'runner-usage-limit',
        cause: 'balance',
        providerMessage: 'provider.quota: Insufficient Balance',
        requestId: 'req_123',
        resetAt: '2026-04-28T18:00:00.000Z',
        fallback: expect.stringContaining('Claude'),
      }),
      process.stdout,
    );
  });

  it('shows the question nobody answered in the record and the halt line', () => {
    const question = 'Which value should beta export?';
    const issue = buildRetryExhaustedRecoveryIssue({
      task: makeTask({ id: 'T002' }),
      validationSummary: 'expected 1 to be 2',
      attempts: 3,
      allowRetryOverride: true,
      question,
      createdAt: '2026-04-28T12:00:00.000Z',
    });
    const state = {
      ...createInitialState('recover me'),
      phase: 'implementing' as const,
      pendingRecovery: issue,
    };
    const writeRecord = vi.fn();

    expect(() =>
      emitRecoveryAndFailIfPending({
        projectDir: '/project',
        plain: false,
        reviewNone: false,
        state,
        sessionId: 'sess-question',
        writeRecord,
      }),
    ).toThrow(
      `Needs you (retry-exhausted): T002 needs your answer\nQuestion: ${question}\nRecommended: retry-same-worker`,
    );
    expect(writeRecord).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'recovery_required', question }),
      process.stdout,
    );
  });

  it.each([
    ['the planner', 'planner', 'Planner said'],
    ["an older run's reviewer", 'reviewer', 'Reviewer said'],
  ] as const)(
    'shows the reason %s gave for a brief that cannot be done in the record and the halt line',
    (_name, by, said) => {
      const reason = 'The SDK has no payment API.';
      const built = buildRetryExhaustedRecoveryIssue({
        task: makeTask({ id: 'T002' }),
        validationSummary: 'expected 1 to be 2',
        attempts: 3,
        allowRetryOverride: true,
        cannot: reason,
        createdAt: '2026-04-28T12:00:00.000Z',
      });
      // An older run saved the issue its reviewer raised on a fix task.
      const issue =
        by === 'planner'
          ? built
          : {
              ...built,
              message: 'T002: the reviewer says it cannot be done',
              facts: { ...built.facts, cannotBy: by },
            };
      const state = {
        ...createInitialState('recover me'),
        phase: 'implementing' as const,
        pendingRecovery: issue,
      };
      const writeRecord = vi.fn();

      expect(() =>
        emitRecoveryAndFailIfPending({
          projectDir: '/project',
          plain: false,
          reviewNone: false,
          state,
          sessionId: 'sess-cannot',
          writeRecord,
        }),
      ).toThrow(
        `Needs you (retry-exhausted): T002: the ${by} says it cannot be done\n${said}: ${reason}\nRecommended: skip-current-task`,
      );
      expect(writeRecord).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'recovery_required', cannot: reason }),
        process.stdout,
      );
    },
  );

  function seedDecidedSession(name: string, pendingRecovery: WorkflowState['pendingRecovery']) {
    const projectDir = createHeadlessGitProject(name);
    dirs.push(projectDir);
    const ref = { projectDir, sessionId: `sess-${name}` };
    ensureSessionDir(projectDir, ref.sessionId);
    writeMinimalHeadlessConfigYaml(projectDir);
    const state = makeImplState([makeTask({ id: 'T001' }), makeTask({ id: 'T002' })], {
      pendingRecovery,
      decideForMe: true,
    });
    saveState(ref, state);
    return { ref, state };
  }

  it.each([false, true])(
    'a continue after Decide for me skips the brief the planner cannot do (plain: %s)',
    async (plain) => {
      const { ref, state } = seedDecidedSession(
        `headless-decided-cannot-${plain}`,
        buildRetryExhaustedRecoveryIssue({
          task: makeTask({ id: 'T001' }),
          validationSummary: 'expected 1 to be 2',
          attempts: 3,
          allowRetryOverride: true,
          cannot: 'The SDK has no payment API.',
          createdAt: '2026-04-28T12:00:00.000Z',
        }),
      );
      const outcome = await runHeadless({
        prepared: preparedHeadlessExecution({ ...ref, feature: state.feature, resumeState: state }),
        plain,
      }).then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(String(outcome)).not.toContain('Needs you');
      expect(records().some((record) => record.type === 'recovery_required')).toBe(false);
      const saved = loadState(ref);
      expect(saved?.pendingRecovery).toBeUndefined();
      expect(saved?.tasks.map((task) => task.status)).toEqual(['skipped', 'pending']);
    },
  );

  it.each([
    ['unset', undefined, 'waits for the reset'],
    ['halt', 'halt', 'stops on the halt'],
  ] as const)(
    'a continue after Decide for me on a seat down with --on-seat-down %s %s',
    async (_label, onSeatDown, _outcome) => {
      const { ref, state } = seedDecidedSession(
        `headless-decided-seat-${onSeatDown ?? 'unset'}`,
        makeRecoveryIssue({
          reason: 'runner-usage-limit',
          seat: 'build',
          resetAt: '2026-04-28T18:00:00.000Z',
          availableActions: ['retry-later', 'retry-same-worker', 'end-run'],
          recommendedAction: 'retry-later',
        }),
      );
      const outcome = await runHeadless({
        prepared: preparedHeadlessExecution({ ...ref, feature: state.feature, resumeState: state }),
        ...(onSeatDown !== undefined && { onSeatDown }),
      }).then(
        () => undefined,
        (error: unknown) => error,
      );

      const saved = loadState(ref);
      if (onSeatDown === 'halt') {
        expect(String(outcome)).toContain('Seat down');
        expect(records()).toContainEqual(
          expect.objectContaining({ type: 'recovery_required', halt: 'seat-down' }),
        );
        expect(saved?.seatWait).toBeUndefined();
        return;
      }
      expect(records().some((record) => record.type === 'recovery_required')).toBe(false);
      expect(saved?.pendingRecovery).toBeUndefined();
      expect(saved?.seatWait).toMatchObject({ seat: 'build', resetAt: '2026-04-28T18:00:00.000Z' });
    },
  );

  it.each(['switch', 'halt', 'refused', 'plain-halt', 'stop-at-handoff'] as const)(
    'handles %s on a retained attempt and reports its workspace once',
    async (decision) => {
      skipTheRun.enabled = false;
      const projectDir = createHeadlessGitProject(`headless-retained-${decision}`);
      dirs.push(projectDir);
      const sessionId = `sess-retained-${decision}`;
      const ref = { projectDir, sessionId };
      ensureSessionDir(projectDir, sessionId);
      writeConfig(
        projectDir,
        makeConfig({
          implementer: {
            kind: 'cli',
            tool: 'opencode',
            model: 'deepseek/deepseek-flash',
            fallback: {
              tool: 'opencode',
              model: 'opencode-go/deepseek-v4.1-flash',
              variant: 'high',
            },
          },
          workflow: { isolation: 'staged-copy', approve: 'none' },
          validation: { endChecks: false, testCommand: 'true' },
        }),
      );
      const state = makeImplState([
        makeTask({
          id: 'T001',
          action: 'create',
          suggestedFiles: ['fallback.txt'],
          scope: { inBounds: ['fallback.txt'] },
        }),
      ]);
      saveState(ref, state);
      const prepared = preparedHeadlessExecution({
        ...ref,
        feature: state.feature,
        resumeState: state,
      });
      await rememberDetectedTools(projectDir, cliDetectionsFor('ready', ['opencode']));
      let workspaceDir = '';
      const implementer = makeImplementer({
        implement: vi.fn<Implementer['implement']>(async (input) => {
          workspaceDir = input.projectDir;
          if (input.config.implementer.model === 'deepseek/deepseek-flash') {
            return {
              success: false,
              output: '',
              error: 'provider.quota: Insufficient Balance',
              outcome: 'usage-limit',
            };
          }
          writeFileSync(join(input.projectDir, 'fallback.txt'), 'fallback work\n');
          return { success: true, output: 'done' };
        }),
      });
      if (decision === 'stop-at-handoff') {
        stdoutSpy.mockImplementation((chunk, encodingOrCallback, done) => {
          const line = String(chunk);
          stdoutChunks.push(line);
          if (line.includes('Workspace kept at ')) process.emit('SIGTERM', 'SIGTERM');
          const complete = typeof encodingOrCallback === 'function' ? encodingOrCallback : done;
          complete?.();
          return true;
        });
      }
      const running = runThroughStart({
        prepared,
        _planner: makePlanner(),
        _implementer: implementer,
        ...((decision === 'halt' || decision === 'plain-halt') && { onSeatDown: 'halt' }),
        ...(decision === 'plain-halt' && { plain: true }),
        _prepare: async (input) =>
          decision === 'refused' || decision === 'stop-at-handoff'
            ? { kind: 'blocked', report: { ...prepared.report, status: 'blocked' } }
            : {
                kind: 'prepared',
                execution: makePreparedExecution({
                  ...ref,
                  feature: state.feature,
                  config: input.effectiveConfig,
                  resumeState: input.resumeState,
                  active: reactivateExistingSession(ref),
                }),
              },
      });
      if (decision === 'stop-at-handoff') {
        try {
          await expect(running).resolves.toBeDefined();
          expect(process.exitCode).toBe(143);
          expect(records().at(-1)).toMatchObject({
            type: 'result',
            outcome: 'stopped',
            exitCode: 143,
          });
          expect(records().some((record) => record.type === 'recovery_required')).toBe(false);
          expect(loadState(ref)?.pendingRecovery?.switchSeat?.auto).toBeDefined();
        } finally {
          process.exitCode = undefined;
        }
      } else if (decision === 'switch') await running;
      else await expect(running).rejects.toMatchObject({ exitCode: 1 });
      expect(workspaceDir).not.toBe('');
      expect(await readWorkspaceRecord(ref)).not.toBeNull();
      const switchEvents = records().flatMap((record) =>
        record.type === 'event' && record.data.type === 'seat_switched' ? [record.data] : [],
      );
      const messages: string[] =
        decision === 'plain-halt'
          ? stderrSpy.mock.calls.map((call: unknown[]) => String(call[0]).trim())
          : records().flatMap((record) =>
              record.type === 'event' && record.data.type === 'warning'
                ? [record.data.message]
                : [],
            );
      if (decision === 'switch') {
        expect(switchEvents).toHaveLength(1);
        expect(switchEvents[0]).toMatchObject({ seat: 'build', auto: true });
        expect(messages.filter((message) => message.startsWith('Workspace kept at '))).toEqual([]);
      } else {
        expect(switchEvents).toHaveLength(0);
        expect(messages.filter((message) => message.startsWith('Workspace kept at '))).toEqual([
          `Workspace kept at ${workspaceDir} for Continue, with its private CLI state and caches.`,
        ]);
      }
    },
  );

  it('halts a build seat that times out twice as Seat down and does not switch it on its own', async () => {
    skipTheRun.enabled = false;
    const projectDir = createHeadlessGitProject('headless-timeout-repeated');
    dirs.push(projectDir);
    const shimDir = createTempDir('headless-timeout-shim');
    dirs.push(shimDir);
    writeFileSync(join(shimDir, 'opencode'), '#!/bin/bash\ncat > /dev/null\nsleep 5\n', {
      mode: 0o755,
    });
    const restorePath = prependPath(shimDir);
    const sessionId = 'sess-timeout-repeated';
    const ref = { projectDir, sessionId };
    ensureSessionDir(projectDir, sessionId);
    const seat = {
      kind: 'cli',
      tool: 'opencode',
      contextLength: 8192,
      timeout: 300,
      fallback: { tool: 'claude-code' },
    } as const;
    writeConfig(
      projectDir,
      makeConfig({
        implementer: seat,
        workflow: { isolation: 'staged-copy', approve: 'none' },
        validation: { endChecks: false, testCommand: 'true' },
      }),
    );
    const state = makeImplState([makeTask({ id: 'T001' })]);
    saveState(ref, state);
    await rememberDetectedTools(projectDir, cliDetectionsFor('ready', ['opencode', 'claude-code']));
    const prepared = preparedHeadlessExecution({
      ...ref,
      feature: state.feature,
      resumeState: state,
    });

    try {
      await expect(
        runHeadless({
          prepared,
          // The first timeout goes to the consult; its guidance runs the retry that times out again.
          _planner: makePlanner({ typedCall: consultCallAnswering(() => guidanceConsult()) }),
          _implementer: createCliImplementer(seat, {
            cliSeat: admittedCliSeat(trustedShimGate({ dir: shimDir, tool: 'opencode' })),
          }),
          onSeatDown: 'switch',
          _prepare: async (input) => ({
            kind: 'prepared',
            execution: makePreparedExecution({
              ...ref,
              feature: state.feature,
              config: input.effectiveConfig,
              resumeState: input.resumeState,
              active: reactivateExistingSession(ref),
            }),
          }),
        }),
      ).rejects.toMatchObject({ exitCode: 1 });
    } finally {
      restorePath();
    }

    expect(records()).toContainEqual(
      expect.objectContaining({
        type: 'recovery_required',
        halt: 'seat-down',
        reason: 'runner-timeout-repeated',
      }),
    );
    expect(stdoutChunks.join('')).not.toContain('seat_switched');
    expect(loadConfig(projectDir).config.implementer).toMatchObject({ tool: 'opencode' });
  });

  it('takes the declared fallback on a real BUILD halt when the project remembers no detection', async () => {
    skipTheRun.enabled = false;
    const projectDir = createHeadlessGitProject('headless-switch-no-cache');
    dirs.push(projectDir);
    const home = createTempDir('headless-switch-no-cache-home');
    dirs.push(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
    vi.stubEnv('XDG_DATA_HOME', join(home, '.local', 'share'));
    const shimDir = createTempDir('headless-switch-no-cache-shim');
    dirs.push(shimDir);
    const listing = JSON.stringify([
      { id: 'opencode-go', name: 'OpenCode Go', connections: [{ type: 'credential' }] },
    ]);
    writeFileSync(
      join(shimDir, 'opencode'),
      [
        '#!/bin/bash',
        'if [[ " $* " == *" --version "* ]]; then printf \'opencode 2.0.14\\n\'; exit 0; fi',
        `if [[ "$1" == "auth" ]]; then printf '%s\\n' '${listing}'; exit 0; fi`,
        'exit 1',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const restorePath = prependPath(shimDir);
    const sessionId = 'sess-switch-no-cache';
    const ref = { projectDir, sessionId };
    ensureSessionDir(projectDir, sessionId);
    writeConfig(
      projectDir,
      makeConfig({
        implementer: {
          kind: 'cli',
          tool: 'opencode',
          model: 'deepseek/deepseek-flash',
          fallback: { tool: 'opencode', model: 'opencode-go/deepseek-v4.1-flash' },
        },
        workflow: { isolation: 'staged-copy', approve: 'none' },
        validation: { endChecks: false, testCommand: 'true' },
      }),
    );
    const state = makeImplState([
      makeTask({
        id: 'T001',
        action: 'create',
        suggestedFiles: ['fallback.txt'],
        scope: { inBounds: ['fallback.txt'] },
      }),
    ]);
    saveState(ref, state);
    const prepared = preparedHeadlessExecution({
      ...ref,
      feature: state.feature,
      resumeState: state,
    });
    const implementer = makeImplementer({
      implement: vi.fn<Implementer['implement']>(async (input) => {
        if (input.config.implementer.model === 'deepseek/deepseek-flash') {
          return {
            success: false,
            output: '',
            error: 'provider.quota: Insufficient Balance',
            outcome: 'usage-limit',
          };
        }
        writeFileSync(join(input.projectDir, 'fallback.txt'), 'fallback work\n');
        return { success: true, output: 'done' };
      }),
    });

    try {
      await runHeadless({
        prepared,
        _planner: makePlanner(),
        _implementer: implementer,
        onSeatDown: 'switch',
        _prepare: async (input) => ({
          kind: 'prepared',
          execution: makePreparedExecution({
            ...ref,
            feature: state.feature,
            config: input.effectiveConfig,
            resumeState: input.resumeState,
            active: reactivateExistingSession(ref),
          }),
        }),
      });
    } finally {
      restorePath();
      vi.unstubAllEnvs();
    }

    const switched = records().flatMap((record) =>
      record.type === 'event' && record.data.type === 'seat_switched' ? [record.data] : [],
    );
    expect(switched).toHaveLength(1);
    expect(switched[0]).toMatchObject({
      seat: 'build',
      auto: true,
      to: { tool: 'opencode', model: 'opencode-go/deepseek-v4.1-flash' },
    });
  });

  async function runCursorBuildSeat(
    name: string,
    opts: Readonly<{ fallback: boolean; plain?: boolean }>,
  ) {
    skipTheRun.enabled = false;
    const projectDir = createHeadlessGitProject(name);
    dirs.push(projectDir);
    const shimDir = createTempDir(`${name}-shim`);
    dirs.push(shimDir);
    writeCursorRefusalShim(shimDir);
    const restorePath = prependPath(shimDir);
    const sessionId = `sess-${name}`;
    const ref = { projectDir, sessionId };
    ensureSessionDir(projectDir, sessionId);
    const seat = {
      kind: 'cli',
      tool: 'cursor',
      model: 'claude-haiku-5-5-thinking-high',
      contextLength: 32768,
      ...(opts.fallback && { fallback: { tool: 'claude-code' } }),
    } as const;
    writeConfig(
      projectDir,
      makeConfig({
        implementer: seat,
        workflow: { isolation: 'staged-copy', approve: 'none' },
        validation: { endChecks: false, testCommand: 'true' },
      }),
    );
    const state = makeImplState([
      makeTask({
        id: 'T001',
        action: 'create',
        suggestedFiles: ['fallback.txt'],
        scope: { inBounds: ['fallback.txt'] },
      }),
    ]);
    saveState(ref, state);
    await rememberDetectedTools(projectDir, cliDetectionsFor('ready', ['cursor', 'claude-code']));
    const cursor = createCliImplementer(seat, {
      cliSeat: admittedCliSeat(trustedShimGate({ dir: shimDir, tool: 'cursor' })),
    });
    const implementer = makeImplementer({
      implement: vi.fn<Implementer['implement']>(async (input) => {
        if (input.config.implementer.kind === 'cli' && input.config.implementer.tool === 'cursor') {
          return cursor.implement(input);
        }
        writeFileSync(join(input.projectDir, 'fallback.txt'), 'fallback work\n');
        return { success: true, output: 'done' };
      }),
    });
    try {
      return await runHeadless({
        prepared: preparedHeadlessExecution({ ...ref, feature: state.feature, resumeState: state }),
        ...(opts.plain === true && { plain: true }),
        _planner: makePlanner(),
        _implementer: implementer,
        onSeatDown: opts.fallback ? 'switch' : 'halt',
        _prepare: async (input) => ({
          kind: 'prepared',
          execution: makePreparedExecution({
            ...ref,
            feature: state.feature,
            config: input.effectiveConfig,
            resumeState: input.resumeState,
            active: reactivateExistingSession(ref),
          }),
        }),
      }).then(
        () => ({ projectDir, error: undefined }),
        (err: { exitCode?: number; message?: string }) => ({ projectDir, error: err }),
      );
    } finally {
      restorePath();
    }
  }

  it('moves a Cursor BUILD seat that refuses the account to its fallback on its own', async () => {
    const { projectDir } = await runCursorBuildSeat('headless-cursor-switch', { fallback: true });

    const switched = records().flatMap((record) =>
      record.type === 'event' && record.data.type === 'seat_switched' ? [record.data] : [],
    );
    expect(switched).toHaveLength(1);
    expect(switched[0]).toMatchObject({ seat: 'build', auto: true, to: { tool: 'claude-code' } });
    expect(loadConfig(projectDir).config.implementer).toMatchObject({ tool: 'claude-code' });
    expect(stdoutChunks.join('')).not.toContain('consult');
  });

  it('a recoverable pass reaches its automatic switch before joining halt hooks', async () => {
    const sinks = await import('../../engine/orchestrator/run/init/sinks.js');
    const drain = sinks.drainRunFailureHooks;
    const joinedBeforeSwitch: string[] = [];
    const join = vi.spyOn(sinks, 'drainRunFailureHooks').mockImplementation(async (bus) => {
      const events = records().flatMap((record) => (record.type === 'event' ? [record.data] : []));
      const halt = events.find((event) => event.type === 'recovery_prompted');
      if (halt && !events.some((event) => event.type === 'seat_switched')) {
        joinedBeforeSwitch.push(halt.reason);
      }
      await drain(bus);
    });
    try {
      const { error } = await runCursorBuildSeat('headless-halt-hook-switch', { fallback: true });
      expect(error).toBeUndefined();
      expect(
        records().some((row) => row.type === 'event' && row.data.type === 'seat_switched'),
      ).toBe(true);
      expect(joinedBeforeSwitch).toEqual([]);
    } finally {
      join.mockRestore();
    }
  });

  it('prints a Cursor BUILD refusal with no fallback as Seat down under --plain', async () => {
    const { error } = await runCursorBuildSeat('headless-cursor-plain', {
      fallback: false,
      plain: true,
    });

    expect(error).toMatchObject({ exitCode: 1, message: expect.stringContaining('Seat down') });
    expect(error?.message).toContain('Access refused by Cursor Agent CLI');
  });

  it.each([
    ['entry', 'SIGINT', 130, false],
    ['between passes', 'SIGTERM', 143, false],
    ['entry', 'SIGHUP', 129, false],
    ['between passes', 'SIGINT', 130, true],
    ['entry', 'SIGTERM', 143, true],
    ['between passes', 'SIGHUP', 129, true],
  ] as const)(
    'stops on %s fallback preparation after %s (exit %i, plain: %s)',
    async (entry, signal, exitCode, plain) => {
      const { projectDir, sessionId, state } = seedAutoSwitchSession('headless-stop-fallback');
      const ref = { projectDir, sessionId };
      const pendingRecovery = state.pendingRecovery;
      if (entry === 'between passes') {
        saveState(ref, { ...state, pendingRecovery: undefined });
        skipTheRun.onRun = () => saveState(ref, state);
      }
      const prepared = preparedHeadlessExecution({
        ...ref,
        feature: state.feature,
        resumeState: entry === 'entry' ? state : undefined,
      });

      try {
        await expect(
          runThroughStart({
            prepared,
            plain,
            _prepare: async (input) => {
              const aborted = new Promise<void>((resolve) =>
                input.signal.addEventListener('abort', () => resolve(), { once: true }),
              );
              process.emit(signal, signal);
              await aborted;
              return { kind: 'aborted' };
            },
          }),
        ).resolves.toBeDefined();

        expect(process.exitCode).toBe(exitCode);
        expect(loadState(ref)?.pendingRecovery).toEqual(pendingRecovery);
        expect(loadConfig(projectDir).config.implementer).toMatchObject({ tool: 'opencode' });
        if (plain) {
          expect(stderrSpy.mock.calls.join('')).toContain(`Run ${sessionId} stopped.`);
        } else {
          const output = records();
          expect(output.some((record) => record.type === 'recovery_required')).toBe(false);
          expect(output.at(-1)).toMatchObject({
            type: 'result',
            sessionId,
            outcome: 'stopped',
            exitCode,
          });
        }
      } finally {
        process.exitCode = undefined;
      }
    },
  );

  it.each(['before write', 'after write'] as const)(
    'stops %s and preserves the completed portion of the fallback',
    async (boundary) => {
      const { projectDir, sessionId, state } = seedAutoSwitchSession(
        'headless-stop-fallback-write',
      );
      const ref = { projectDir, sessionId };
      const prepared = preparedHeadlessExecution({
        ...ref,
        feature: state.feature,
        resumeState: state,
      });
      const signal = 'SIGINT';
      stdoutSpy.mockImplementation((chunk, encodingOrCallback, done) => {
        const line = String(chunk);
        stdoutChunks.push(line);
        if (boundary === 'after write' && line.includes('"type":"seat_switched"')) {
          process.emit(signal, signal);
        }
        const complete = typeof encodingOrCallback === 'function' ? encodingOrCallback : done;
        complete?.();
        return true;
      });

      try {
        await expect(
          runThroughStart({
            prepared,
            _prepare: async (input) => {
              const execution = makePreparedExecution({
                ...ref,
                feature: state.feature,
                config: input.effectiveConfig,
                resumeState: input.resumeState,
              });
              if (boundary === 'before write') process.emit(signal, signal);
              return { kind: 'prepared', execution };
            },
          }),
        ).resolves.toBeDefined();

        expect(process.exitCode).toBe(130);
        expect(records().at(-1)).toMatchObject({
          type: 'result',
          outcome: 'stopped',
          exitCode: 130,
        });
        expect(records().some((record) => record.type === 'recovery_required')).toBe(false);
        const after = loadState(ref);
        if (boundary === 'before write') {
          expect(after?.pendingRecovery).toEqual(state.pendingRecovery);
          expect(loadConfig(projectDir).config.implementer).toMatchObject({ tool: 'opencode' });
        } else {
          expect(after?.pendingRecovery).toBeUndefined();
          expect(after?.seatSwitches).toHaveLength(1);
          expect(loadConfig(projectDir).config.implementer).toMatchObject({ tool: 'claude-code' });
        }
      } finally {
        process.exitCode = undefined;
      }
    },
  );

  it('applies the declared fallback automatically and records the switch', async () => {
    const { projectDir, sessionId, state } = seedAutoSwitchSession('headless-auto-switch');
    const prepared = preparedHeadlessExecution({
      projectDir,
      sessionId,
      feature: 'recover me',
      resumeState: state,
    });

    await runHeadless({
      prepared,
      _prepare: async (input) => ({
        kind: 'prepared',
        execution: preparedHeadlessExecution({
          projectDir,
          sessionId,
          feature: 'recover me',
          resumeState: input.resumeState,
        }),
      }),
    });

    const switched = records().flatMap((record) =>
      record.type === 'event' && record.data.type === 'seat_switched' ? [record.data] : [],
    );
    expect(switched).toHaveLength(1);
    expect(switched[0]).toMatchObject({ seat: 'build', auto: true, to: { tool: 'claude-code' } });
    expect(loadConfig(projectDir).config.implementer).toMatchObject({ tool: 'claude-code' });
  });

  it('seat fallback re-enters without a second frame and the all-skipped close ends once', async () => {
    const { projectDir, sessionId, state: seeded } = seedAutoSwitchSession('headless-step-order');
    const ref = { projectDir, sessionId };
    recordSeatIdentities(ref, loadConfig(projectDir).config);
    const first = makeTask({ id: 'T001' });
    const second = makeTask({ id: 'T002' });
    const cannot = (task: Task) =>
      buildRetryExhaustedRecoveryIssue({
        task,
        validationSummary: 'expected 1 to be 2',
        attempts: 3,
        allowRetryOverride: true,
        cannot: 'The SDK has no payment API.',
        createdAt: '2026-04-28T12:00:00.000Z',
      });
    const state = makeImplState([first, second], {
      pendingRecovery: cannot(first),
      decideForMe: true,
    });
    saveState(ref, state);
    // The first pass leaves the declared fallback's halt on T002, the second a halt with a
    // decided step; each pass marks where it ran among the records.
    const autoHalt = seeded.pendingRecovery && {
      ...seeded.pendingRecovery,
      taskId: second.id,
      affectedTaskIds: [second.id],
    };
    const halts = [autoHalt, cannot(second)];
    skipTheRun.onRun = (opts) => {
      const seat = opts.prepared.config.implementer;
      const pending = opts.savedState?.pendingRecovery?.reason ?? 'none';
      writeHeadlessJsonRecord({
        type: 'event',
        data: {
          type: 'info',
          ts: 1,
          phase: 'implementing',
          message: `run:${seat.kind === 'cli' ? seat.tool : seat.kind}:${pending}`,
        },
      });
      const halt = halts.shift();
      const saved = loadState(ref);
      if (halt !== undefined && saved !== null) saveState(ref, { ...saved, pendingRecovery: halt });
    };

    await runThroughStart({
      prepared: preparedHeadlessExecution({ ...ref, feature: state.feature, resumeState: state }),
      _prepare: async (input) => ({
        kind: 'prepared',
        execution: makePreparedExecution({
          ...ref,
          feature: state.feature,
          config: input.effectiveConfig,
          resumeState: input.resumeState,
          active: reactivateExistingSession(ref),
        }),
      }),
    });

    const order = stdoutChunks
      .join('')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => {
        const record = HeadlessJsonRecordSchema.parse(JSON.parse(line));
        if (record.type !== 'event') return record.type;
        if (record.data.type === 'info' && record.data.message.startsWith('run:'))
          return record.data.message;
        return record.data.type;
      });
    expect(order).toEqual([
      'readiness_report',
      'recovery_action_selected',
      'task_skipped',
      'recovery_resolved',
      'run:opencode:none',
      'recovery_action_selected',
      'seat_switched',
      'recovery_resolved',
      'run:claude-code:none',
      'recovery_action_selected',
      'task_skipped',
      'recovery_resolved',
      'info',
      'result',
    ]);
    const lines = stdoutChunks.join('').trimEnd().split('\n');
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ type: 'readiness_report', sessionId });
    expect(JSON.parse(lines.at(-1) ?? '')).toMatchObject({
      type: 'result',
      sessionId,
      outcome: 'success',
      exitCode: 0,
      status: { kind: 'closed', as: 'ended' },
    });
    expect(loadState(ref)?.closed).toMatchObject({ as: 'ended' });
  });

  it('prints no error of an earlier pass as the cause when the last pass fails without one', async () => {
    const { projectDir, sessionId } = seedAutoSwitchSession('headless-stale-error');
    const ref = { projectDir, sessionId };
    const first = makeTask({ id: 'T001' });
    const state = makeImplState([first, makeTask({ id: 'T002' })], { decideForMe: true });
    saveState(ref, state);
    // Pass 1 prints an error and leaves a halt with a decided step; pass 2 fails with no error.
    let passes = 0;
    skipTheRun.onRun = (opts) => {
      passes += 1;
      const saved = loadState(ref);
      if (saved === null) return;
      if (passes === 1) {
        opts.tuiSink?.({
          type: 'error',
          ts: Date.now(),
          phase: 'implementing',
          message: 'The first pass failed on T001.',
        });
        saveState(ref, {
          ...saved,
          pendingRecovery: buildRetryExhaustedRecoveryIssue({
            task: first,
            validationSummary: 'expected 1 to be 2',
            attempts: 3,
            allowRetryOverride: true,
            cannot: 'The SDK has no payment API.',
            createdAt: '2026-04-28T12:00:00.000Z',
          }),
        });
      } else {
        saveState(ref, {
          ...saved,
          lastFailure: {
            message: 'call failed',
            step: { kind: 'review', cycle: 0 },
            at: '2026-10-10T00:00:00.000Z',
          },
        });
      }
    };

    await expect(
      runHeadless({
        prepared: preparedHeadlessExecution({ ...ref, feature: state.feature, resumeState: state }),
        plain: true,
      }),
    ).rejects.toThrow('Workflow failed');
    expect(passes).toBe(2);
    expect(stderrSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('')).not.toContain(
      'The first pass failed on T001.',
    );
  });

  it('halts on the declared fallback when --on-seat-down is halt', async () => {
    const { projectDir, sessionId, state } = seedAutoSwitchSession('headless-halt');
    const error = await runHeadless({
      prepared: preparedHeadlessExecution({
        projectDir,
        sessionId,
        feature: 'recover me',
        resumeState: state,
      }),
      onSeatDown: 'halt',
    }).then(
      () => {
        throw new Error('runHeadless unexpectedly resolved');
      },
      (err: { exitCode?: number; message?: string }) => err,
    );

    expect(error).toMatchObject({ exitCode: 1, message: expect.stringContaining('Seat down') });
    expect(stdoutChunks.join('')).not.toContain('seat_switched');
    expect(loadConfig(projectDir).config.implementer).toMatchObject({ tool: 'opencode' });
  });

  it('exits 2 when an explicit switch has no fallback to switch to', async () => {
    const projectDir = createHeadlessGitProject('headless-switch-no-fallback');
    dirs.push(projectDir);
    writeMinimalHeadlessConfigYaml(projectDir);
    const sessionId = 'sess-headless-switch-no-fallback';
    ensureSessionDir(projectDir, sessionId);
    writeActive({ projectDir, sessionId });

    const error = await runHeadless({
      prepared: preparedHeadlessExecution({ projectDir, sessionId, feature: 'recover me' }),
      onSeatDown: 'switch',
    }).then(
      () => {
        throw new Error('runHeadless unexpectedly resolved');
      },
      (err: { exitCode?: number; message?: string }) => err,
    );

    expect(error).toMatchObject({ exitCode: 2 });
    expect(error.message).toContain('fallback');
  });
});

const MANIFEST = 'package.json';
const LOCKFILE = 'package-lock.json';
const BEFORE_WRITE = '{"version":"1.0.0"}';
const AFTER_WRITE = '{"version":"1.0.1"}';
const MANIFEST_RECEIPT = {
  tier: 'confirm',
  actionClass: 'package_change',
  actionDescription: 'write package.json',
};

describe('headless protected writes', () => {
  afterEach(async () => {
    await settleTrackedWorkflows();
    for (const dir of dirs) cleanupTempDir(dir);
    dirs = [];
  });

  async function startWithWrite({
    workspace = 'checkout',
    mode = '--json',
    writer = 'direct',
    optIn = true,
    file = MANIFEST,
    approve = 'plan',
    failLedger = false,
  }: {
    workspace?: 'checkout' | 'staged-copy';
    mode?: '--json' | '--plain';
    writer?: 'direct' | 'extracted';
    optIn?: boolean;
    file?: string;
    approve?: 'plan' | 'none';
    failLedger?: boolean;
  } = {}) {
    const projectDir = createTempProjectDir('headless-protected-write');
    dirs.push(projectDir);
    const sessionId = 'protected-write';
    const ref = { projectDir, sessionId };
    const feature = 'Update the package version';
    createTestGitRepo(projectDir, { [MANIFEST]: BEFORE_WRITE, [LOCKFILE]: BEFORE_WRITE });
    writeConfig(
      projectDir,
      makeConfig({
        reviewer: 'none',
        workflow: { approve, isolation: workspace === 'checkout' ? 'none' : workspace },
        validation: { endChecks: false, testCommand: 'true' },
      }),
    );
    const proposal = makePlanProposal({
      tasks: [
        makeTaskSpec({
          suggestedFiles: [MANIFEST],
          protectedOperations: [{ operation: 'write', path: MANIFEST }],
          checks: [{ id: 'K1', kind: 'cmd', value: 'node --version' }],
        }),
      ],
    });
    ensureSessionDir(projectDir, sessionId);
    if (failLedger) symlinkSync(join(projectDir, 'missing-ledger'), evidenceLedgerPath(ref));
    const planner = makePlanner({ typedCall: typedCallAnswering(() => proposal) });
    const direct = vi.fn<Implementer['implement']>(async ({ projectDir: buildDir }) => {
      writeFileSync(join(buildDir, file), AFTER_WRITE);
      return { success: true, output: 'wrote the version' };
    });
    const extract = vi.fn(async () =>
      makeRunnerCallResult({
        status: 'completed',
        text: `\`\`\`json\n${AFTER_WRITE}\n\`\`\``,
      }),
    );
    const implementer =
      writer === 'direct'
        ? makeImplementer({ implement: direct })
        : createImplementerBase(makeBaseConfig({ invoke: extract }));
    const program = new Command().exitOverride();
    registerStartCommand(program, {
      ...defaultStartDeps,
      prepareExecution: async () => ({
        kind: 'prepared',
        execution: preparedHeadlessExecution({ ...ref, feature }),
      }),
      runHeadless: (options) =>
        runHeadless({ ...options, _planner: planner, _implementer: implementer }),
    });
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const stdout = mockStdoutWrite((chunk) => stdoutChunks.push(chunk));
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });
    let rejection: unknown;
    try {
      await program.parseAsync(
        [
          'start',
          feature,
          '--project',
          projectDir,
          mode,
          ...(optIn ? ['--allow-protected-writes'] : []),
        ],
        { from: 'user' },
      );
    } catch (err) {
      rejection = err;
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
    return {
      ref,
      rejection,
      state: loadState(ref),
      evidence: readEvidenceLedger(ref),
      output: (mode === '--json' ? stdoutChunks : [...stdoutChunks, ...stderrChunks]).join(''),
      writes: writer === 'direct' ? direct.mock.calls.length : extract.mock.calls.length,
    };
  }

  it.each([
    { workspace: 'checkout', mode: '--plain', writer: 'direct' },
    { workspace: 'checkout', mode: '--json', writer: 'extracted' },
    { workspace: 'staged-copy', mode: '--plain', writer: 'extracted' },
    { workspace: 'staged-copy', mode: '--json', writer: 'direct' },
  ] as const)('listed write with opt-in succeeds in $workspace under $mode', async (testCase) => {
    const { ref, state, evidence, rejection, output, writes } = await startWithWrite(testCase);

    expect(rejection).toBeUndefined();
    expect(writes).toBe(1);
    expect(evidence?.approvals).toEqual([expect.objectContaining(MANIFEST_RECEIPT)]);
    expect(state).toMatchObject({ phase: 'complete', workspace: { kind: testCase.workspace } });
    const buildDir = state?.workspace?.path ?? ref.projectDir;
    expect(readFileSync(join(buildDir, MANIFEST), 'utf8')).toBe(AFTER_WRITE);
    if (testCase.workspace === 'staged-copy') {
      expect(readFileSync(join(ref.projectDir, MANIFEST), 'utf8')).toBe(BEFORE_WRITE);
      expect(output).toContain(
        testCase.mode === '--json' ? '"type":"ready_to_apply"' : 'is ready to apply',
      );
    } else {
      expect(output).toContain(
        testCase.mode === '--json' ? '"type":"task_completed"' : 'done: 1 tasks',
      );
    }
  });

  for (const { name, options, grants } of [
    {
      name: 'a sibling path remains denied with opt-in',
      options: { file: LOCKFILE },
      grants: [expect.objectContaining(MANIFEST_RECEIPT)],
    },
    {
      name: 'the default still denies a listed write',
      options: { file: MANIFEST, optIn: false },
      grants: [],
    },
    {
      name: 'skipping the card issues no grants',
      options: { file: MANIFEST, approve: 'none' },
      grants: [],
    },
  ] as const) {
    it(name, async () => {
      const { ref, state, evidence, rejection, writes } = await startWithWrite(options);

      expect(rejection).toMatchObject({
        exitCode: 1,
        message: expect.stringContaining('approval-denied'),
      });
      expect(writes).toBe(1);
      expect(state?.pendingRecovery).toMatchObject({
        files: [options.file],
        facts: { denialReason: 'APPROVAL_REQUIRED' },
      });
      expect(evidence?.approvals ?? []).toEqual(grants);
      expect(readFileSync(join(ref.projectDir, options.file), 'utf8')).toBe(BEFORE_WRITE);
      expect(readFileSync(join(ref.projectDir, MANIFEST), 'utf8')).toBe(BEFORE_WRITE);
    });
  }

  it('an unsaved receipt leaves the protected write denied', async () => {
    const { ref, state, evidence, rejection, output, writes } = await startWithWrite({
      failLedger: true,
      writer: 'extracted',
    });

    expect(output).toContain('Could not save the run evidence');
    expect(output).toContain('refusing to write through symlink');
    expect(rejection).toMatchObject({ exitCode: 1 });
    const records = output
      .trim()
      .split('\n')
      .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
    expect(records).toContainEqual(
      expect.objectContaining({
        type: 'event',
        data: expect.objectContaining({ type: 'approval_rejected', reason: 'APPROVAL_REQUIRED' }),
      }),
    );
    expect(records).toContainEqual(
      expect.objectContaining({
        type: 'recovery_required',
        reason: 'approval-denied',
        files: [MANIFEST],
      }),
    );
    expect(state?.phase).toBe('implementing');
    expect(writes).toBe(1);
    expect(evidence?.approvals ?? []).toEqual([]);
    expect(readFileSync(join(ref.projectDir, MANIFEST), 'utf8')).toBe(BEFORE_WRITE);
  });
});
