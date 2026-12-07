import { mockStdoutWrite } from '#testing/helpers/stdout-write.js';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { continueCommand } from './command.js';
import { applyPendingRecoveryAction } from './actions.js';
import type { ContinueDeps } from './command.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import {
  readActiveRunner,
  updateActiveRunner,
} from '../../../core/config/accessors/active-runner.js';
import { readConfigDocument } from '../../../core/config/load/document.js';
import { buildIsolationChecks } from '../../../core/readiness/checks/isolation.js';
import { workflowOptsToCLIOverrides } from '../../../core/config/runtime/overrides/from-options.js';
import type { PreparationOutcome } from '../../../engine/runners/prepare-execution/prepared.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { routerStore } from '../../../stores/navigation/router.js';
import { skillsStore } from '../../../stores/project/skills.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { fixCyclesOf } from '../../../core/state/selectors.js';
import { CONFIG_FILE, SPLITBRIEF_DIR, sessionDir } from '../../../core/paths.js';
import { readSpecFile, writeSpecFile } from '../../../core/sessions/spec-files.js';
import { buildReviewFailedRecoveryIssue } from '../../../engine/orchestrator/recovery/builders/review-failed.js';
import { buildReviewInputTooLargeRecoveryIssue } from '../../../engine/orchestrator/recovery/builders/review-input.js';
import type { PrepareExecutionInput } from '../../../engine/runners/prepare-execution/prepare.js';
import type { ReadinessReport } from '../../../core/readiness/types.js';

import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeWorkflowState, RUN_CREW } from '#testing/helpers/factories/workflow-state.js';
import { type ApplyRun, withApplyRun } from '#testing/helpers/apply-run.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { readSession } from '../../../core/sessions/io.js';
import { readActive, reactivateExistingSession } from '../../../core/sessions/active-pointer.js';
import { readRunEvents } from '../../../engine/events/replay.js';
import { createInitialState } from '../../../core/state/machine.js';
import { loadState } from '../../../core/state/persistence.js';
import { parseContinueActionOption } from '../../options/continue-action.js';
import type { RecoveryIssue } from '../../../core/schemas/recovery/schemas.js';
import { saveRememberedCatalogs } from '../../../engine/detection/cache/store.js';
import * as entry from '../../../engine/orchestrator/approval/file-snapshots/entry/write.js';
import { deriveRunStatus } from '../../../core/sessions/run/status.js';
import { readyToApplyGuidance } from '../../sessions/resolve.js';
import { readLockfile } from '../../../core/sessions/lock/file.js';
import { forgetExitInMemory } from '../../../core/sessions/lock/status.js';
import { currentProcessStartTimeMs } from '../../../lib/process/start-time.js';
import { Command } from 'commander';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { setupWorkflow } from '../../setup.js';
import { registerContinueCommand } from './register.js';
import { testCliSeats } from '#testing/helpers/runner-gate.js';
import type { AppProps } from '../../../app/root.js';
import { atRestResumePolicy } from '../../../features/workflow/resume/policy.js';
import { configStore } from '../../../stores/project/config.js';
import { saveSetting } from '../../../stores/project/save-setting.js';
import { SETTINGS_DEFS } from '../../../core/settings/catalog.js';
import { continueRunInPlace } from '../../../stores/navigation/session-select.js';
import { readRunRecord } from '../../../core/sessions/run/record-io.js';
import { preparedHeadlessExecution } from '#testing/helpers/headless-project.js';
import { makeImplementer, makePlanner } from '#testing/helpers/orchestrator-factories.js';
import { planFromTasks, typedCallAnswering } from '#testing/helpers/typed-planner.js';
import type { ClarificationQuestion } from '../../../core/schemas/question.js';
import { questionsText } from '../../../core/state/planning-conversation.js';
import { runHeadless } from '../../headless/run.js';

vi.mock(
  '../../../engine/orchestrator/approval/file-snapshots/entry/write.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('../../../engine/orchestrator/approval/file-snapshots/entry/write.js')
      >();
    return { ...actual, writeConfinedEntryOrLink: vi.fn(actual.writeConfinedEntryOrLink) };
  },
);

function expectFrame(
  stdout: string,
  sessionId: string,
  exitCode: number,
  status: object,
  outcome = exitCode === 0 ? 'success' : 'error',
) {
  const records = stdout
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(records[0]).toEqual({ type: 'session', sessionId });
  expect(records.filter((record) => record.type === 'result')).toHaveLength(1);
  expect(records.at(-1)).toMatchObject({ type: 'result', sessionId, exitCode, outcome, status });
  return records.slice(1, -1);
}

type HeadlessRun = {
  feature: string;
  projectDir: string;
  state: WorkflowState | undefined;
  sessionId: string;
};

type RenderRun = {
  route: ReturnType<typeof routerStore.get>;
  options: Parameters<ContinueDeps['renderApp']>[1];
};

let tmp: string;
let deps: ContinueDeps;
let headlessRuns: HeadlessRun[];
let renderRuns: RenderRun[];

// An interactive continue mounts the TUI, which needs a terminal; each test that renders has one.
beforeEach(() => {
  process.stdin.isTTY = true;
});

afterEach(() => {
  delete (process.stdin as { isTTY?: boolean }).isTTY;
});

function makeTmpProject(): string {
  tmp = createTempDir('continue-command-test');
  return tmp;
}

function makeSessionDir(projectDir: string, sessionId: string): string {
  const sessDir = join(projectDir, '.splitbrief', 'sessions', sessionId);
  mkdirSync(sessDir, { recursive: true });
  return sessDir;
}

function writeLockfile(sessDir: string, overrides: Record<string, unknown> = {}): void {
  forgetExitInMemory(sessDir);
  const data = {
    version: 1,
    pid: process.pid,
    startTimeMs: currentProcessStartTimeMs(),
    lastAliveMs: Date.now(),
    sessionId: 'test-session',
    mode: 'standard',
    feature: 'test-feature',
    ...overrides,
  };
  writeFileSync(join(sessDir, 'lockfile.json'), JSON.stringify(data));
}

function writeState(sessDir: string, phase: string, extra: Record<string, unknown> = {}): void {
  const state = {
    stateVersion: 3,
    phase,
    feature: 'test-feature',
    currentTaskIndex: 0,
    attempt: 0,
    plannerSessionId: null,
    startedAt: new Date().toISOString(),
    tasks: [
      {
        id: 'T001',
        title: 'task-1',
        action: 'create',
        file: 'src/test.ts',
        dependsOn: [],
        description: 'Test task',
        tests: [],
        constraints: [],
        typeDefs: '',
        implementationSteps: [],
        status: 'pending',
      },
    ],
    awaitingContinue: false,
    ...extra,
  };
  writeFileSync(join(sessDir, 'state.json'), JSON.stringify(state));
}

function mockPlatform(value: NodeJS.Platform): () => void {
  const original = process.platform;
  Object.defineProperty(process, 'platform', { value, configurable: true });
  return () => Object.defineProperty(process, 'platform', { value: original, configurable: true });
}

function readyReport(projectDir: string): ReadinessReport {
  return {
    generatedAt: '2026-08-04T00:00:00.000Z',
    projectDir,
    status: 'ready',
    counts: { ok: 1, info: 0, warning: 0, blocker: 0 },
    nextAction: { kind: 'continue', label: 'Continue', reason: 'Ready' },
    sections: [],
    metadata: {},
  };
}

async function prepareResume(input: PrepareExecutionInput) {
  if (!('existingSession' in input)) throw new Error('expected resume preparation');
  return {
    kind: 'prepared' as const,
    execution: {
      purpose: 'resume' as const,
      config: input.effectiveConfig,
      sourceConfig: input.effectiveConfig,
      preparationId: 'resume-preparation',
      report: readyReport(input.existingSession.projectDir),
      gates: [],
      cliSeats: testCliSeats([]),
      session: {
        kind: 'existing' as const,
        ref: input.existingSession,
        active: {
          version: 1 as const,
          sessionId: input.existingSession.sessionId,
          generation: '22222222-2222-4222-8222-222222222222',
        },
      },
      runtime: {
        feature: input.feature,
        resumeState: input.resumeState,
        allowRepoRunners: input.policy.allowRepoRunners,
        allowHooks: input.policy.allowHooks,
      },
    },
  };
}

function createDeps(overrides: Partial<ContinueDeps> = {}): ContinueDeps {
  return {
    initStores: async () => {},
    renderApp: async (_app, options) => {
      renderRuns.push({ route: routerStore.get(), options });
    },
    runHeadless: async ({ prepared }) => {
      headlessRuns.push({
        feature: prepared.runtime.feature,
        projectDir: prepared.session.ref.projectDir,
        state: prepared.runtime.resumeState,
        sessionId: prepared.session.ref.sessionId,
      });
    },
    setupWorkflow: async (opts) => {
      const useFullscreen = opts.fullscreen !== false;
      const useMouse = opts.mouse !== false && useFullscreen;
      return {
        projectDir: opts.project ?? '',
        useFullscreen,
        useMouse,
        useHover: opts.hover === true && useMouse,
      };
    },
    prepareExecution: prepareResume,
    ...overrides,
  };
}

const RETIRED_NOTICE = 'workflow.mode was retired and is ignored';

/** A stopped run whose config still carries the retired `workflow.mode` key. */
function sessionWithRetiredKey(sessionId: string): string {
  const projectDir = makeTmpProject();
  const sessDir = makeSessionDir(projectDir, sessionId);
  writeLockfile(sessDir, { exitedAt: Date.now(), sessionId });
  writeState(sessDir, 'implementing');
  writeConfig(projectDir, makeConfig());
  const configFile = join(projectDir, SPLITBRIEF_DIR, CONFIG_FILE);
  const yaml = YAML.parse(readFileSync(configFile, 'utf8'));
  writeFileSync(configFile, YAML.stringify({ ...yaml, workflow: { mode: 'instant' } }));
  return projectDir;
}

/** Continues from the command line, as `splitbrief continue <id> --project <dir>` does. */
async function continueFromCli(args: string[], continueDeps: ContinueDeps): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerContinueCommand(program, continueDeps);
  await program.parseAsync(['continue', ...args], { from: 'user' });
}

describe('continueCommand', () => {
  beforeEach(() => {
    resetAllStores();
    headlessRuns = [];
    renderRuns = [];
    deps = createDeps();
  });

  afterEach(() => {
    if (tmp) cleanupTempDir(tmp);
    tmp = '';
  });

  it('throws when no session exists and no active pointer', async () => {
    const projectDir = makeTmpProject();

    await expect(continueCommand(undefined, { projectDir }, deps)).rejects.toThrow(
      /no session to continue/,
    );
  });

  it('throws a curated not-found error for an explicit session id with no session dir', async () => {
    const projectDir = makeTmpProject();

    await expect(continueCommand('typo-session', { projectDir }, deps)).rejects.toThrow(
      /session 'typo-session' not found/,
    );
  });

  it('throws when explicit session ID has no state and is not running', async () => {
    const projectDir = makeTmpProject();
    const sessDir = makeSessionDir(projectDir, '2025-04-01-my-feature');
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId: '2025-04-01-my-feature' });

    await expect(continueCommand('2025-04-01-my-feature', { projectDir }, deps)).rejects.toThrow(
      /no usable saved state and is not running/,
    );
  });

  it('refuses a run another window still runs with the one text', async () => {
    const projectDir = makeTmpProject();
    const sessionId = '2025-04-01-still-running';
    const sessDir = makeSessionDir(projectDir, sessionId);
    writeLockfile(sessDir, { sessionId });
    writeState(sessDir, 'implementing');

    await expect(continueCommand(sessionId, { projectDir }, deps)).rejects.toThrow(
      `Run ${sessionId} is still running. Stop it in the window that runs it, then run 'splitbrief continue ${sessionId} --project ${projectDir}'.`,
    );
  });

  it('continues a run that reached complete without a passing review', async () => {
    const projectDir = makeTmpProject();
    const sessDir = makeSessionDir(projectDir, '2025-04-01-done');
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId: '2025-04-01-done' });
    writeState(sessDir, 'complete');

    await continueCommand('2025-04-01-done', { projectDir, json: true }, deps);

    // A passing review is what closes a run; reaching the last phase without one does not.
    expect(headlessRuns).toHaveLength(1);
  });

  it('closed-run refusal frames the resolved saved session once', async () => {
    const projectDir = makeTmpProject();
    const sessionId = '2025-04-01-closed';
    const sessDir = makeSessionDir(projectDir, sessionId);
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId });
    saveState(
      { projectDir, sessionId },
      {
        ...createInitialState('test-feature'),
        ...RUN_CREW,
        phase: 'complete',
        reviewStatus: 'passed',
      },
    );

    const stdout = mockStdoutWrite();
    try {
      await expect(continueCommand(sessionId, { projectDir, json: true }, deps)).rejects.toThrow(
        /Run 2025-04-01-closed is closed \(complete\); nothing to resume\./,
      );
      expect(
        expectFrame(stdout.mock.calls.map(([line]) => String(line)).join(''), sessionId, 1, {
          kind: 'closed',
          as: 'complete',
        }),
      ).toEqual([expect.objectContaining({ type: 'error' })]);
    } finally {
      stdout.mockRestore();
    }
    expect(headlessRuns).toHaveLength(0);
  });

  it('continue by alias frames the resolved saved session once', async () => {
    const projectDir = makeTmpProject();
    const sessionId = '2025-04-01-parked';
    const sessDir = makeSessionDir(projectDir, sessionId);
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId });
    writeState(sessDir, 'reviewing-briefs');

    const stdout = mockStdoutWrite();
    try {
      await continueCommand('1', { projectDir, json: true }, deps);
      expectFrame(stdout.mock.calls.map(([line]) => String(line)).join(''), sessionId, 0, {
        kind: 'open',
      });
    } finally {
      stdout.mockRestore();
    }

    expect(headlessRuns).toHaveLength(1);
    expect(headlessRuns[0]).toMatchObject({
      feature: 'test-feature',
      projectDir,
      state: { phase: 'reviewing-briefs' },
      sessionId,
    });
  });

  it('refuses a scripted action on a stale run whose owner process is still alive', async () => {
    const projectDir = makeTmpProject();
    const sessionId = '2026-11-18-stale-owner';
    const sessDir = makeSessionDir(projectDir, sessionId);
    writeLockfile(sessDir, { sessionId, lastAliveMs: Date.now() - 60_000 });
    saveState(
      { projectDir, sessionId },
      { ...createInitialState('test-feature'), ...RUN_CREW, phase: 'implementing' },
    );
    const path = join(sessDir, 'state.json');
    const before = readFileSync(path, 'utf8');

    await expect(
      continueCommand(
        sessionId,
        { projectDir, plain: true, action: parseContinueActionOption('end-run') },
        deps,
      ),
    ).rejects.toThrow(/unresponsive/);

    expect(headlessRuns).toHaveLength(0);
    expect(renderRuns).toHaveLength(0);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  it('uses the observer command options when this terminal explicitly continues the run', async () => {
    const projectDir = makeTmpProject();
    const sessionId = '2026-11-18-observer-options';
    const ref = { projectDir, sessionId };
    const sessDir = makeSessionDir(projectDir, sessionId);
    writeLockfile(sessDir, { sessionId });
    const state = {
      ...createInitialState('test-feature'),
      ...RUN_CREW,
      phase: 'planning' as const,
    };
    saveState(ref, state);
    writeConfig(
      projectDir,
      makeConfig({ planner: { kind: 'cli', tool: 'claude-code', model: 'original' } }),
    );
    const skillDir = join(projectDir, '.agents', 'skills', 'observer-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: Observer skill\ndescription: Keep the override.\n---\n',
    );
    const prepareExecution = vi.fn(prepareResume);
    let app: AppProps | undefined;
    const renderApp: ContinueDeps['renderApp'] = async (element) => {
      app = element.props as AppProps;
    };
    const previousTTY = process.stdout.isTTY;
    process.stdout.isTTY = true;
    vi.stubEnv('CI', undefined);
    try {
      await continueCommand(
        sessionId,
        {
          projectDir,
          plannerModel: 'viewer-model',
          skills: ['observer-skill'],
          allowRepoRunners: true,
        },
        createDeps({ prepareExecution, renderApp }),
      );
    } finally {
      if (previousTTY === undefined) delete (process.stdout as { isTTY?: boolean }).isTTY;
      else process.stdout.isTTY = previousTTY;
      vi.unstubAllEnvs();
    }
    expect(prepareExecution).not.toHaveBeenCalled();
    expect(configStore.get().config?.planner).toMatchObject({ model: 'viewer-model' });
    expect(atRestResumePolicy(ref).allowRepoRunners).toBe(true);

    const sessionSelect = app?.workflowDeps?.sessionSelect;
    if (sessionSelect === undefined)
      throw new Error('Expected the observer continuation controls.');
    writeLockfile(sessDir, { sessionId, exitedAt: Date.now() });
    const run = readRunRecord(ref, false);
    routerStore.updateRun({ run });
    await continueRunInPlace({
      record: run,
      state,
      deps: {
        ...sessionSelect,
        prepareResume: async ({ state: resumeState }) => {
          const config = configStore.get().config;
          if (config === null) throw new Error('Expected the continuation config.');
          return prepareExecution({
            existingSession: ref,
            feature: state.feature,
            resumeState,
            effectiveConfig: config,
            configWarnings: [],
            signal: new AbortController().signal,
            policy: atRestResumePolicy(ref),
          });
        },
      },
    });

    expect(routerStore.get()).toMatchObject({
      execution: { kind: 'local', selectedSkills: [{ id: 'observer-skill' }] },
    });
  });

  it('resume reauthorizes the existing session without creating another', async () => {
    const projectDir = makeTmpProject();
    const sessionId = '2025-04-01-exact-resume';
    const sessDir = makeSessionDir(projectDir, sessionId);
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId });
    writeState(sessDir, 'implementing');
    const prepare = vi.fn(prepareResume);
    deps = createDeps({ prepareExecution: prepare });

    await continueCommand(sessionId, { projectDir, json: true }, deps);

    expect(prepare).toHaveBeenCalledOnce();
    expect(prepare.mock.calls[0]?.[0]).toMatchObject({
      existingSession: { projectDir, sessionId },
      policy: { purpose: 'resume', interaction: 'headless' },
    });
    expect(readdirSync(join(projectDir, SPLITBRIEF_DIR, 'sessions'))).toEqual([sessionId]);
    expect(headlessRuns[0]).toMatchObject({ sessionId, state: { phase: 'implementing' } });
  });

  it.each(['--json', '--plain'])(
    'continue %s answers an existing saved PLAN round once',
    async (mode) => {
      const projectDir = realpathSync(makeTmpProject());
      createTestGitRepo(projectDir);
      const sessionId = 'continue-saved-plan';
      const ref = { projectDir, sessionId };
      const question: ClarificationQuestion = {
        id: 'greeting',
        type: 'input',
        text: 'What greeting?',
        default: 'Hello, world!',
      };
      const text = questionsText([question]);
      const answer = '1. What greeting?\nHello, world!';
      saveState(
        ref,
        makeWorkflowState({
          phase: 'planning',
          pendingPlannerConversation: {
            call: 'plan',
            text,
            questions: [question],
            answers: [],
            answered: false,
          },
        }),
      );
      writeConfig(
        projectDir,
        makeConfig({
          reviewer: 'none',
          workflow: { approve: 'none', isolation: 'none' },
          validation: { testCommand: 'true', endChecks: false },
        }),
      );
      const prompts: string[] = [];
      const planner = makePlanner({
        typedCall: typedCallAnswering((prompt) => {
          prompts.push(prompt);
          return planFromTasks([makeTask()]);
        }),
      });
      const stdout = mockStdoutWrite();
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        await continueFromCli(
          [sessionId, '--project', projectDir, mode],
          createDeps({
            prepareExecution: async (input) => {
              if (!('existingSession' in input)) throw new Error('expected resume preparation');
              return {
                kind: 'prepared',
                execution: preparedHeadlessExecution({
                  ...input.existingSession,
                  feature: input.feature,
                  resumeState: input.resumeState,
                }),
              };
            },
            runHeadless: (options) =>
              runHeadless({
                ...options,
                _planner: planner,
                _implementer: makeImplementer(),
              }),
          }),
        );
      } finally {
        stdout.mockRestore();
        stderr.mockRestore();
      }

      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain(`User:\n${answer}`);
      expect(loadState(ref)).toMatchObject({
        phase: 'complete',
        userAnswers: [{ reply: text, answer }],
      });
      expect(readdirSync(join(projectDir, SPLITBRIEF_DIR, 'sessions'))).toEqual([sessionId]);
    },
  );

  it('refuses an interactive continue without a terminal before its recovery action writes', async () => {
    const projectDir = makeTmpProject();
    const sessionId = '2025-04-01-no-terminal';
    writeLockfile(makeSessionDir(projectDir, sessionId), { exitedAt: Date.now(), sessionId });
    saveState(
      { projectDir, sessionId },
      {
        ...createInitialState('test-feature'),
        ...RUN_CREW,
        phase: 'implementing',
        tasks: [makeTask({ id: 'T001' })],
        pendingRecovery: makeRecoveryIssue({}),
      },
    );
    const statePath = join(sessionDir(projectDir, sessionId), 'state.json');
    const before = readFileSync(statePath, 'utf8');
    delete (process.stdin as { isTTY?: boolean }).isTTY;

    for (const action of [undefined, parseContinueActionOption('retry')]) {
      await expect(
        continueCommand(sessionId, { projectDir, ...(action && { action }) }, deps),
      ).rejects.toMatchObject({
        message: expect.stringContaining('interactive mode needs a TTY — use --json or --plain'),
        exitCode: 1,
      });
    }
    expect(readFileSync(statePath, 'utf8')).toBe(before);
    expect(renderRuns).toHaveLength(0);
    expect(headlessRuns).toHaveLength(0);
  });

  it.each([
    { action: 'plain', stage: 'after isolation', edit: 'REVIEW' },
    { action: 'plain', stage: 'after Settings', edit: 'REVIEW' },
    { action: 'retry', stage: 'after isolation', edit: 'REVIEW' },
    { action: 'retry', stage: 'after Settings', edit: 'REVIEW' },
    { action: 'switch-seat', stage: 'after isolation', edit: 'REVIEW' },
    { action: 'switch-seat', stage: 'after Settings', edit: 'REVIEW' },
    { action: 'switch-seat', stage: 'after isolation', edit: 'BUILD' },
    { action: 'switch-seat', stage: 'after Settings', edit: 'BUILD' },
    { action: 'switch-seat', stage: 'after isolation', edit: 'BUILD with --implementer codex' },
    { action: 'switch-seat', stage: 'after Settings', edit: 'BUILD with --implementer codex' },
  ] as const)('uses fresh runner settings for $action $stage (edits $edit)', async (test) => {
    const { action, stage, edit } = test;
    const projectDir = makeTmpProject();
    const ref = { projectDir, sessionId: 'workspace-runner-retry' };
    const feature = 'Keep the same saved request';
    const switching = action === 'switch-seat';
    const fixRunner = stage === 'after Settings';
    const tuneBuild = edit !== 'REVIEW';
    const displaced = edit === 'BUILD with --implementer codex';
    const model = 'claude-sonnet-4-6';
    const budget = 8192;
    const invocationBudget = displaced && fixRunner ? 16384 : undefined;
    const profile = tuneBuild ? 'default' : 'small';
    const switchSpec = tuneBuild
      ? `switch-seat:claude-code:${model}@high`
      : 'switch-seat:claude-code';
    writeConfig(
      projectDir,
      makeConfig({
        planner: { kind: 'cli', tool: 'claude-code' },
        reviewer: { kind: 'cli', tool: 'claude-code', model: 'old-review' },
        implementer: { kind: 'cli', tool: 'codex' },
        ...(!tuneBuild && {
          implementerProfiles: {
            default: 'primary',
            profiles: {
              primary: { kind: 'cli', tool: 'codex' },
              small: { kind: 'cli', tool: 'opencode' },
            },
          },
        }),
      }),
    );
    writeFileSync(join(projectDir, 'package.json'), '{"workspaces":["packages/*"]}');
    const state: WorkflowState = {
      ...createInitialState(feature),
      ...RUN_CREW,
      phase: 'implementing',
      tasks: [makeTask({ id: 'T001' })],
      ...(action !== 'plain' && {
        pendingRecovery: makeRecoveryIssue(
          switching
            ? {
                reason: 'runner-usage-limit',
                seat: 'build',
                selectedImplementerProfile: profile,
                availableActions: ['retry-same-worker', 'switch-seat', 'end-run'],
                recommendedAction: 'switch-seat',
                switchSeat: { seat: 'build', candidates: [{ tool: 'claude-code' }] },
              }
            : { selectedImplementerProfile: 'primary' },
        ),
      }),
    };
    saveState(ref, state);

    const opts = {
      plannerModel: 'invocation-plan',
      allowHooks: true,
      allowRepoRunners: true,
      ...(displaced && { implementer: 'codex' as const, implementerArgs: ['--codex-only'] }),
      ...(invocationBudget !== undefined && { implementerContextLength: invocationBudget }),
    };
    const configFile = join(projectDir, SPLITBRIEF_DIR, CONFIG_FILE);
    const saveBudget = async () => {
      const def = SETTINGS_DEFS.find(({ id }) => id === 'implementer.contextLength');
      if (def === undefined) throw new Error('Expected the Prompt budget setting.');
      expect(await saveSetting(def, () => ({ value: budget }))).toMatchObject({ kind: 'saved' });
      expect(readConfigDocument(projectDir).document.getIn(['implementer', 'context_length'])).toBe(
        budget,
      );
    };
    const prepare = vi.fn(async (input: PrepareExecutionInput): Promise<PreparationOutcome> => {
      const config = input.effectiveConfig;
      const checks = buildIsolationChecks(projectDir, config.workflow.isolation);
      if (checks.some((check) => check.severity === 'blocker')) {
        return {
          kind: 'blocked',
          report: {
            ...readyReport(projectDir),
            status: 'blocked',
            counts: { ok: 0, info: 0, warning: 0, blocker: 1 },
            sections: [{ id: 'repo', title: 'Repository', checks }],
          },
        };
      }
      const reviewer = readActiveRunner({ config, role: 'reviewer' });
      if (fixRunner && (reviewer.kind !== 'cli' || reviewer.model !== 'corrected-review')) {
        return {
          kind: 'blocked',
          report: {
            ...readyReport(projectDir),
            status: 'blocked',
            counts: { ok: 0, info: 0, warning: 0, blocker: 1 },
            sections: [
              {
                id: 'runners',
                title: 'Runners',
                checks: [
                  {
                    id: 'runners.preparation.reviewer',
                    severity: 'blocker',
                    summary: 'Choose the corrected REVIEW model.',
                  },
                ],
              },
            ],
          },
        };
      }
      return switching
        ? prepareResume(input)
        : { kind: 'failed', error: new Error('Reached the runner boundary.') };
    });

    await continueCommand(
      ref.sessionId,
      {
        ...opts,
        projectDir,
        ...(action !== 'plain' && {
          action: parseContinueActionOption(switching ? switchSpec : 'retry'),
        }),
      },
      createDeps({
        prepareExecution: prepare,
        initStores: async (dir, options) =>
          configStore.load(dir, workflowOptsToCLIOverrides(options ?? {})),
        renderApp: async (app) => {
          const ui = renderFeature(app, { cols: 90, rows: 25 });
          try {
            await vi.waitFor(() => expect(ui.lastFrame()).toContain('alt+c use your checkout'));
            if (switching) {
              expect(loadState(ref)?.pendingRecovery).toEqual(state.pendingRecovery);
              expect(readConfigDocument(projectDir).document.getIn(['implementer', 'tool'])).toBe(
                'codex',
              );
            }
            await flushEffects();
            const { document } = readConfigDocument(projectDir);
            document.setIn(['reviewer', 'model'], 'updated-review');
            if (displaced) document.setIn(['implementer', 'idle_warn_ms'], 60_000);
            if (switching && !tuneBuild) {
              // A later file edit must not erase the recovery-selected profile for this invocation.
              document.setIn(['implementer_profiles', 'profiles', 'small', 'tool'], 'opencode');
            }
            writeFileSync(configFile, document.toString());
            configStore.reloadIfChanged();
            if (tuneBuild && !fixRunner) await saveBudget();
            ui.stdin.write('\u001bc');
            await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
            if (fixRunner) {
              await vi.waitFor(() =>
                expect(ui.lastFrame()).toContain('Choose the corrected REVIEW model.'),
              );
              const { config } = configStore.get();
              if (config === null) throw new Error('Expected the current Settings config.');
              const updated = updateActiveRunner({
                config,
                role: 'reviewer',
                updater: (runner) => {
                  if (runner.kind !== 'cli') throw new Error('Expected the CLI reviewer.');
                  return { ...runner, model: 'corrected-review' };
                },
              });
              expect(await configStore.save(updated)).toMatchObject({ kind: 'saved' });
              if (tuneBuild) await saveBudget();
              ui.stdin.write('\r');
              await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(3));
            }
            if (switching) {
              await vi.waitFor(() => expect(loadState(ref)?.pendingRecovery).toBeUndefined());
            }
          } finally {
            ui.unmount();
          }
        },
      }),
    );

    const call = prepare.mock.calls[fixRunner ? 2 : 1]?.[0];
    expect(call).toMatchObject({
      feature,
      existingSession: ref,
      resumeState: { feature },
      effectiveConfig: {
        planner: { model: 'invocation-plan' },
        reviewer: { model: fixRunner ? 'corrected-review' : 'updated-review' },
        implementer: tuneBuild
          ? {
              tool: 'claude-code',
              model,
              effort: 'high',
              contextLength: invocationBudget ?? budget,
              ...(displaced && { idleWarnMs: 60_000 }),
            }
          : { tool: 'codex' },
        ...(!tuneBuild && {
          implementerProfiles: {
            profiles: {
              primary: { tool: 'codex' },
              small: { tool: switching ? 'claude-code' : 'opencode' },
            },
          },
        }),
        workflow: { isolation: 'none' },
      },
      policy: { allowRepoRunners: true, allowHooks: true },
    });
    if (displaced) expect(call?.effectiveConfig.implementer).not.toHaveProperty('args');
    expect(call?.resumeState?.pendingRecovery).toEqual(
      switching ? state.pendingRecovery : undefined,
    );
    expect(call?.resumeState?.retryProfile).toEqual(
      action === 'retry' ? { profile: 'primary', taskId: 'T001' } : undefined,
    );
    const continued = switching ? loadState(ref) : call?.resumeState;
    expect(continued?.pendingRecovery).toBeUndefined();
    expect(continued?.retryProfile).toEqual(
      action === 'plain' ? undefined : { profile: switching ? profile : 'primary', taskId: 'T001' },
    );
  });

  it('recovery before a pass frames the resolved saved session once', async () => {
    const projectDir = makeTmpProject();
    const cases = [
      { id: 'skip', action: 'skip', issue: {} as Partial<RecoveryIssue>, phase: 'implementing' },
      { id: 'retry', action: 'retry', issue: {} as Partial<RecoveryIssue>, phase: 'implementing' },
      {
        id: 'switch',
        action: 'switch-seat:codex',
        issue: {
          reason: 'runner-usage-limit',
          availableActions: ['retry-same-worker', 'switch-seat', 'end-run'],
          recommendedAction: 'switch-seat',
          switchSeat: { seat: 'build', candidates: [{ tool: 'codex' }] },
        } as Partial<RecoveryIssue>,
        phase: 'implementing',
      },
    ] as const;

    for (const testCase of cases) {
      const sessionId = `2025-04-01-action-${testCase.id}`;
      const sessDir = makeSessionDir(projectDir, sessionId);
      writeLockfile(sessDir, { exitedAt: Date.now(), sessionId });
      saveState(
        { projectDir, sessionId },
        {
          ...createInitialState('test-feature'),
          ...RUN_CREW,
          phase: testCase.phase,
          tasks: [makeTask({ id: 'T001' }), makeTask({ id: 'T002' })],
          pendingRecovery: makeRecoveryIssue(testCase.issue),
        },
      );

      const stdout = mockStdoutWrite();
      try {
        await continueCommand(
          sessionId,
          { projectDir, json: true, action: parseContinueActionOption(testCase.action) },
          deps,
        );
        expectFrame(stdout.mock.calls.map(([line]) => String(line)).join(''), sessionId, 0, {
          kind: 'open',
        });
      } finally {
        stdout.mockRestore();
      }

      const resumed = headlessRuns.find((run) => run.sessionId === sessionId);
      expect(resumed, testCase.id).toBeDefined();
      expect(resumed?.state?.pendingRecovery, testCase.id).toBeUndefined();
      if (testCase.id === 'skip') {
        expect(resumed?.state).toMatchObject({
          currentTaskIndex: 1,
          tasks: [
            { id: 'T001', status: 'skipped' },
            { id: 'T002', status: 'pending' },
          ],
        });
      }
    }
  });

  it('an explicit reviewer switch keeps the continue effort flag', async () => {
    const projectDir = makeTmpProject();
    const ref = { projectDir, sessionId: 'continue-effort' };
    makeSessionDir(projectDir, ref.sessionId);
    writeConfig(projectDir, makeConfig({ reviewer: { kind: 'cli', tool: 'codex' } }));
    const candidate = { tool: 'codex', model: 'gpt-6.1-sol' };
    saveState(
      ref,
      makeWorkflowState({
        ...RUN_CREW,
        phase: 'final-review',
        tasks: [makeTask()],
        pendingRecovery: makeRecoveryIssue({
          reason: 'runner-usage-limit',
          availableActions: ['switch-seat'],
          recommendedAction: 'switch-seat',
          switchSeat: { seat: 'review', candidates: [candidate] },
        }),
      }),
    );
    const preparations: PrepareExecutionInput[] = [];
    await continueCommand(
      ref.sessionId,
      {
        projectDir,
        json: true,
        action: parseContinueActionOption(`switch-seat:codex:${candidate.model}`),
        reviewerEffort: 'high',
      },
      createDeps({
        prepareExecution: async (input) => {
          preparations.push(input);
          return prepareResume(input);
        },
      }),
    );
    expect(preparations[0]?.effectiveConfig.reviewer).toMatchObject({
      ...candidate,
      effort: 'high',
    });

    for (const seat of ['review', 'plan', 'build'] as const) {
      for (const model of [undefined, candidate.model]) {
        const ref = { projectDir: makeTmpProject(), sessionId: `continue-${seat}-settings` };
        makeSessionDir(ref.projectDir, ref.sessionId);
        writeConfig(ref.projectDir, makeConfig());
        saveState(
          ref,
          makeWorkflowState({
            ...RUN_CREW,
            phase: seat === 'review' ? 'final-review' : 'implementing',
            tasks: [makeTask()],
            pendingRecovery: makeRecoveryIssue({
              reason: 'runner-usage-limit',
              availableActions: ['switch-seat'],
              recommendedAction: 'switch-seat',
              switchSeat: { seat, candidates: [{ tool: candidate.tool }] },
            }),
          }),
        );
        const prepare = vi.fn(prepareResume);
        const flags = {
          review: { reviewerEffort: 'high' },
          plan: { plannerEffort: 'high' },
          build: { implementerContextLength: 100_000 },
        } as const;
        await continueCommand(
          ref.sessionId,
          {
            projectDir: ref.projectDir,
            json: true,
            action: parseContinueActionOption(
              `switch-seat:${candidate.tool}${model ? `:${model}` : ''}`,
            ),
            ...flags[seat],
          },
          createDeps({ prepareExecution: prepare }),
        );
        const role = { review: 'reviewer', plan: 'planner', build: 'implementer' } as const;
        const runner = prepare.mock.calls[0]?.[0].effectiveConfig[role[seat]];
        expect(runner, `${seat} ${model ?? 'default model'}`).toMatchObject({
          tool: candidate.tool,
          ...(model !== undefined && { model }),
          ...(seat === 'build' ? { contextLength: 100_000 } : { effort: 'high' }),
        });
        if (model === undefined) expect(runner).not.toHaveProperty('model');
      }
    }
  });

  it('records the remembered catalog name when continuing on a fallback', async () => {
    const projectDir = makeTmpProject();
    const sessionId = 'catalog-fallback-continue';
    const sessDir = makeSessionDir(projectDir, sessionId);
    writeLockfile(sessDir, { exitedAt: 1, sessionId });
    writeConfig(projectDir, makeConfig({ implementer: { kind: 'cli', tool: 'claude-code' } }));
    saveState(
      { projectDir, sessionId },
      {
        ...createInitialState('catalog names'),
        ...RUN_CREW,
        phase: 'implementing',
        tasks: [makeTask()],
        pendingRecovery: makeRecoveryIssue({
          reason: 'runner-usage-limit',
          availableActions: ['switch-seat'],
          recommendedAction: 'switch-seat',
          switchSeat: { seat: 'build', candidates: [{ tool: 'codex', model: 'gpt-6-luna' }] },
        }),
      },
    );
    await saveRememberedCatalogs(projectDir, [
      { tool: 'codex', probedAt: 1, models: [{ id: 'gpt-6-luna', displayName: 'GPT-6-Luna' }] },
    ]);

    await continueCommand(
      sessionId,
      { projectDir, json: true, action: parseContinueActionOption('switch-seat:codex:gpt-6-luna') },
      deps,
    );

    expect(loadState({ projectDir, sessionId })?.seatSwitches?.[0]?.to).toBe(
      'OpenAI Codex CLI · GPT-6-Luna',
    );
  });

  it('preserves the config and pending recovery when the explicit replacement cannot prepare', async () => {
    const projectDir = makeTmpProject();
    const ref = { projectDir, sessionId: 'replacement-cannot-prepare' };
    makeSessionDir(projectDir, ref.sessionId);
    const configFile = join(projectDir, SPLITBRIEF_DIR, CONFIG_FILE);
    const before = writeConfig(
      projectDir,
      makeConfig({ implementer: { kind: 'cli', tool: 'codex' } }),
    );
    const issue = makeRecoveryIssue({
      reason: 'runner-usage-limit',
      availableActions: ['switch-seat', 'end-run'],
      recommendedAction: 'switch-seat',
      switchSeat: { seat: 'build', candidates: [{ tool: 'claude-code' }] },
    });
    saveState(ref, {
      ...createInitialState('test-feature'),
      ...RUN_CREW,
      phase: 'implementing',
      tasks: [makeTask()],
      pendingRecovery: issue,
    });
    await expect(
      continueCommand(
        ref.sessionId,
        {
          projectDir,
          json: true,
          action: parseContinueActionOption('switch-seat:claude-code'),
        },
        {
          ...deps,
          prepareExecution: async () => ({
            kind: 'failed',
            error: new Error('Could not prepare the selected seat'),
          }),
        },
      ),
    ).rejects.toMatchObject({ message: 'Could not prepare the selected seat' });
    expect(readFileSync(configFile, 'utf8')).toBe(before);
    expect(loadState(ref)?.pendingRecovery).toEqual(issue);
    expect(headlessRuns).toHaveLength(0);
  });

  it.each([
    { name: 'stops before the config write', interrupt: true },
    { name: 'releases the signal before mounting the TUI', interrupt: false },
  ])('interactive seat switch $name', async ({ interrupt }) => {
    const projectDir = makeTmpProject();
    const sessionId = 'interactive-seat-switch';
    const ref = { projectDir, sessionId };
    makeSessionDir(projectDir, sessionId);
    writeConfig(projectDir, makeConfig({ implementer: { kind: 'cli', tool: 'codex' } }));
    const configFile = join(projectDir, SPLITBRIEF_DIR, CONFIG_FILE);
    const before = readFileSync(configFile, 'utf8');
    const issue = makeRecoveryIssue({
      reason: 'runner-usage-limit',
      seat: 'build',
      selectedImplementerProfile: undefined,
      availableActions: ['switch-seat', 'end-run'],
      recommendedAction: 'switch-seat',
      switchSeat: { seat: 'build', candidates: [{ tool: 'claude-code' }] },
    });
    saveState(ref, {
      ...createInitialState('test-feature'),
      ...RUN_CREW,
      phase: 'implementing',
      tasks: [makeTask()],
      pendingRecovery: issue,
    });
    const listeners = process.listeners('SIGINT');
    const exitCode = process.exitCode;
    let listenersDuringPreparation = 0;
    const prepare = vi.fn<ContinueDeps['prepareExecution']>(async (input) => {
      listenersDuringPreparation = process.listenerCount('SIGINT');
      if (interrupt) process.emit('SIGINT', 'SIGINT');
      return prepareResume(input);
    });
    const render = vi.fn<ContinueDeps['renderApp']>(async () => {
      expect(process.listeners('SIGINT')).toEqual(listeners);
      expect(loadState(ref)?.pendingRecovery).toBeUndefined();
    });
    try {
      await continueCommand(
        sessionId,
        { projectDir, action: parseContinueActionOption('switch-seat:claude-code') },
        { ...deps, prepareExecution: prepare, renderApp: render },
      );
      if (interrupt) {
        expect(prepare.mock.calls[0]?.[0].signal.aborted).toBe(true);
        expect(process.exitCode).toBe(130);
        expect(readFileSync(configFile, 'utf8')).toBe(before);
        expect(loadState(ref)?.pendingRecovery).toEqual(issue);
        expect(render).not.toHaveBeenCalled();
      } else {
        expect(prepare).toHaveBeenCalledOnce();
        expect(render).toHaveBeenCalledOnce();
        expect(listenersDuringPreparation).toBe(listeners.length + 1);
      }
      expect(process.listeners('SIGINT')).toEqual(listeners);
    } finally {
      process.exitCode = exitCode;
    }
  });

  function haltedSwitch() {
    const projectDir = makeTmpProject();
    const sessionId = 'halted-seat-switch';
    const sessDir = makeSessionDir(projectDir, sessionId);
    writeLockfile(sessDir, { exitedAt: 1, sessionId });
    writeConfig(projectDir, makeConfig({ implementer: { kind: 'cli', tool: 'opencode' } }));
    const candidate = { tool: 'codex' };
    const ref = { projectDir, sessionId };
    saveState(ref, {
      ...createInitialState('seat switch'),
      ...RUN_CREW,
      phase: 'implementing',
      tasks: [makeTask()],
      pendingRecovery: makeRecoveryIssue({
        reason: 'runner-usage-limit',
        availableActions: ['retry-same-worker', 'switch-seat', 'end-run'],
        recommendedAction: 'switch-seat',
        switchSeat: { seat: 'build', candidates: [candidate] },
      }),
    });
    return {
      ref,
      stateFile: join(sessDir, 'state.json'),
      configFile: join(projectDir, SPLITBRIEF_DIR, CONFIG_FILE),
      opts: { projectDir, json: true, action: parseContinueActionOption('switch-seat:codex') },
    };
  }

  it('preserves the saved halt and config when resume preparation refuses the requested seat', async () => {
    const { ref, stateFile, configFile, opts } = haltedSwitch();
    const beforeState = readFileSync(stateFile, 'utf8');
    const beforeConfig = readFileSync(configFile, 'utf8');
    const reason = 'OpenAI Codex CLI executable identity changed after admission.';

    await expect(
      continueCommand(
        ref.sessionId,
        opts,
        createDeps({
          prepareExecution: async () => ({ kind: 'failed', error: new Error(reason) }),
        }),
      ),
    ).rejects.toThrow(reason);

    expect(readFileSync(stateFile, 'utf8')).toBe(beforeState);
    expect(readFileSync(configFile, 'utf8')).toBe(beforeConfig);
    expect(headlessRuns).toHaveLength(0);
  });

  it('prepares the requested Codex seat while the halt is pending and runs with the resolved state', async () => {
    const { ref, stateFile, configFile, opts } = haltedSwitch();
    const beforeState = readFileSync(stateFile, 'utf8');
    const beforeConfig = readFileSync(configFile, 'utf8');

    await continueCommand(
      ref.sessionId,
      opts,
      createDeps({
        prepareExecution: async (input) => {
          expect(input.effectiveConfig.implementer).toMatchObject({ tool: 'codex' });
          expect(readFileSync(stateFile, 'utf8')).toBe(beforeState);
          expect(readFileSync(configFile, 'utf8')).toBe(beforeConfig);
          return prepareResume(input);
        },
      }),
    );

    expect(headlessRuns).toHaveLength(1);
    expect(headlessRuns[0]?.state).toEqual(loadState(ref));
    expect(headlessRuns[0]?.state?.pendingRecovery).toBeUndefined();
    expect(YAML.parse(readFileSync(configFile, 'utf8')).implementer).toMatchObject({
      tool: 'codex',
    });
  });

  it('records the switched build seat, the file comment and its fallback kept', async () => {
    const projectDir = makeTmpProject();
    const sessionId = '2025-04-01-seat-of-record';
    const sessDir = makeSessionDir(projectDir, sessionId);
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId });
    writeConfig(
      projectDir,
      makeConfig({
        implementer: {
          kind: 'cli',
          tool: 'codex',
          fallback: { tool: 'opencode' },
        },
      }),
    );
    const configFile = join(projectDir, SPLITBRIEF_DIR, CONFIG_FILE);
    writeFileSync(configFile, `# the crew of record\n${readFileSync(configFile, 'utf8')}`);
    saveState(
      { projectDir, sessionId },
      {
        ...createInitialState('test-feature'),
        ...RUN_CREW,
        phase: 'implementing',
        tasks: [makeTask({ id: 'T001' })],
        pendingRecovery: makeRecoveryIssue({
          reason: 'runner-usage-limit',
          seat: 'build',
          selectedImplementerProfile: undefined,
          availableActions: ['retry-same-worker', 'switch-seat', 'end-run'],
          recommendedAction: 'switch-seat',
          switchSeat: { seat: 'build', candidates: [{ tool: 'claude-code' }] },
        }),
      },
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // `mockRestore` clears the recorded calls, so they are read before it runs.
    let warnings: string[] = [];

    try {
      await continueCommand(
        sessionId,
        { projectDir, json: true, action: parseContinueActionOption('switch-seat:claude-code') },
        deps,
      );
      warnings = warnSpy.mock.calls.map((call) => call.join(' '));
    } finally {
      warnSpy.mockRestore();
    }

    const yaml = readFileSync(configFile, 'utf8');
    expect(yaml).toContain('# the crew of record');
    expect(YAML.parse(yaml)).toMatchObject({
      implementer: {
        kind: 'cli',
        tool: 'claude-code',
        fallback: { tool: 'opencode' },
      },
    });
    expect(warnings).toContain('BUILD seat recorded in .splitbrief/config.yaml');
    expect(headlessRuns).toHaveLength(1);
  });

  it('names the halted seat as the seat left when a save under the halt moved the config', async () => {
    const projectDir = makeTmpProject();
    const sessionId = '2026-10-21-switch-after-save';
    const sessDir = makeSessionDir(projectDir, sessionId);
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId });
    saveState(
      { projectDir, sessionId },
      {
        ...createInitialState('test-feature'),
        ...RUN_CREW,
        phase: 'implementing',
        tasks: [makeTask({ id: 'T001' })],
        pendingRecovery: makeRecoveryIssue({
          reason: 'runner-usage-limit',
          seat: 'build',
          availableActions: ['retry-same-worker', 'switch-seat', 'end-run'],
          recommendedAction: 'switch-seat',
          switchSeat: {
            seat: 'build',
            from: { tool: 'codex' },
            candidates: [{ tool: 'claude-code' }],
          },
        }),
      },
    );
    // A `/crew` save while the halt waits moves the BUILD seat to OpenCode.
    writeConfig(projectDir, makeConfig({ implementer: { kind: 'cli', tool: 'opencode' } }));

    await continueCommand(
      sessionId,
      { projectDir, json: true, action: parseContinueActionOption('switch-seat:claude-code') },
      deps,
    );

    expect(loadState({ projectDir, sessionId })?.seatSwitches).toEqual([
      expect.objectContaining({ fromSeat: { tool: 'codex' }, toSeat: { tool: 'claude-code' } }),
    ]);
    expect(headlessRuns).toHaveLength(1);
  });

  it('keeps the brief on the named BUILD profile it halted on when the seat moves headlessly', async () => {
    const projectDir = makeTmpProject();
    const sessionId = '2026-10-21-switch-on-profile';
    const sessDir = makeSessionDir(projectDir, sessionId);
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId });
    writeConfig(
      projectDir,
      makeConfig({
        implementer: { kind: 'cli', tool: 'codex' },
        implementerProfiles: {
          default: 'big',
          profiles: {
            big: { kind: 'cli', tool: 'codex' },
            small: { kind: 'cli', tool: 'opencode' },
          },
        },
      }),
    );
    saveState(
      { projectDir, sessionId },
      {
        ...createInitialState('test-feature'),
        ...RUN_CREW,
        phase: 'implementing',
        tasks: [makeTask({ id: 'T001' })],
        pendingRecovery: makeRecoveryIssue({
          reason: 'runner-usage-limit',
          seat: 'build',
          selectedImplementerProfile: 'small',
          availableActions: ['retry-same-worker', 'switch-seat', 'end-run'],
          recommendedAction: 'switch-seat',
          switchSeat: { seat: 'build', candidates: [{ tool: 'claude-code' }] },
        }),
      },
    );

    await continueCommand(
      sessionId,
      { projectDir, json: true, action: parseContinueActionOption('switch-seat:claude-code') },
      deps,
    );

    const pin = { taskId: 'T001', profile: 'small' };
    expect(loadState({ projectDir, sessionId })?.retryProfile).toEqual(pin);
    expect(headlessRuns).toHaveLength(1);
    expect(headlessRuns[0]?.state?.retryProfile).toEqual(pin);
    const yaml = YAML.parse(readFileSync(join(projectDir, SPLITBRIEF_DIR, CONFIG_FILE), 'utf8'));
    expect(yaml.implementer_profiles).toMatchObject({
      default: 'big',
      profiles: { big: { tool: 'codex' }, small: { tool: 'claude-code' } },
    });
  });

  it('gives an inherited final review its own reviewer block after a seat switch', async () => {
    const projectDir = makeTmpProject();
    const sessionId = '2025-04-01-review-limit';
    const sessDir = makeSessionDir(projectDir, sessionId);
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId });
    const config = makeConfig({ planner: { kind: 'cli', tool: 'codex' } });
    writeConfig(projectDir, config);
    saveState(
      { projectDir, sessionId },
      {
        ...createInitialState('test-feature'),
        ...RUN_CREW,
        phase: 'final-review',
        tasks: [makeTask({ id: 'T001', status: 'done' })],
        currentTaskIndex: 1,
        pendingRecovery: makeRecoveryIssue({
          reason: 'runner-usage-limit',
          seat: 'review',
          phase: 'final-review',
          taskId: undefined,
          taskTitle: undefined,
          files: [],
          affectedTaskIds: [],
          availableActions: ['retry-same-worker', 'switch-seat', 'end-run'],
          recommendedAction: 'switch-seat',
          switchSeat: { seat: 'review', candidates: [{ tool: 'claude-code' }] },
        }),
      },
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await continueCommand(
        sessionId,
        { projectDir, json: true, action: parseContinueActionOption('switch-seat:claude-code') },
        deps,
      );
    } finally {
      warnSpy.mockRestore();
    }

    const recorded = YAML.parse(
      readFileSync(join(projectDir, SPLITBRIEF_DIR, CONFIG_FILE), 'utf8'),
    );
    expect(recorded.planner).toEqual(config.planner);
    expect(recorded.reviewer).toMatchObject({ kind: 'cli', tool: 'claude-code' });
    // The halt named no brief, so the run re-enters the review it never finished.
    expect(headlessRuns).toHaveLength(1);
    expect(headlessRuns[0]?.state?.phase).toBe('final-review');
    expect(headlessRuns[0]?.state?.pendingRecovery).toBeUndefined();
  });

  it('leaves the config of record alone when no seat moved', async () => {
    const projectDir = makeTmpProject();
    const sessionId = '2025-04-01-seat-unchanged';
    const sessDir = makeSessionDir(projectDir, sessionId);
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId });
    writeState(sessDir, 'implementing');
    writeConfig(projectDir, makeConfig({ implementer: { kind: 'cli', tool: 'codex' } }));
    const configFile = join(projectDir, SPLITBRIEF_DIR, CONFIG_FILE);
    const before = readFileSync(configFile, 'utf8');

    await continueCommand(sessionId, { projectDir, json: true }, deps);

    expect(readFileSync(configFile, 'utf8')).toBe(before);
  });

  it('does not skip a newer brief when the command answered a different halt', async () => {
    const projectDir = makeTmpProject();
    const sessionId = 'skip-after-halt-changed';
    const ref = { projectDir, sessionId };
    writeConfig(projectDir, makeConfig());
    const first = makeTask({ id: 'T001', status: 'failed' });
    const second = makeTask({ id: 'T002', status: 'failed' });
    const initial = makeWorkflowState({
      ...RUN_CREW,
      phase: 'implementing',
      tasks: [first, second],
      pendingRecovery: makeRecoveryIssue({ taskId: first.id }),
    });
    saveState(ref, initial);
    const observed = loadState(ref);
    if (observed === null) throw new Error('Expected the halt state');
    saveState(ref, {
      ...observed,
      currentTaskIndex: 1,
      pendingRecovery: makeRecoveryIssue({ id: 'later-halt', taskId: second.id }),
    });
    const newer = loadState(ref);

    await expect(
      applyPendingRecoveryAction({
        sessionId,
        state: observed,
        action: 'skip-current-task',
        opts: { projectDir, json: true },
      }),
    ).rejects.toMatchObject({ kind: 'workflow-recovery-changed' });
    expect(loadState(ref)).toEqual(newer);
  });

  it('end-run frames the resolved saved session once even when the halt does not offer it', async () => {
    const projectDir = makeTmpProject();
    const sessionId = '2025-04-01-action-end-run';
    const sessDir = makeSessionDir(projectDir, sessionId);
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId });
    reactivateExistingSession({ projectDir, sessionId });
    saveState(
      { projectDir, sessionId },
      {
        ...createInitialState('test-feature'),
        ...RUN_CREW,
        phase: 'implementing',
        tasks: [makeTask({ id: 'T001', status: 'failed' })],
        pendingRecovery: makeRecoveryIssue({
          availableActions: ['retry-same-worker', 'skip-current-task'],
          recommendedAction: 'retry-same-worker',
        }),
      },
    );

    const stdout = mockStdoutWrite();
    try {
      await continueCommand(
        undefined,
        { projectDir, json: true, action: parseContinueActionOption('end-run') },
        deps,
      );
      expectFrame(stdout.mock.calls.map(([line]) => String(line)).join(''), sessionId, 0, {
        kind: 'closed',
        as: 'ended',
      });
    } finally {
      stdout.mockRestore();
    }

    expect(headlessRuns).toHaveLength(0);
    expect(renderRuns).toHaveLength(0);
    const ref = { projectDir, sessionId };
    expect(loadState(ref)?.closed).toMatchObject({ as: 'ended' });
    expect(loadState(ref)?.pendingRecovery).toBeUndefined();
    expect(readSession(ref)?.status).toBe('ended');
    expect(readActive(projectDir)).toBeNull();
    const events = (await readRunEvents(ref)).events;
    expect(events.filter((event) => event.type === 'workflow_cancelled')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'recovery_resolved')).toEqual([
      expect.objectContaining({ action: 'end-run', outcome: 'aborted' }),
    ]);
  });

  it('ends a stopped run without pending recovery and never re-enters it', async () => {
    const projectDir = makeTmpProject();
    const sessionId = '2025-04-01-end-stopped-run';
    const sessDir = makeSessionDir(projectDir, sessionId);
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId });
    reactivateExistingSession({ projectDir, sessionId });
    saveState(
      { projectDir, sessionId },
      makeWorkflowState({
        ...RUN_CREW,
        phase: 'implementing',
        awaitingContinue: true,
        tasks: [makeTask({ id: 'T001', status: 'in_progress' })],
      }),
    );
    expect(loadState({ projectDir, sessionId })?.pendingRecovery).toBeUndefined();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    let logged: string[] = [];

    try {
      await continueCommand(
        sessionId,
        { projectDir, plain: true, action: parseContinueActionOption('end-run') },
        deps,
      );
    } finally {
      logged = logSpy.mock.calls.map((call) => call.join(' '));
      logSpy.mockRestore();
    }

    expect(logged).toEqual([`Run ${sessionId} closed. The files it wrote are still on disk.`]);
    expect(loadState({ projectDir, sessionId })?.closed?.as).toBe('ended');
    expect(readSession({ projectDir, sessionId })?.status).toBe('ended');
    expect(readActive(projectDir)).toBeNull();
    expect(
      (await readRunEvents({ projectDir, sessionId })).events.filter(
        (event) => event.type === 'workflow_cancelled',
      ),
    ).toHaveLength(1);
    expect(headlessRuns).toHaveLength(0);
    expect(renderRuns).toHaveLength(0);
  });

  it('ends a run saved as v3 and saves the close as v5', async () => {
    const projectDir = makeTmpProject();
    const sessionId = '2025-04-01-end-v3-run';
    const sessDir = makeSessionDir(projectDir, sessionId);
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId });
    reactivateExistingSession({ projectDir, sessionId });
    writeState(sessDir, 'reviewing-briefs', RUN_CREW);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await continueCommand(
        sessionId,
        { projectDir, plain: true, action: parseContinueActionOption('end-run') },
        deps,
      );
    } finally {
      logSpy.mockRestore();
    }

    expect(JSON.parse(readFileSync(join(sessDir, 'state.json'), 'utf8'))).toMatchObject({
      stateVersion: 5,
      closed: { as: 'ended' },
    });
    expect(readSession({ projectDir, sessionId })?.status).toBe('ended');
    expect(headlessRuns).toHaveLength(0);
  });

  it('refuses End run on an already closed run', async () => {
    const projectDir = makeTmpProject();
    const sessionId = '2025-04-01-end-closed-run';
    makeSessionDir(projectDir, sessionId);
    saveState(
      { projectDir, sessionId },
      makeWorkflowState({ ...RUN_CREW, closed: { as: 'ended', at: '2025-04-01T00:00:00.000Z' } }),
    );

    await expect(
      continueCommand(
        sessionId,
        { projectDir, plain: true, action: parseContinueActionOption('end-run') },
        deps,
      ),
    ).rejects.toMatchObject({
      exitCode: 1,
      message: expect.stringMatching(/is closed \(.*\); nothing to end\./),
    });
    expect(headlessRuns).toHaveLength(0);
  });

  it.each(['skip', 'retry', 'restore', 'switch-seat:codex'])(
    'still requires pending recovery for --action %s',
    async (action) => {
      const projectDir = makeTmpProject();
      const sessionId = '2025-04-01-retry-without-recovery';
      makeSessionDir(projectDir, sessionId);
      saveState(
        { projectDir, sessionId },
        makeWorkflowState({ ...RUN_CREW, phase: 'implementing' }),
      );

      await expect(
        continueCommand(
          sessionId,
          { projectDir, plain: true, action: parseContinueActionOption(action) },
          deps,
        ),
      ).rejects.toMatchObject({
        exitCode: 1,
        message: 'No pending recovery issue is available.',
      });
      expect(loadState({ projectDir, sessionId })?.closed).toBeUndefined();
      expect(headlessRuns).toHaveLength(0);
    },
  );

  it('closes a worktree run without saying its files are still on disk', async () => {
    const projectDir = makeTmpProject();
    const sessionId = '2025-04-01-action-end-run-worktree';
    const sessDir = makeSessionDir(projectDir, sessionId);
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId });
    saveState(
      { projectDir, sessionId },
      {
        ...createInitialState('test-feature'),
        ...RUN_CREW,
        phase: 'implementing',
        tasks: [makeTask({ id: 'T001' })],
        workspace: {
          kind: 'worktree',
          path: join(projectDir, '.trees', 'test-run'),
          base: { snapshotId: 'snapshot-1', head: null },
        },
        pendingRecovery: makeRecoveryIssue({
          status: 'awaiting-user',
          availableActions: ['end-run'],
          recommendedAction: 'end-run',
        }),
      },
    );

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    let logged: string[] = [];
    try {
      await continueCommand(
        sessionId,
        { projectDir, plain: true, action: parseContinueActionOption('end-run') },
        deps,
      );
    } finally {
      logged = logSpy.mock.calls.map((call) => call.join(' '));
      logSpy.mockRestore();
    }

    expect(loadState({ projectDir, sessionId })?.closed).toMatchObject({ as: 'ended' });
    expect(logged.join('\n')).toContain(`Run ${sessionId} closed.`);
    expect(logged.join('\n')).not.toContain('still on disk');
    expect(headlessRuns).toHaveLength(0);
  });

  it('exits 1 on --action restore when the halt is not a partial Apply', async () => {
    const projectDir = makeTmpProject();
    const sessionId = '2025-04-01-action-restore-blocked';
    const sessDir = makeSessionDir(projectDir, sessionId);
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId });
    saveState(
      { projectDir, sessionId },
      {
        ...createInitialState('test-feature'),
        ...RUN_CREW,
        phase: 'implementing',
        tasks: [makeTask({ id: 'T001' })],
        pendingRecovery: makeRecoveryIssue({ status: 'awaiting-user' }),
      },
    );

    await expect(
      continueCommand(
        sessionId,
        { projectDir, json: true, action: parseContinueActionOption('restore') },
        deps,
      ),
    ).rejects.toMatchObject({ exitCode: 1 });
    expect(headlessRuns).toHaveLength(0);
  });

  it('exits 1 when the named action is not one the halt offers', async () => {
    const projectDir = makeTmpProject();
    const sessionId = '2025-04-01-action-blocked';
    const sessDir = makeSessionDir(projectDir, sessionId);
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId });
    saveState(
      { projectDir, sessionId },
      {
        ...createInitialState('test-feature'),
        ...RUN_CREW,
        phase: 'implementing',
        tasks: [makeTask({ id: 'T001' })],
        pendingRecovery: makeRecoveryIssue({
          availableActions: ['retry-same-worker', 'end-run'],
          recommendedAction: 'retry-same-worker',
        }),
      },
    );

    await expect(
      continueCommand(
        sessionId,
        { projectDir, json: true, action: parseContinueActionOption('skip') },
        deps,
      ),
    ).rejects.toMatchObject({ exitCode: 1, message: expect.stringContaining('is not available') });
    expect(headlessRuns).toHaveLength(0);
  });

  it('rejects a session with an older stateVersion via loadState filtering', async () => {
    const projectDir = makeTmpProject();
    const sessDir = makeSessionDir(projectDir, '2025-04-01-old');
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId: '2025-04-01-old' });
    writeState(sessDir, 'implementing', { stateVersion: 1 });

    await expect(continueCommand('2025-04-01-old', { projectDir }, deps)).rejects.toThrow(
      /no usable saved state/,
    );
  });

  it('resumes a run that saved a workflow mode, with its approve mapped onto plan', async () => {
    const projectDir = makeTmpProject();
    const sessDir = makeSessionDir(projectDir, '2025-04-01-saved-mode');
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId: '2025-04-01-saved-mode' });
    writeState(sessDir, 'implementing', { mode: 'speckit', approve: 'all' });

    await continueCommand('2025-04-01-saved-mode', { projectDir, json: true }, deps);

    expect(headlessRuns).toHaveLength(1);
    expect(headlessRuns[0]?.state).toMatchObject({ mode: 'speckit', approve: 'plan' });
  });

  it('rehydrates the skills selection from persisted state on resume', async () => {
    const projectDir = makeTmpProject();
    const sessDir = makeSessionDir(projectDir, '2025-04-01-skills');
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId: '2025-04-01-skills' });
    writeState(sessDir, 'implementing', { selectedSkills: ['typescript', 'react'] });

    await continueCommand('2025-04-01-skills', { projectDir }, deps);

    expect(renderRuns).toHaveLength(1);
    expect([...skillsStore.get().selected].sort()).toEqual(['react', 'typescript']);
  });

  describe('diagnostics before the screen mounts', () => {
    let stderrSpy: MockInstance<typeof process.stderr.write>;

    beforeEach(() => {
      stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    });

    afterEach(() => {
      stderrSpy.mockRestore();
    });

    function onStderr(text: string): number {
      return stderrSpy.mock.calls.filter(([chunk]) => String(chunk).includes(text)).length;
    }

    const RETIRED_WARNING = [
      expect.arrayContaining([
        { kind: 'retired-value', notice: expect.stringContaining(RETIRED_NOTICE) },
      ]),
    ];

    it('hands a notice its own config raises to the run preparation and writes none to stderr when the continue mounts the screen', async () => {
      const projectDir = sessionWithRetiredKey('2025-04-01-config-notice');
      const preparations: PrepareExecutionInput[] = [];

      await continueFromCli(
        ['2025-04-01-config-notice', '--project', projectDir],
        createDeps({
          prepareExecution: async (input) => {
            preparations.push(input);
            return prepareResume(input);
          },
        }),
      );

      expect(renderRuns).toHaveLength(1);
      expect(onStderr(RETIRED_NOTICE)).toBe(0);
      expect(preparations.map((input) => input.configWarnings)).toEqual(RETIRED_WARNING);
    });

    it('hands a notice its own config raises to the run preparation and writes none to stderr when the continue fails before the screen mounts', async () => {
      const projectDir = sessionWithRetiredKey('2025-04-01-config-notice-refused');
      const preparations: PrepareExecutionInput[] = [];

      await expect(
        continueFromCli(
          ['2025-04-01-config-notice-refused', '--project', projectDir],
          createDeps({
            prepareExecution: async (input) => {
              preparations.push(input);
              throw new Error('refused');
            },
          }),
        ),
      ).rejects.toThrow('refused');

      expect(onStderr(RETIRED_NOTICE)).toBe(0);
      expect(preparations.map((input) => input.configWarnings)).toEqual(RETIRED_WARNING);
    });

    it('hands a notice its own config raises to the run preparation and writes none to stderr when the continue has no screen', async () => {
      const projectDir = sessionWithRetiredKey('2025-04-01-config-notice-headless');
      const preparations: PrepareExecutionInput[] = [];
      let writtenAtOnce = -1;

      await continueFromCli(
        ['2025-04-01-config-notice-headless', '--json', '--project', projectDir],
        createDeps({
          prepareExecution: async (input) => {
            preparations.push(input);
            return prepareResume(input);
          },
          runHeadless: async () => {
            writtenAtOnce = onStderr(RETIRED_NOTICE);
          },
        }),
      );

      expect(writtenAtOnce).toBe(0);
      expect(onStderr(RETIRED_NOTICE)).toBe(0);
      expect(preparations.map((input) => input.configWarnings)).toEqual(RETIRED_WARNING);
    });

    it('writes a --project warning for a folder inside the repository to stderr once', async () => {
      const projectDir = realpathSync(makeTmpProject());
      createTestGitRepo(projectDir);
      const subdir = join(projectDir, 'pkg');
      mkdirSync(subdir);
      const sessDir = makeSessionDir(projectDir, '2025-04-01-project-subdir');
      writeLockfile(sessDir, { exitedAt: Date.now(), sessionId: '2025-04-01-project-subdir' });
      writeState(sessDir, 'implementing');
      writeConfig(projectDir, makeConfig());
      const warning = `--project ${subdir} is inside git repository ${projectDir}; using repository root.`;

      await continueFromCli(
        ['2025-04-01-project-subdir', '--project', subdir],
        createDeps({ setupWorkflow }),
      );

      expect(onStderr(warning)).toBe(1);
    });
  });

  it('strips terminal control bytes from the pre-TUI resume status line', async () => {
    const projectDir = makeTmpProject();
    const sessDir = makeSessionDir(projectDir, '2025-04-01-osc');
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId: '2025-04-01-osc' });
    writeState(sessDir, 'implementing', { feature: 'add \u001b]0;pwned\u0007login' });

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    let logged: string[] = [];
    try {
      await continueCommand('2025-04-01-osc', { projectDir }, deps);
    } finally {
      logged = logSpy.mock.calls.map((call) => call.join(' '));
      logSpy.mockRestore();
    }

    const resumeLine = logged.find((line) => line.includes('Resuming:'));
    expect(resumeLine).toBeDefined();
    expect(resumeLine).toContain('add login');
    expect(resumeLine).not.toContain('\u001b');
    expect(resumeLine).not.toContain('pwned');
  });

  it('keeps the words of a task written on two lines apart on the resume status line, with no phase id', async () => {
    const projectDir = makeTmpProject();
    const sessDir = makeSessionDir(projectDir, '2025-04-01-two-lines');
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId: '2025-04-01-two-lines' });
    writeState(sessDir, 'implementing', { feature: 'Add fixtures,\nas one task' });

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    let logged: string[] = [];
    try {
      await continueCommand('2025-04-01-two-lines', { projectDir }, deps);
    } finally {
      logged = logSpy.mock.calls.map((call) => call.join(' '));
      logSpy.mockRestore();
    }

    expect(logged.find((line) => line.includes('Resuming:'))).toBe(
      'Resuming: Add fixtures, as one task (task 1/1)',
    );
  });

  it('names the last brief, not one past it, when a run resumes after every brief settled', async () => {
    const projectDir = makeTmpProject();
    const sessDir = makeSessionDir(projectDir, '2025-04-01-all-settled');
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId: '2025-04-01-all-settled' });
    writeState(sessDir, 'final-review', {
      currentTaskIndex: 1,
      tasks: [
        {
          id: 'T001',
          title: 'task-1',
          action: 'create',
          file: 'src/test.ts',
          dependsOn: [],
          description: 'Test task',
          tests: [],
          constraints: [],
          typeDefs: '',
          implementationSteps: [],
          status: 'done',
        },
      ],
    });

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    let logged: string[] = [];
    try {
      await continueCommand('2025-04-01-all-settled', { projectDir }, deps);
    } finally {
      logged = logSpy.mock.calls.map((call) => call.join(' '));
      logSpy.mockRestore();
    }

    expect(logged.find((line) => line.includes('Resuming:'))).toContain('task 1/1)');
  });

  it('resumes an interrupted session on Windows without a platform rejection', async () => {
    const projectDir = makeTmpProject();
    const sessDir = makeSessionDir(projectDir, '2025-04-01-win-resume');
    writeLockfile(sessDir, { exitedAt: Date.now(), sessionId: '2025-04-01-win-resume' });
    writeState(sessDir, 'implementing');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const restorePlatform = mockPlatform('win32');
    try {
      await continueCommand('2025-04-01-win-resume', { projectDir }, deps);
    } finally {
      restorePlatform();
      logSpy.mockRestore();
    }

    expect(renderRuns).toHaveLength(1);
  });
});

describe('continueCommand --action accept-as-is|apply|apply-as-is|discard|end-run', () => {
  const SESSION_ID = '2026-10-04-ready-run';
  const FIVE = 'one\ntwo\nthree\nfour\nfive\n';
  const read = (root: string, file: string): string => readFileSync(join(root, file), 'utf8');
  const HALTED_AT = '2026-10-04T00:00:00.000Z';
  const ACCEPTED = {
    at: HALTED_AT,
    findings: ['missing test'],
    redChecks: [{ id: 'V1', command: 'npm test', lastLine: 'Error: 2 specs failed' }],
  } satisfies NonNullable<WorkflowState['acceptedAsIs']>;
  const ACCEPTED_SENTENCE =
    'Run accepted as is with 1 red check and 1 open finding: V1 failed · npm test · Error: 2 specs failed; missing test.';
  const applyAsIs = (projectDir: string) =>
    `splitbrief continue ${SESSION_ID} --project ${projectDir} --action apply-as-is --json`;
  const NO_TTY_HOOK_REFUSAL =
    'Hook config is not trusted and no TTY available. Re-run with --allow-hooks to trust it (CI usage).';
  const HOOK_DISCLOSURE = 'SPLITBRIEF config declares hooks this machine has not trusted:';
  const stateFile = (projectDir: string): string =>
    readFileSync(join(sessionDir(projectDir, SESSION_ID), 'state.json'), 'utf8');

  beforeEach(() => {
    resetAllStores();
    headlessRuns = [];
    renderRuns = [];
    deps = createDeps();
  });

  afterEach(() => {
    if (tmp) cleanupTempDir(tmp);
    tmp = '';
  });

  function saveReady(run: ApplyRun, overrides: Partial<WorkflowState> = {}): void {
    saveState(
      { projectDir: run.dir, sessionId: SESSION_ID },
      makeWorkflowState({
        ...RUN_CREW,
        phase: 'complete',
        reviewStatus: 'passed',
        workspace: run.workspace,
        ...overrides,
      }),
    );
  }

  /**
   * A final review that failed on one finding while the check V1 is red: the halt that offers
   * Accept as is. `review.md` holds what the review wrote.
   */
  function saveRedHalt(projectDir: string, overrides: Partial<WorkflowState> = {}): void {
    const ref = { projectDir, sessionId: SESSION_ID };
    saveState(
      ref,
      makeWorkflowState({
        ...RUN_CREW,
        phase: 'complete',
        reviewStatus: 'failed',
        tasks: [makeTask({ status: 'done' })],
        review: {
          cycle: 0,
          at: HALTED_AT,
          outcome: 'fail',
          verification: [],
          redInputs: [{ id: 'V1.1', text: 'npm test failed in src/hello.test.ts' }],
          verdict: {
            tasks: [{ id: makeTask().id, plan: 'met', note: '' }],
            criteria: [],
            findings: [
              {
                id: 'F1',
                kind: 'defect',
                severity: 'blocking',
                taskId: null,
                file: null,
                line: null,
                text: 'missing test',
                acceptance: null,
                checkIds: null,
                criterionId: null,
              },
            ],
          },
        },
        pendingTriage: {
          inputs: [
            {
              id: 'V1.1',
              kind: 'defect',
              source: 'check',
              text: 'npm test failed in src/hello.test.ts',
              file: 'src/hello.test.ts',
              checkIds: ['V1'],
              command: 'npm test',
              output: 'RUN v4\nError: 2 specs failed\n',
            },
          ],
        },
        pendingRecovery: buildReviewFailedRecoveryIssue({
          blocking: 2,
          phase: 'complete',
          createdAt: HALTED_AT,
          acceptAsIs: true,
        }),
        ...overrides,
      }),
    );
    writeSpecFile(ref, 'review.md', '### Verdict\n\nfail\n');
  }

  /** A stopped run with no workspace: its briefs wrote into the project folder. */
  function stoppedProject(): string {
    const projectDir = makeTmpProject();
    writeLockfile(makeSessionDir(projectDir, SESSION_ID), {
      exitedAt: Date.now(),
      sessionId: SESSION_ID,
    });
    return projectDir;
  }

  /** A task review too large to send, halted between two briefs: its accept skips that review. */
  function saveTooLargeTaskReview(projectDir: string): RecoveryIssue {
    const issue = buildReviewInputTooLargeRecoveryIssue({
      phase: 'implementing',
      failure: {
        kind: 'input-too-large',
        figures: { unit: 'characters', size: 900_000, limit: 400_000 },
        promptSize: { characters: 900_000 },
        changeFile: '.splitbrief/reviews/run-1.diff',
        workspaceDir: projectDir,
      },
      tool: 'codex',
      acceptAsIs: true,
      createdAt: HALTED_AT,
    });
    saveState(
      { projectDir, sessionId: SESSION_ID },
      makeWorkflowState({
        ...RUN_CREW,
        phase: 'implementing',
        tasks: [makeTask({ status: 'done' }), makeTask({ id: 'T002', dependsOn: ['T001'] })],
        pendingScheduledReview: { afterTaskId: makeTask().id },
        pendingRecovery: issue,
      }),
    );
    return issue;
  }

  /** What the command wrote to each stream; stdout belongs to the NDJSON records alone. */
  function captureOutput(): { stdout: () => string; stderr: () => string; restore: () => void } {
    const out = mockStdoutWrite();
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const text = (spy: typeof out): string =>
      spy.mock.calls.map((call) => String(call[0])).join('');
    let written = { stdout: '', stderr: '' };
    return {
      stdout: () => written.stdout,
      stderr: () => written.stderr,
      restore: () => {
        written = { stdout: text(out), stderr: text(err) };
        out.mockRestore();
        err.mockRestore();
      },
    };
  }

  async function settle(
    run: Pick<ApplyRun, 'dir'>,
    action: 'accept-as-is' | 'apply' | 'apply-as-is' | 'discard' | 'restore',
    flags: { json?: true; allowHooks?: true } = { json: true },
  ): Promise<void> {
    await continueCommand(
      SESSION_ID,
      { projectDir: run.dir, ...flags, action: parseContinueActionOption(action) },
      deps,
    );
  }

  /** A config with one hook that this machine has not trusted. */
  function writeUntrustedHooks(projectDir: string): void {
    writeConfig(
      projectDir,
      makeConfig({
        hooks: {
          pre_task: [
            {
              command: 'node',
              args: ['--version'],
              timeout_ms: 5000,
              on_failure: 'warn',
            },
          ],
        },
      }),
    );
  }

  /** The status and the phase of the saved run, the two that say whether Apply wrote. */
  function readySide(projectDir: string): { status: string; phase: string } | undefined {
    const state = loadState({ projectDir, sessionId: SESSION_ID });
    if (state === null) return undefined;
    return {
      status: deriveRunStatus({ state, liveness: 'not-alive', reviewNone: false }).kind,
      phase: state.phase,
    };
  }

  it('apply frames the resolved saved session once and closes it applied', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), 'ONE\ntwo\nthree\nfour\nfive\n');
      writeFileSync(join(run.ws, 'b.txt'), 'created by the run\n');
      saveReady(run);
      const output = captureOutput();

      try {
        await settle(run, 'apply');
      } finally {
        output.restore();
      }

      expect(output.stderr()).toContain('Applied 2 files to your checkout.');
      expectFrame(output.stdout(), SESSION_ID, 0, { kind: 'closed', as: 'applied' });

      expect(read(run.dir, 'a.txt')).toBe('ONE\ntwo\nthree\nfour\nfive\n');
      expect(read(run.dir, 'b.txt')).toBe('created by the run\n');
      expect(loadState({ projectDir: run.dir, sessionId: SESSION_ID })?.closed?.as).toBe('applied');
      expect(readSession({ projectDir: run.dir, sessionId: SESSION_ID })?.apply).toBe('applied');
      expect(headlessRuns).toHaveLength(0);
      expect(renderRuns).toHaveLength(0);
    });
  });

  it('refuses Apply on a project config that does not load: the checkout and the run stay as they were', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), 'ONE\ntwo\nthree\nfour\nfive\n');
      saveReady(run);
      mkdirSync(join(run.dir, SPLITBRIEF_DIR), { recursive: true });
      writeFileSync(join(run.dir, SPLITBRIEF_DIR, CONFIG_FILE), 'version: 99\n');
      const output = captureOutput();

      try {
        await expect(settle(run, 'apply')).rejects.toThrow('Unsupported config version: 99');
      } finally {
        output.restore();
      }

      expect(read(run.dir, 'a.txt')).toBe(FIVE);
      expect(loadState({ projectDir: run.dir, sessionId: SESSION_ID })?.closed).toBeUndefined();
      expect(readSession({ projectDir: run.dir, sessionId: SESSION_ID })?.apply).toBeUndefined();
    });
  });

  it('finishes an Apply a SIGTERM reaches, records the exit and exits 143', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'b.txt'), 'created by the run\n');
      saveReady(run);
      const actual = await vi.importActual<typeof entry>(
        '../../../engine/orchestrator/approval/file-snapshots/entry/write.js',
      );
      vi.mocked(entry.writeConfinedEntryOrLink).mockImplementationOnce(async (...args) => {
        process.emit('SIGTERM', 'SIGTERM');
        return actual.writeConfinedEntryOrLink(...args);
      });
      const output = captureOutput();
      let exitCode: typeof process.exitCode;

      try {
        await settle(run, 'apply');
      } finally {
        output.restore();
        exitCode = process.exitCode;
        process.exitCode = undefined;
      }

      expect(exitCode).toBe(143);
      expectFrame(output.stdout(), SESSION_ID, 143, { kind: 'closed', as: 'applied' }, 'stopped');
      expect(output.stderr()).toBe('Applied 1 file to your checkout.\n');
      expect(read(run.dir, 'b.txt')).toBe('created by the run\n');
      expect(loadState({ projectDir: run.dir, sessionId: SESSION_ID })?.closed?.as).toBe('applied');
      expect(readLockfile(sessionDir(run.dir, SESSION_ID))?.exitedAt).toBeTypeOf('number');
    });
  });

  it('discard frames the resolved saved session once and keeps its patch', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'b.txt'), 'created by the run\n');
      saveReady(run);
      const output = captureOutput();

      try {
        await settle(run, 'discard');
      } finally {
        output.restore();
      }

      expect(output.stderr()).toBe(
        `Run ${SESSION_ID} discarded. Run changes not applied are saved in ${join(SPLITBRIEF_DIR, 'sessions', SESSION_ID, 'run.patch')}; apply them with git apply.\n`,
      );
      expectFrame(output.stdout(), SESSION_ID, 0, { kind: 'closed', as: 'discarded' });
      expect(read(run.dir, 'a.txt')).toBe(FIVE);
      expect(existsSync(join(run.dir, 'b.txt'))).toBe(false);
      const patch = read(sessionDir(run.dir, SESSION_ID), 'run.patch');
      expect(patch).toContain('+created by the run');
      expect(loadState({ projectDir: run.dir, sessionId: SESSION_ID })?.closed?.as).toBe(
        'discarded',
      );

      expect(existsSync(run.ws)).toBe(false);
      expect(headlessRuns).toHaveLength(0);
    });
  });

  it('ends a ready run as discarded and keeps run.patch', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'b.txt'), 'created by the run\n');
      saveReady(run);
      const output = captureOutput();
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      let logged: string[] = [];

      try {
        await continueCommand(
          SESSION_ID,
          { projectDir: run.dir, plain: true, action: parseContinueActionOption('end-run') },
          deps,
        );
      } finally {
        logged = logSpy.mock.calls.map((call) => call.join(' '));
        logSpy.mockRestore();
        output.restore();
      }

      const patch = join(sessionDir(run.dir, SESSION_ID), 'run.patch');
      expect(logged).toEqual([
        `Run ${SESSION_ID} closed. Run changes not applied are saved in ${join(SPLITBRIEF_DIR, 'sessions', SESSION_ID, 'run.patch')}; apply them with git apply.`,
      ]);
      expect(output.stderr()).not.toContain('run.patch');

      expect(readFileSync(patch, 'utf8')).toContain('+created by the run');
      expect(existsSync(run.ws)).toBe(false);
      expect(read(run.dir, 'a.txt')).toBe(FIVE);
      expect(existsSync(join(run.dir, 'b.txt'))).toBe(false);
      expect(headlessRuns).toHaveLength(0);
      expect(renderRuns).toHaveLength(0);
    });
  });

  it.each([
    { edited: undefined, said: 'Restored 1 file in your checkout.', a: FIVE },
    { edited: 'mine a\n', said: 'Restored 0 files in your checkout.', a: 'mine a\n' },
  ])(
    'restores a partial Apply at rest and says how many files it put back (checkout edited: $edited)',
    async ({ edited, said, a }) => {
      await withApplyRun(
        { 'a.txt': FIVE, 'b.txt': 'base b\n' },
        { sessionId: SESSION_ID },
        async (run) => {
          writeFileSync(join(run.ws, 'a.txt'), 'ours a\n');
          writeFileSync(join(run.ws, 'b.txt'), 'ours b\n');
          saveReady(run);
          const actual = await vi.importActual<typeof entry>(
            '../../../engine/orchestrator/approval/file-snapshots/entry/write.js',
          );
          vi.mocked(entry.writeConfinedEntryOrLink).mockImplementation(
            async (root, path, ...rest) => {
              if (root === run.dir && path === 'b.txt') throw new Error('disk full');
              return actual.writeConfinedEntryOrLink(root, path, ...rest);
            },
          );
          const halted = captureOutput();
          try {
            await expect(settle(run, 'apply')).rejects.toMatchObject({ exitCode: 1 });
          } finally {
            halted.restore();
            vi.mocked(entry.writeConfinedEntryOrLink).mockImplementation(
              actual.writeConfinedEntryOrLink,
            );
          }
          expect(read(run.dir, 'a.txt')).toBe('ours a\n');
          if (edited !== undefined) writeFileSync(join(run.dir, 'a.txt'), edited);
          const output = captureOutput();

          try {
            await settle(run, 'restore');
          } finally {
            output.restore();
          }

          const state = loadState({ projectDir: run.dir, sessionId: SESSION_ID });
          if (state === null) throw new Error('The restored run has no saved state');
          expect(output.stderr()).toContain(
            `${said}\n${readyToApplyGuidance({ projectDir: run.dir, sessionId: SESSION_ID }, state, '--json').message}\n`,
          );
          if (edited !== undefined)
            expect(output.stderr()).toContain('left as you changed them: a.txt');
          expect(read(run.dir, 'a.txt')).toBe(a);
          expect(read(run.dir, 'b.txt')).toBe('base b\n');
          expect(deriveRunStatus({ reviewNone: false, state, liveness: 'not-alive' }).kind).toBe(
            'ready-to-apply',
          );
          expect(headlessRuns).toHaveLength(0);
          expect(renderRuns).toHaveLength(0);
        },
      );
    },
  );

  it('says no patch was written when the run workspace is already gone', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      saveReady(run);
      rmSync(run.ws, { recursive: true, force: true });
      const output = captureOutput();

      try {
        await settle(run, 'discard');
      } finally {
        output.restore();
      }

      expect(output.stderr()).toContain('is gone; no run patch was written.');
      expect(output.stderr()).not.toContain('run.patch;');
      expect(existsSync(join(sessionDir(run.dir, SESSION_ID), 'run.patch'))).toBe(false);
      expect(loadState({ projectDir: run.dir, sessionId: SESSION_ID })?.closed?.as).toBe(
        'discarded',
      );
    });
  });

  it('carries the run into its checks and review when the checkout changed a file the run changed', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), 'ONE\ntwo\nthree\nfour\nfive\n');
      writeFileSync(join(run.dir, 'a.txt'), 'one\ntwo\nthree\nfour\nFIVE\n');
      saveReady(run);
      const output = captureOutput();

      try {
        await settle(run, 'apply');
      } finally {
        output.restore();
      }

      expect(output.stderr()).toContain(
        'the merged result goes through its checks and review again.',
      );
      expectFrame(output.stdout(), SESSION_ID, 0, { kind: 'open' });
      expect(read(run.dir, 'a.txt')).toBe('one\ntwo\nthree\nfour\nFIVE\n');
      expect(headlessRuns).toHaveLength(1);
      expect(headlessRuns[0]?.state?.applyReview).toBeDefined();
    });
  });

  it.each(['none', 'passed'] as const)(
    'carries a run that ended with review status %s into its checks only when REVIEW is None at Apply',
    async (reviewStatus) => {
      await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
        writeConfig(run.dir, makeConfig({ reviewer: 'none' }));
        writeFileSync(join(run.ws, 'a.txt'), 'ONE\ntwo\nthree\nfour\nfive\n');
        writeFileSync(join(run.dir, 'a.txt'), 'one\ntwo\nthree\nfour\nFIVE\n');
        saveReady(run, { reviewStatus });
        const output = captureOutput();

        try {
          await settle(run, 'apply');
        } finally {
          output.restore();
        }

        expect(output.stderr()).toContain(
          `Your checkout changed files run ${SESSION_ID} changed too; the merged result goes through its checks again.\n`,
        );
        expect(headlessRuns).toHaveLength(1);
        const rechecking = headlessRuns[0]?.state;
        expect(rechecking?.applyReview).toBeDefined();
        expect(rechecking && fixCyclesOf(rechecking).used).toBe(0);
      });
    },
  );

  it('halts with the conflict and its resume line when both sides changed a binary file', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), 'RUN\0\ntwo\nthree\nfour\nfive\n');
      writeFileSync(join(run.dir, 'a.txt'), 'USER\0\ntwo\nthree\nfour\nfive\n');
      saveReady(run);

      await expect(
        continueCommand(
          SESSION_ID,
          { projectDir: run.dir, plain: true, action: parseContinueActionOption('apply') },
          deps,
        ),
      ).rejects.toMatchObject({
        exitCode: 1,
        message: expect.stringContaining('Needs you (apply-conflict)'),
      });
      expect(read(run.dir, 'a.txt')).toBe('USER\0\ntwo\nthree\nfour\nfive\n');
      expect(headlessRuns).toHaveLength(0);
    });
  });

  it('refuses a plain apply on a run accepted as is and names --action apply-as-is', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'b.txt'), 'created by the run\n');
      saveReady(run, { reviewStatus: 'failed', acceptedAsIs: ACCEPTED });
      const before = stateFile(run.dir);
      const output = captureOutput();

      try {
        await expect(settle(run, 'apply')).rejects.toMatchObject({
          exitCode: 1,
          message: `Run ${SESSION_ID} was accepted as is with 1 red check and 1 open finding; apply it as is with: ${applyAsIs(run.dir)}`,
        });
      } finally {
        output.restore();
      }

      expect(output.stderr()).toBe('');
      expectFrame(output.stdout(), SESSION_ID, 1, { kind: 'ready-to-apply' });
      expect(stateFile(run.dir)).toBe(before);
      expect(existsSync(join(run.dir, 'b.txt'))).toBe(false);
    });
  });

  it('applies a run accepted as is on apply-as-is: what the accept left open comes before the Apply line', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'b.txt'), 'created by the run\n');
      saveReady(run, { reviewStatus: 'failed', acceptedAsIs: ACCEPTED });
      const ref = { projectDir: run.dir, sessionId: SESSION_ID };
      const output = captureOutput();

      try {
        await expect(settle(run, 'apply-as-is')).resolves.toBeUndefined();
      } finally {
        output.restore();
      }

      expect(output.stderr()).toBe(`${ACCEPTED_SENTENCE}\nApplied 1 file to your checkout.\n`);
      expectFrame(output.stdout(), SESSION_ID, 0, { kind: 'closed', as: 'applied' });
      expect(read(run.dir, 'b.txt')).toBe('created by the run\n');
      expect(loadState(ref)?.closed?.as).toBe('applied');
      expect(readSession(ref)?.apply).toBe('applied');
      expect(headlessRuns).toHaveLength(0);
      expect(renderRuns).toHaveLength(0);
    });
  });

  it('refuses apply-as-is on a ready run that was not accepted as is and names --action apply', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'b.txt'), 'created by the run\n');
      saveReady(run);
      const before = stateFile(run.dir);
      const output = captureOutput();

      try {
        await expect(settle(run, 'apply-as-is')).rejects.toMatchObject({
          exitCode: 1,
          message: `Run ${SESSION_ID} was not accepted as is; apply it with: splitbrief continue ${SESSION_ID} --project ${run.dir} --action apply --json`,
        });
      } finally {
        output.restore();
      }

      expect(output.stderr()).toBe('');
      expectFrame(output.stdout(), SESSION_ID, 1, { kind: 'ready-to-apply' });
      expect(stateFile(run.dir)).toBe(before);
      expect(existsSync(join(run.dir, 'b.txt'))).toBe(false);
    });
  });

  it('accept-as-is frames the resolved saved session once and keeps the ready-to-apply record', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'b.txt'), 'created by the run\n');
      saveRedHalt(run.dir, { workspace: run.workspace });
      const ref = { projectDir: run.dir, sessionId: SESSION_ID };
      const output = captureOutput();

      try {
        await expect(settle(run, 'accept-as-is')).resolves.toBeUndefined();
      } finally {
        output.restore();
      }

      const state = loadState(ref);
      expect(state?.acceptedAsIs).toEqual({ ...ACCEPTED, at: expect.any(String) });
      expect(state?.pendingRecovery).toBeUndefined();
      expect(
        expectFrame(output.stdout(), SESSION_ID, 0, { kind: 'ready-to-apply', override: true }),
      ).toEqual([
        expect.objectContaining({
          type: 'ready_to_apply',
          sessionId: SESSION_ID,
          override: true,
          applyCommand: applyAsIs(run.dir),
        }),
      ]);
      expect(output.stderr()).toBe(
        `${ACCEPTED_SENTENCE}\nRun ${SESSION_ID} is ready to apply.\nApply with: ${applyAsIs(run.dir)}\nDiscard with: splitbrief continue ${SESSION_ID} --project ${run.dir} --action discard --json\n`,
      );
      expect(readSession(ref)?.apply).toBe('ready');
      expect(readSpecFile(ref, 'review.md')).toContain(
        '- V1 failed · npm test · Error: 2 specs failed',
      );
      expect(existsSync(join(run.dir, 'b.txt'))).toBe(false);
      expect(headlessRuns).toHaveLength(0);
      expect(renderRuns).toHaveLength(0);
    });
  });

  it('accepts the failed final review of a run with no workspace as is, with no terminal: the run closes', async () => {
    const projectDir = stoppedProject();
    const ref = { projectDir, sessionId: SESSION_ID };
    reactivateExistingSession(ref);
    saveRedHalt(projectDir);
    delete (process.stdin as { isTTY?: boolean }).isTTY;
    const output = captureOutput();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    let logged: string[] = [];

    try {
      await expect(settle({ dir: projectDir }, 'accept-as-is', {})).resolves.toBeUndefined();
    } finally {
      logged = logSpy.mock.calls.map((call) => call.join(' '));
      logSpy.mockRestore();
      output.restore();
    }

    expect(logged).toEqual([`Run ${SESSION_ID} closed. The files it wrote are still on disk.`]);
    expect(output.stderr()).toBe(`${ACCEPTED_SENTENCE}\n`);
    expect(output.stdout()).toBe('');
    expect(loadState(ref)?.acceptedAsIs).toEqual({ ...ACCEPTED, at: expect.any(String) });
    expect(loadState(ref)?.pendingRecovery).toBeUndefined();
    expect(readSession(ref)?.status).toBe('complete');
    expect(readActive(projectDir)).toBeNull();
    expect(headlessRuns).toHaveLength(0);
    expect(renderRuns).toHaveLength(0);
  });

  it.each([
    {
      on: 'a halt that does not offer the row',
      halt: (run: ApplyRun) =>
        saveRedHalt(run.dir, {
          workspace: run.workspace,
          pendingRecovery: buildReviewFailedRecoveryIssue({
            blocking: 2,
            phase: 'complete',
            createdAt: HALTED_AT,
          }),
        }),
      message: 'Recovery action "accept-as-is" is not available for review-failed.',
    },
    {
      on: 'a ready run with no halt',
      halt: (run: ApplyRun) => saveReady(run),
      message: 'No pending recovery issue is available.',
    },
  ])('refuses accept-as-is on $on and writes nothing', async ({ halt, message }) => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'b.txt'), 'created by the run\n');
      halt(run);
      const before = stateFile(run.dir);
      const output = captureOutput();

      try {
        await expect(settle(run, 'accept-as-is')).rejects.toMatchObject({ exitCode: 1, message });
      } finally {
        output.restore();
      }

      expect(output.stderr()).toBe('');
      expectFrame(output.stdout(), SESSION_ID, 1, {});
      expect(stateFile(run.dir)).toBe(before);
      expect(read(run.dir, 'a.txt')).toBe(FIVE);
      expect(existsSync(join(run.dir, 'b.txt'))).toBe(false);
      expect(headlessRuns).toHaveLength(0);
    });
  });

  it('accepts a task review too large to send and carries the run on', async () => {
    const projectDir = stoppedProject();
    const issue = saveTooLargeTaskReview(projectDir);
    const output = captureOutput();

    try {
      await expect(settle({ dir: projectDir }, 'accept-as-is')).resolves.toBeUndefined();
    } finally {
      output.restore();
    }

    expect(headlessRuns).toHaveLength(1);
    const resumed = headlessRuns[0]?.state;
    expect(resumed?.phase).toBe('implementing');
    expect(resumed?.pendingRecovery).toBeUndefined();
    expect(resumed?.pendingScheduledReview).toBeUndefined();
    expect(resumed?.acceptedAsIs).toEqual({ at: expect.any(String), findings: [issue.message] });
    expect(output.stderr()).not.toContain('Run accepted as is');
  });

  it('refuses the accept of a task review too large to send without a terminal before the accept writes', async () => {
    const projectDir = stoppedProject();
    saveTooLargeTaskReview(projectDir);
    const before = stateFile(projectDir);
    delete (process.stdin as { isTTY?: boolean }).isTTY;

    await expect(settle({ dir: projectDir }, 'accept-as-is', {})).rejects.toMatchObject({
      exitCode: 1,
      message: expect.stringContaining('interactive mode needs a TTY — use --json or --plain'),
    });
    expect(stateFile(projectDir)).toBe(before);
    expect(headlessRuns).toHaveLength(0);
    expect(renderRuns).toHaveLength(0);
  });

  it('refuses the headless accept of a task review too large to send with untrusted hooks and no terminal before the accept writes', async () => {
    const projectDir = stoppedProject();
    saveTooLargeTaskReview(projectDir);
    writeUntrustedHooks(projectDir);
    const before = stateFile(projectDir);
    delete (process.stdin as { isTTY?: boolean }).isTTY;

    await expect(settle({ dir: projectDir }, 'accept-as-is')).rejects.toMatchObject({
      exitCode: 1,
      message: NO_TTY_HOOK_REFUSAL,
    });
    expect(stateFile(projectDir)).toBe(before);
    expect(headlessRuns).toHaveLength(0);
  });

  it('refuses a headless apply with untrusted hooks and no terminal before Apply writes, so the same command with --allow-hooks carries the run into its checks and review', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), 'ONE\ntwo\nthree\nfour\nfive\n');
      writeFileSync(join(run.dir, 'a.txt'), 'one\ntwo\nthree\nfour\nFIVE\n');
      saveReady(run);
      writeUntrustedHooks(run.dir);
      const before = stateFile(run.dir);
      delete (process.stdin as { isTTY?: boolean }).isTTY;
      const trustHome = useTrustHome('continue-apply-hook-trust-home');

      try {
        const refused = captureOutput();
        try {
          await expect(settle(run, 'apply')).rejects.toMatchObject({
            exitCode: 1,
            message: NO_TTY_HOOK_REFUSAL,
          });
        } finally {
          refused.restore();
        }
        expect(readySide(run.dir)).toEqual({ status: 'ready-to-apply', phase: 'complete' });
        expect(stateFile(run.dir)).toBe(before);
        expect(read(run.dir, 'a.txt')).toBe('one\ntwo\nthree\nfour\nFIVE\n');
        expect(read(run.ws, 'a.txt')).toBe('ONE\ntwo\nthree\nfour\nfive\n');
        expect(headlessRuns).toHaveLength(0);

        const output = captureOutput();
        try {
          await settle(run, 'apply', { json: true, allowHooks: true });
        } finally {
          output.restore();
        }
        expect(output.stderr()).toContain(HOOK_DISCLOSURE);
        expect(output.stderr()).toContain(
          'the merged result goes through its checks and review again.',
        );
        expect(headlessRuns).toHaveLength(1);
        expect(headlessRuns[0]?.state?.applyReview).toBeDefined();
      } finally {
        trustHome.restore();
      }
    });
  });

  it('refuses an apply with no --json or --plain, untrusted hooks and no terminal before Apply writes', async () => {
    await withApplyRun({ 'a.txt': FIVE }, { sessionId: SESSION_ID }, async (run) => {
      writeFileSync(join(run.ws, 'a.txt'), 'ONE\ntwo\nthree\nfour\nfive\n');
      writeFileSync(join(run.dir, 'a.txt'), 'one\ntwo\nthree\nfour\nFIVE\n');
      saveReady(run);
      writeUntrustedHooks(run.dir);
      const before = stateFile(run.dir);
      delete (process.stdin as { isTTY?: boolean }).isTTY;
      const output = captureOutput();

      try {
        await expect(settle(run, 'apply', {})).rejects.toMatchObject({
          exitCode: 1,
          message: NO_TTY_HOOK_REFUSAL,
        });
      } finally {
        output.restore();
      }

      expect(readySide(run.dir)).toEqual({ status: 'ready-to-apply', phase: 'complete' });
      expect(stateFile(run.dir)).toBe(before);
      expect(read(run.dir, 'a.txt')).toBe('one\ntwo\nthree\nfour\nFIVE\n');
      expect(read(run.ws, 'a.txt')).toBe('ONE\ntwo\nthree\nfour\nfive\n');
      expect(headlessRuns).toHaveLength(0);
      expect(renderRuns).toHaveLength(0);
    });
  });

  it.each([
    ['apply', 'whose review passed'],
    ['apply-as-is', 'that was accepted as is'],
    ['discard', 'whose review passed'],
  ] as const)(
    'refuses --action %s on a run that is not ready to apply',
    async (action, settles) => {
      const projectDir = stoppedProject();
      saveState(
        { projectDir, sessionId: SESSION_ID },
        {
          ...createInitialState('test-feature'),
          ...RUN_CREW,
          phase: 'implementing',
          tasks: [makeTask()],
        },
      );
      const before = stateFile(projectDir);

      await expect(settle({ dir: projectDir }, action)).rejects.toMatchObject({
        exitCode: 1,
        message: `Run ${SESSION_ID} is not ready to apply; --action ${action} settles a run ${settles} in its workspace.`,
      });
      expect(stateFile(projectDir)).toBe(before);
      expect(headlessRuns).toHaveLength(0);
    },
  );
});
