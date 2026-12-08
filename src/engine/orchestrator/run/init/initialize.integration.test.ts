import { planningMutationError } from '../../../planners/mutation-error.js';
import { makeModelCacheAccessor } from '#testing/helpers/factories/model-cache.js';
import { plainUserMessage } from '../../../../core/types/user-input.js';

import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import {
  makeCallbacks,
  makeImplementer,
  makePlanner,
} from '#testing/helpers/orchestrator-factories.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { makeAttemptBrief } from '#testing/helpers/factories/attempt-brief.js';
import { preparedGates, testCliSeats } from '#testing/helpers/runner-gate.js';
import { createInitialState } from '../../../../core/state/machine.js';
import type { Config } from '../../../../core/schemas/config.js';
import type { AttachedInput } from '../../../../core/schemas/attachment.js';
import type { SpecMetadata } from '../../../../core/sessions/spec-files.js';
import { ensureSessionDir } from '../../../../core/sessions/spec-files.js';
import { appendMessage } from '../../../../core/sessions/log/writer.js';
import type { ResumeContextHolder } from '../../types.js';
import { reactivateExistingSession } from '../../../../core/sessions/active-pointer.js';
import type { WorkflowState } from '../../../../core/schemas/workflow/state.js';
import type { RecoveryIssue } from '../../../../core/schemas/recovery/schemas.js';
import { taskId, type Task } from '../../../../core/schemas/task.js';
import type { SkillMeta } from '../../../../core/skills/types.js';
import type { EngineEvent, EventBus } from '../../../events/types.js';
import { createEventBus } from '../../../events/bus.js';
import { WORKFLOW_USER_CANCELLED_ABORT_REASON } from '../../../events/workflow-cancel.js';
import { readRunEvents } from '../../../events/replay.js';
import { createJsonlSink } from '../../../events/sinks/jsonl.js';
import { loadState } from '../../../../core/state/persistence.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { createEvidenceLedger } from '../../../../core/evidence/ledger-state.js';
import { writeEvidenceLedger } from '../../../../core/evidence/ledger-storage.js';
import { hashTaskBrief } from '../../../../core/evidence/brief-hash.js';
import { sha256Hex } from '../../../../utils/sha256.js';
import {
  captureChangedFilesBaseline,
  serializeChangedFilesBaseline,
} from '../../changed-files-baseline.js';
import {
  readSeatIdentities,
  seatIdentitiesFromConfig,
  writeSeatIdentities,
} from '../../../../core/state/seats/record.js';
import type { SummaryBase } from '../../summary/build.js';
import { skillsForSeat } from '../skills-context.js';
import { initializeWorkflow } from './initialize.js';
import { createPlannerSeat } from './seats.js';
import { runTaskLoop } from '../../task/loop.js';
import { createRunIsolation } from '../../isolation/create.js';
import { reserveWorkspaceSeed } from '../../isolation/seed.js';
import type { RunIsolation } from '../../isolation/types.js';
import {
  parsePreparedConfig,
  type PreparedExecution,
} from '../../../runners/prepare-execution/prepared.js';
import { markHooksConfigTrusted } from '../../../../core/hooks/trust.js';
import { loadConfig } from '../../../../core/config/load/io.js';
import { configWithSwitchedSeat } from '../../recovery/seat/switch/config.js';
import { switchSeatAndPrepareResume } from '../../recovery/seat/switch/resume.js';
import { createRecoveryBus } from '../../recovery/bus.js';
import { buildConfigChecks } from '../../../../core/readiness/checks/config.js';
import { taskPrompt, retryPrompt } from '../../../implementers/pipeline/prompt.js';
import { discoverSkills } from '../../../skills/discover.js';
import { planTurnText } from '../../planning/turn-text.js';
import { plannerCallbacksContextOf } from '../planner-callbacks-context.js';
import { runFinalReviewPhase } from '../../review/phase.js';
import {
  passingReviewVerdict,
  planFromTasks,
  typedCallPlanAndReview,
} from '#testing/helpers/typed-planner.js';
import { buildRepoChecks } from '../../../../core/readiness/checks/repo.js';
import { buildRunnerChecks } from '../../../../core/readiness/checks/runner/build.js';
import type { ReadinessReport } from '../../../../core/readiness/types.js';

vi.mock('./seats.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./seats.js')>();
  return { ...actual, createPlannerSeat: vi.fn(actual.createPlannerSeat) };
});

function makeCopyingIsolation(projectDir: string, sessionId: string): RunIsolation {
  return createRunIsolation({
    projectDir,
    sessionId,
    strategy: 'staged-copy',
    onFallback: () => {},
  });
}

async function preparedTestExecution(
  input: Readonly<{
    projectDir: string;
    sessionId: string;
    feature: string;
    inputConfig: Config;
    allowHooks: boolean;
    allowRepoRunners?: boolean;
    plannerContext?: string | undefined;
    attachedInputs?: readonly AttachedInput[];
    report?: ReadinessReport;
  }>,
): Promise<Readonly<{ config: Config; execution: PreparedExecution }>> {
  const hooks = input.inputConfig.hooks;
  if (hooks !== undefined && input.allowHooks) {
    markHooksConfigTrusted(input.projectDir, hooks, 'loaded');
  }
  const config = parsePreparedConfig(
    hooks === undefined ? input.inputConfig : { ...input.inputConfig, hooks },
  );
  const preparationId = `initialize-workflow-${input.sessionId}`;
  const gates = preparedGates(config, 'new-workflow', preparationId);
  ensureSessionDir(input.projectDir, input.sessionId);
  const active = reactivateExistingSession({
    projectDir: input.projectDir,
    sessionId: input.sessionId,
  });
  return {
    config,
    execution: {
      purpose: 'new-workflow',
      config,
      sourceConfig: config,
      preparationId,
      report: input.report ?? {
        generatedAt: new Date(0).toISOString(),
        projectDir: input.projectDir,
        status: 'ready',
        counts: { ok: gates.length, info: 0, warning: 0, blocker: 0 },
        nextAction: { kind: 'continue', label: 'Continue', reason: 'ready' },
        sections: [],
        metadata: {},
      },
      gates,
      cliSeats: testCliSeats(gates),
      session: {
        kind: 'existing',
        ref: { projectDir: input.projectDir, sessionId: input.sessionId },
        active,
      },
      runtime: {
        feature: input.feature,
        allowHooks: input.allowHooks,
        allowRepoRunners: input.allowRepoRunners ?? false,
        ...(input.plannerContext !== undefined && { plannerContext: input.plannerContext }),
        ...(input.attachedInputs !== undefined && { attachedInputs: input.attachedInputs }),
      },
    },
  };
}

async function initializeTestWorkflow(
  input: Readonly<{
    projectDir: string;
    sessionId: string;
    feature: string;
    steer?: ReturnType<typeof plainUserMessage> | undefined;
    resumeCause?: 'seat-change';
    savedState?: WorkflowState | undefined;
    newWorkflow?: boolean;
    reviewer?: Config['reviewer'];
    configOverrides?: Parameters<typeof makeConfig>[0];
    modelCache?: ReturnType<typeof makeModelCacheAccessor>;
    plannerTool?: string;
    plannerKind?: SummaryBase['plannerKind'];
    implementerKind?: SummaryBase['implementerKind'];
    plannerRunner?: ReturnType<typeof makePlanner>;
    /** Builds the configured planner seat itself instead of a test double. */
    configuredPlanner?: boolean;
    /** Builds the configured implementer seat itself instead of a test double. */
    configuredImplementer?: boolean;
    selectedSkills?: SkillMeta[];
    getSelectedSkills?: () => SkillMeta[] | undefined;
    onContinuationNeeded?: NonNullable<
      ReturnType<typeof makeCallbacks>['callbacks']['onContinuationNeeded']
    >;
    onPlannerReply?: ReturnType<typeof makeCallbacks>['callbacks']['onPlannerReply'];
    eventSink?: (event: EngineEvent) => void;
    eventBus?: EventBus;
    setTrackedBus?: (bus: EventBus) => void;
    signal?: AbortSignal;
    headless?: boolean;
    plain?: boolean;
    isolation?: RunIsolation;
    plannerContext?: string | undefined;
    attachedInputs?: readonly AttachedInput[];
    resumeHolder?: ResumeContextHolder;
    report?: ReadinessReport;
  }>,
): Promise<{
  init: Awaited<ReturnType<typeof initializeWorkflow>>;
  config: Config;
  planner: ReturnType<typeof makePlanner>;
  implementer: ReturnType<typeof makeImplementer>;
  tracked: { current: WorkflowState | undefined };
}> {
  const config = makeConfig({
    validation: { endChecks: false, testCommand: 'noop' },
    workflow: {},
    approval: { feedRejectionsToPlanner: true },
    ...(input.reviewer === undefined ? {} : { reviewer: input.reviewer }),
    ...input.configOverrides,
  });
  const prepared = await preparedTestExecution({
    projectDir: input.projectDir,
    sessionId: input.sessionId,
    feature: input.feature,
    inputConfig: config,
    allowHooks: true,
    ...(input.plannerContext !== undefined && { plannerContext: input.plannerContext }),
    ...(input.attachedInputs !== undefined && { attachedInputs: input.attachedInputs }),
    ...(input.report !== undefined && { report: input.report }),
  });
  const planner = input.plannerRunner ?? makePlanner();
  const implementer = makeImplementer();
  const plannerTool = input.plannerTool ?? 'test-planner';
  const summaryBase: SummaryBase = {
    feature: input.feature,
    startTime: Date.now(),
    plannerTool,
    ...(input.plannerKind !== undefined && { plannerKind: input.plannerKind }),
    implementerTool: 'test-implementer',
    ...(input.implementerKind !== undefined && { implementerKind: input.implementerKind }),
    projectDir: input.projectDir,
    sessionId: input.sessionId,
  };
  const metadata: SpecMetadata = {
    planner: `${plannerTool} · auto`,
    implementer: 'test-implementer · auto',
    reviewer: `${plannerTool} · auto`,
  };
  const tracked: { current: WorkflowState | undefined } = { current: undefined };

  const init = await initializeWorkflow({
    opts: {
      prepared: prepared.execution,
      callbacks: makeCallbacks({
        onContinuationNeeded: input.onContinuationNeeded,
        onPlannerReply: input.onPlannerReply,
      }).callbacks,
      sinks: { setAbortHandler: () => {}, setQueueHandler: () => {} },
      savedState: input.savedState,
      selectedSkills: input.selectedSkills,
      getSelectedSkills: input.getSelectedSkills,
      headless: input.headless,
      plain: input.plain,
      ...(input.modelCache !== undefined && { modelCache: input.modelCache }),
      eventBus: input.eventBus,
      signal: input.signal,
      _planner: input.configuredPlanner === true ? undefined : planner,
      _implementer: input.configuredImplementer === true ? undefined : implementer,
      _eventSink: input.eventSink,
      ...(input.steer !== undefined && { steer: input.steer }),
      ...(input.resumeCause !== undefined && { resumeCause: input.resumeCause }),
    },
    config: prepared.config,
    sessionId: input.sessionId,
    summaryBase,
    metadata,
    setTrackedState: (state) => {
      tracked.current = state;
    },
    setTrackedBus: input.setTrackedBus,
    resumeHolder: input.resumeHolder ?? { messages: [] },
    isolation: input.isolation ?? makeCopyingIsolation(input.projectDir, input.sessionId),
    savedState: input.savedState,
    newWorkflow: input.newWorkflow,
  });

  return { init, config, planner, implementer, tracked };
}

let trustHome: ReturnType<typeof useTrustHome>;

beforeEach(() => {
  trustHome = useTrustHome('initialize-workflow-trust-home');
});

afterEach(() => {
  vi.useRealTimers();
  trustHome.restore();
});

describe('initializeWorkflow', () => {
  it('keeps plain mode when resume compaction raises a planner mutation halt', async () => {
    await withTempDir('resume-compaction', async (projectDir) => {
      const sessionId = 'compaction';
      const ref = { projectDir, sessionId };
      ensureSessionDir(projectDir, sessionId);
      for (let i = 0; i < 12; i++) {
        appendMessage(ref, {
          role: i % 2 ? 'assistant' : 'user',
          phase: 'planning',
          text: `Turn ${i}`,
        });
      }
      const planner = makePlanner();
      const { init } = await initializeTestWorkflow({
        ...ref,
        feature: 'Resume compaction',
        headless: true,
        plain: true,
        configOverrides: { workflow: { compactionThreshold: 10 } },
        savedState: createInitialState('Resume compaction'),
        plannerRunner: makePlanner({
          capabilities: { ...planner.capabilities, supportsSelfSummarisation: true },
          summarize: async () => {
            throw planningMutationError.unexpectedMutations(['summary.txt']);
          },
        }),
      });
      expect(init.ok).toBe(false);
      const { events } = await readRunEvents(ref);
      expect(events.find((event) => event.type === 'recovery_prompted')?.resumeCommand).toBe(
        `splitbrief continue ${sessionId} --project ${projectDir} --action retry --plain`,
      );
    });
  });

  it('records that a crew change carried the run on, so its continue shows no row', async () => {
    await withTempDir('splitbrief-init-seat-change-resume', async (projectDir) => {
      const sessionId = 'seat-change-resume';
      const feature = 'continue the run';
      const events: EngineEvent[] = [];
      const input = {
        projectDir,
        sessionId,
        feature,
        eventSink: (event: EngineEvent) => events.push(event),
      };
      const started = await initializeTestWorkflow(input);
      if (!started.init.ok) throw new Error('Expected run start');
      const savedState = { ...started.init.state, phase: 'implementing' } as const;
      const continued = await initializeTestWorkflow({
        ...input,
        savedState,
        resumeCause: 'seat-change',
      });
      expect(continued.init.ok).toBe(true);
      const replay = await readRunEvents({ projectDir, sessionId });
      expect(replay.events.filter((event) => event.type === 'workflow_resumed')).toEqual([
        expect.objectContaining({ cause: 'seat-change' }),
      ]);
    });
  });

  it('records recovery re-entry under the same signal, but a fresh restart has no marker', async () => {
    await withTempDir('splitbrief-init-clock-continuation', async (projectDir) => {
      const sessionId = 'clock-continuation';
      const feature = 'continue the run';
      const events: EngineEvent[] = [];
      const signal = new AbortController().signal;
      const input = {
        projectDir,
        sessionId,
        feature,
        signal,
        eventSink: (event: EngineEvent) => events.push(event),
      };
      const started = await initializeTestWorkflow(input);
      if (!started.init.ok) throw new Error('Expected run start');
      const savedState = { ...started.init.state, phase: 'implementing' } as const;
      const continued = await initializeTestWorkflow({ ...input, savedState });
      expect(continued.init.ok).toBe(true);
      const restarted = await initializeTestWorkflow({
        ...input,
        savedState,
        signal: new AbortController().signal,
      });
      expect(restarted.init.ok).toBe(true);
      const resumed = events.filter((event) => event.type === 'workflow_resumed');
      expect(resumed).toHaveLength(2);
      expect(resumed[0]).toMatchObject({ inProcess: true });
      expect(resumed[1]).not.toHaveProperty('inProcess');
      const replay = await readRunEvents({ projectDir, sessionId });
      expect(replay.events.filter((event) => event.type === 'workflow_resumed')).toEqual(resumed);
      expect(resumed[1]).not.toHaveProperty('cause');
    });
  });

  it.each<{ name: string; attachedInputs?: readonly AttachedInput[] }>([
    {
      name: 'with attached inputs',
      attachedInputs: [
        { path: '/Users/dev/briefs/feature.md', kind: 'text' },
        { path: '/Users/dev/Desktop/receiving-flow.png', kind: 'image' },
      ],
    },
    { name: 'without attached inputs' },
    { name: 'with an empty attached-input list', attachedInputs: [] },
  ])('publishes and replays the first request $name', async ({ attachedInputs }) => {
    await withTempDir('splitbrief-init-attached-inputs', async (tempDir) => {
      const projectDir = realpathSync(tempDir);
      const sessionId = 'session-init-attached-inputs';
      const feature = 'plan the receiving workflow';
      const events: EngineEvent[] = [];

      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        eventSink: (event) => events.push(event),
        ...(attachedInputs !== undefined && { attachedInputs }),
      });

      expect(init.ok).toBe(true);
      const messages = events.filter((event) => event.type === 'user_message');
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ text: feature });
      if (attachedInputs !== undefined && attachedInputs.length > 0) {
        expect(messages[0]).toHaveProperty('attachedInputs', attachedInputs);
      } else {
        expect(messages[0]).not.toHaveProperty('attachedInputs');
      }
      const replay = await readRunEvents({ projectDir, sessionId });
      expect(replay.events.filter((event) => event.type === 'user_message')).toEqual(messages);
    });
  });

  describe('start readiness warnings', () => {
    function dirtyCheckoutReport(projectDir: string): ReadinessReport {
      return {
        generatedAt: new Date(0).toISOString(),
        projectDir,
        status: 'ready-with-warnings',
        counts: { ok: 0, info: 0, warning: 1, blocker: 0 },
        nextAction: { kind: 'continue', label: 'Continue', reason: 'warnings' },
        sections: [
          {
            id: 'repo',
            title: 'Repository',
            checks: buildRepoChecks(
              { isGitRepo: true, hasCommits: true, dirtyFiles: ['README.md'], untrackedFiles: [] },
              'none',
            ),
          },
        ],
        metadata: {},
      };
    }

    it('states a readiness warning with its details and fix under the request of a new run', async () => {
      await withTempDir('splitbrief-init-start-warning', async (tempDir) => {
        const projectDir = realpathSync(tempDir);
        const sessionId = 'session-init-start-warning';
        const events: EngineEvent[] = [];

        const { init } = await initializeTestWorkflow({
          projectDir,
          sessionId,
          feature: 'fix the readme',
          report: dirtyCheckoutReport(projectDir),
          eventSink: (event) => events.push(event),
        });

        expect(init.ok).toBe(true);
        const warnings = events.filter((event) => event.type === 'warning');
        expect(warnings).toHaveLength(1);
        expect(warnings[0]?.message.split('\n')).toEqual([
          'Working tree has 1 changed file.',
          'Examples: README.md',
          'A revert keeps shared changes and changes it cannot attribute to this run.',
          `Fix: The run edits this checkout. A revert saves the files it replaces in .splitbrief/sessions/${sessionId}/reverted/. Commit or stash the edits you do not want this run to touch.`,
        ]);
        const request = events.findIndex((event) => event.type === 'user_message');
        expect(request).toBeGreaterThanOrEqual(0);
        expect(events.indexOf(warnings[0] as EngineEvent)).toBe(request + 1);
        const replay = await readRunEvents({ projectDir, sessionId });
        expect(replay.events.filter((event) => event.type === 'warning')).toEqual(warnings);
      });
    });

    it('states nothing for a start readiness found ready', async () => {
      await withTempDir('splitbrief-init-start-ready', async (projectDir) => {
        const events: EngineEvent[] = [];
        const { init } = await initializeTestWorkflow({
          projectDir,
          sessionId: 'session-init-start-ready',
          feature: 'fix the readme',
          eventSink: (event) => events.push(event),
        });
        expect(init.ok).toBe(true);
        expect(events.filter((event) => event.type === 'warning')).toEqual([]);
      });
    });

    it('does not restate the start warnings when a run continues', async () => {
      await withTempDir('splitbrief-init-start-warning-resume', async (projectDir) => {
        const feature = 'fix the readme';
        const events: EngineEvent[] = [];
        const { init } = await initializeTestWorkflow({
          projectDir,
          sessionId: 'session-init-start-warning-resume',
          feature,
          report: dirtyCheckoutReport(projectDir),
          savedState: { ...createInitialState(feature), phase: 'planning' },
          eventSink: (event) => events.push(event),
        });
        expect(init.ok).toBe(true);
        expect(events).toContainEqual(expect.objectContaining({ type: 'workflow_resumed' }));
        expect(events.filter((event) => event.type === 'warning')).toEqual([]);
      });
    });

    const IGNORED_FLAG =
      "--planner-api-key-env is ignored: the planner 'cli' runner does not use it.";
    const FLAG_WARNING = `${IGNORED_FLAG}\nFix: Remove the flag from the command.`;
    const PLAN_EFFORT_WARNING = [
      'PLAN: the effort setting is not applied: the OpenCode CLI variant sets the effort.',
      'Fix: Delete effort from planner in .splitbrief/config.yaml, or choose a tool that takes an effort in Settings > Crew > PLAN.',
    ].join('\n');
    const REVIEW_VARIANT_WARNING = [
      'REVIEW: the variant setting is not applied: Claude Code CLI has no variant.',
      'Fix: Delete variant from reviewer in .splitbrief/config.yaml.',
    ].join('\n');
    const opencodePlanner = { kind: 'cli', tool: 'opencode', effort: 'high' } as const;

    function settingsReport(projectDir: string, config: Config): ReadinessReport {
      const checkout = dirtyCheckoutReport(projectDir);
      return {
        ...checkout,
        sections: [
          {
            id: 'config',
            title: 'Config',
            checks: buildConfigChecks({
              state: 'loaded',
              path: join(projectDir, '.splitbrief', 'config.yaml'),
              warnings: [
                {
                  kind: 'ignored-flag',
                  notice: IGNORED_FLAG,
                  fix: 'Remove the flag from the command.',
                },
              ],
            }),
          },
          {
            id: 'runners',
            title: 'Runners',
            checks: buildRunnerChecks({ config, seatImageFact: () => undefined }),
          },
          ...checkout.sections,
        ],
      };
    }

    it('tells the flags and settings a continued run does not apply below the resume, not the working tree', async () => {
      await withTempDir('splitbrief-init-resume-not-applied', async (projectDir) => {
        const feature = 'fix the readme';
        const events: EngineEvent[] = [];
        const { init } = await initializeTestWorkflow({
          projectDir,
          sessionId: 'session-init-resume-not-applied',
          feature,
          report: settingsReport(projectDir, makeConfig({ planner: opencodePlanner })),
          savedState: { ...createInitialState(feature), phase: 'planning' },
          eventSink: (event) => events.push(event),
        });

        expect(init.ok).toBe(true);
        const warnings = events.filter((event) => event.type === 'warning');
        expect(warnings.map((event) => event.message)).toEqual([FLAG_WARNING, PLAN_EFFORT_WARNING]);
        const resumed = events.findIndex((event) => event.type === 'workflow_resumed');
        expect(resumed).toBeGreaterThanOrEqual(0);
        expect(events.indexOf(warnings[0] as EngineEvent)).toBeGreaterThan(resumed);
      });
    });

    it.each([
      { first: 'a new run', savedState: false },
      { first: 'a continue', savedState: true },
    ])(
      'tells each warning once per loop after $first, and a later seat setting only',
      async ({ savedState }) => {
        await withTempDir('splitbrief-init-resume-told-once', async (projectDir) => {
          const sessionId = 'session-init-resume-told-once';
          const feature = 'fix the readme';
          const events: EngineEvent[] = [];
          const input = {
            projectDir,
            sessionId,
            feature,
            signal: new AbortController().signal,
            report: settingsReport(projectDir, makeConfig({ planner: opencodePlanner })),
            eventSink: (event: EngineEvent) => events.push(event),
          };
          const told = () =>
            events.filter((event) => event.type === 'warning').map((event) => event.message);
          const parked = { ...createInitialState(feature), phase: 'planning' } as const;

          const first = await initializeTestWorkflow({
            ...input,
            ...(savedState && { savedState: parked }),
          });
          if (!first.init.ok) throw new Error('Expected the first entry to initialize');
          expect(told()).toEqual(expect.arrayContaining([FLAG_WARNING, PLAN_EFFORT_WARNING]));
          const firstCount = told().length;
          const saved = first.init.state;

          const reentered = await initializeTestWorkflow({ ...input, savedState: saved });
          expect(reentered.init.ok).toBe(true);
          expect(told()).toHaveLength(firstCount);

          const swapped = await initializeTestWorkflow({
            ...input,
            savedState: saved,
            report: settingsReport(
              projectDir,
              makeConfig({
                planner: opencodePlanner,
                reviewer: { kind: 'cli', tool: 'claude-code', variant: 'high' },
              }),
            ),
          });
          expect(swapped.init.ok).toBe(true);
          expect(told().slice(firstCount)).toEqual([REVIEW_VARIANT_WARNING]);
        });
      },
    );
  });

  it('does not attach the start inputs to a continuation message', async () => {
    await withTempDir('splitbrief-init-continued-inputs', async (tempDir) => {
      const projectDir = realpathSync(tempDir);
      const feature = 'plan the receiving workflow';
      const events: EngineEvent[] = [];

      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId: 'session-init-continued-inputs',
        feature,
        attachedInputs: [{ path: '/Users/dev/briefs/feature.md', kind: 'text' }],
        steer: plainUserMessage('include the receiving screen'),
        savedState: { ...createInitialState(feature), phase: 'planning' },
        eventSink: (event) => events.push(event),
      });

      expect(init.ok).toBe(true);
      const messages = events.filter((event) => event.type === 'user_message');
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ text: 'include the receiving screen' });
      expect(messages[0]).not.toHaveProperty('attachedInputs');
    });
  });

  it.each([
    {
      name: 'seats the planner in the review chair when no reviewer is configured',
      reviewer: undefined,
      distinct: false,
    },
    {
      name: 'seats a distinct runner in the review chair when a reviewer is configured',
      reviewer: {
        kind: 'api',
        provider: 'custom-endpoint',
        service: 'custom-endpoint',
        offering: 'payg',
        apiBase: 'https://api.example.com/v1',
        apiKey: 'sk-custom-reviewer',
        model: 'reviewer-model',
      },
      distinct: true,
    },
  ] as const)('$name', async ({ reviewer, distinct }) => {
    await withTempDir('splitbrief-init-review-seat', async (tempDir) => {
      const projectDir = realpathSync(tempDir);
      const feature = 'review seat';
      const sessionId = 'session-init-review-seat';
      ensureSessionDir(projectDir, sessionId);

      const result = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        ...(reviewer === undefined ? {} : { reviewer }),
      });

      expect(result.init.ok).toBe(true);
      if (!result.init.ok) return;
      if (distinct) {
        expect(result.init.wctx.reviewer).not.toBe(result.init.wctx.planner);
      } else {
        expect(result.init.wctx.reviewer).toBe(result.init.wctx.planner);
      }
    });
  });

  it('initializes the shared logger for a headless host before the event sink handles events', async () => {
    await withTempDir('splitbrief-init-headless-logger', async (projectDir) => {
      const feature = 'headless logger lifecycle';
      const sessionId = 'session-init-headless-logger';
      const events: EngineEvent[] = [];
      const bus = createEventBus();
      bus.subscribe((event) => events.push(event));

      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        configOverrides: { workflow: {} },
        headless: true,
        eventBus: bus,
      });

      expect(init.ok).toBe(true);
      expect(events).toContainEqual(expect.objectContaining({ type: 'workflow_started' }));
      const log = await readFile(join(projectDir, '.splitbrief', 'logs', 'debug.log'), 'utf8');
      expect(log).toContain('[engine] workflow_started');
    });
  });

  it('names a project that has no package.json name after its directory', async () => {
    await withTempDir('splitbrief-init-project-name', async (projectDir) => {
      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId: 'session-init-project-name',
        feature: 'name the project',
      });

      expect(init.ok).toBe(true);
      if (!init.ok) return;
      expect(init.wctx.context.name).toBe(basename(projectDir));
    });
  });

  it('persists the selected skill ids in the initial workflow state on a fresh run', async () => {
    await withTempDir('splitbrief-init-skills', async (projectDir) => {
      const feature = 'feature needing skills';
      const sessionId = 'session-init-skills';
      const { init, tracked } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        selectedSkills: [
          {
            id: 'typescript',
            name: 'TypeScript',
            description: 'ts skill',
            path: '/skills/typescript/SKILL.md',
            scope: 'global',
          },
          {
            id: 'react',
            name: 'React',
            description: 'react skill',
            path: '/skills/react/SKILL.md',
            scope: 'global',
          },
        ],
      });

      expect(init.ok).toBe(true);
      expect(tracked.current?.selectedSkills).toEqual(['typescript', 'react']);
      expect(loadState({ projectDir, sessionId })?.selectedSkills).toEqual(['typescript', 'react']);
    });
  });

  it('rebuilds the saved skills for every seat of a run continued past planning', async () => {
    await withTempDir('splitbrief-init-skills-continue', async (tempDir) => {
      const projectDir = realpathSync(tempDir);
      const feature = 'continue with skills';
      const sessionId = 'session-init-skills-continue';
      const skillDir = join(projectDir, '.claude', 'skills', 'auth-skill');
      mkdirSync(join(skillDir, 'references'), { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        '---\nname: AuthSkill\ndescription: d\n---\nAUTH-BODY',
      );
      writeFileSync(join(skillDir, 'references', 'tokens.md'), 'TOKENS-REFERENCE');

      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        savedState: {
          ...createInitialState(feature),
          phase: 'implementing',
          selectedSkills: ['auth-skill'],
        },
      });

      expect(init.ok).toBe(true);
      if (!init.ok) return;
      const { context, config, workspaceDir } = init.wctx;
      const skills = skillsForSeat(context, config.implementer, workspaceDir);
      expect(skills).toContain('### AuthSkill');
      expect(skills).toContain(
        'Base directory: .claude/skills/auth-skill (relative to the project root)',
      );
      expect(skills).toContain('AUTH-BODY');
      expect(skills).toContain('#### references/tokens.md\nTOKENS-REFERENCE');
    });
  });

  it("builds the planner and reviewer seats with the run's global skills", async () => {
    await withTempDir('splitbrief-init-skills-seats', async (tempDir) => {
      const projectDir = realpathSync(tempDir);
      const feature = 'continue with a global skill';
      const globalSkill = join(trustHome.home, '.claude', 'skills', 'global-skill');
      mkdirSync(globalSkill, { recursive: true });
      writeFileSync(join(globalSkill, 'SKILL.md'), '---\nname: GlobalSkill\n---\nGLOBAL-BODY');

      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId: 'session-init-skills-seats',
        feature,
        savedState: {
          ...createInitialState(feature),
          phase: 'implementing',
          selectedSkills: ['global-skill'],
        },
      });

      expect(init.ok).toBe(true);
      const seat = vi.mocked(createPlannerSeat).mock.lastCall?.[0];
      expect(seat?.getSkillRoots()).toEqual([realpathSync(globalSkill)]);
    });
  });

  it('updates the prompt and global file roots together after a continuation', async () => {
    await withTempDir('splitbrief-init-continued-skills', async (tempDir) => {
      const projectDir = join(tempDir, 'project');
      createTestGitRepo(projectDir);
      const [auth, tests, docs] = ['auth', 'tests', 'docs'].map((id): SkillMeta => {
        const dir = join(trustHome.home, '.claude', 'skills', id);
        mkdirSync(dir, { recursive: true });
        const path = join(dir, 'SKILL.md');
        writeFileSync(path, `---\nname: ${id}\n---\n${id}-skill-body\n`);
        return { id, name: id, description: '', scope: 'global', path, dir };
      });
      if (auth === undefined || tests === undefined || docs === undefined) {
        throw new Error('Expected three test skills.');
      }
      const sessionId = 'session-init-continued-skills';
      let selectedSkills = [auth];
      let nextSelection = selectedSkills;
      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature: 'Continue with different skills',
        newWorkflow: true,
        selectedSkills,
        getSelectedSkills: () => selectedSkills,
        onContinuationNeeded: async () => {
          selectedSkills = nextSelection;
          return plainUserMessage('Keep the helper small.');
        },
      });
      if (!init.ok) throw new Error('Expected the run to initialize.');
      const resume = init.wctx.callbacks.onContinuationNeeded;
      if (resume === undefined) throw new Error('Expected a continuation callback.');
      const seat = vi.mocked(createPlannerSeat).mock.lastCall?.[0];

      for (const [at, selection] of [
        ['boundary', [auth, tests]],
        ['mid-step', [tests]],
        ['boundary', [docs]],
        ['mid-step', []],
      ] as const) {
        nextSelection = [...selection];
        expect(await resume('', at, [])).toEqual(plainUserMessage('Keep the helper small.'));
        const { skillsContext, skillRoots } = init.wctx.context;
        expect(skillRoots ?? []).toEqual(selection.map((skill) => join(skill.path, '..')));
        expect(seat?.getSkillRoots()).toEqual(skillRoots);
        for (const skill of [auth, tests, docs]) {
          expect(skillsContext?.includes(`${skill.id}-skill-body`) ?? false).toBe(
            selection.some((selected) => selected === skill),
          );
        }
        expect(loadState({ projectDir, sessionId })?.selectedSkills).toEqual(['auth']);
      }
    });
  });

  it('keeps the selected skill snapshot across PLAN answers until the selected skills change', async () => {
    await withTempDir('splitbrief-init-planner-skill-snapshot', async (projectDir) => {
      createTestGitRepo(projectDir);
      const root = join(projectDir, 'AGENTS.md');
      writeFileSync(root, 'Use the original greeting.\n');
      const style = join(projectDir, '.claude', 'skills', 'greeting-style');
      mkdirSync(style, { recursive: true });
      writeFileSync(
        join(style, 'SKILL.md'),
        '---\nname: Greeting style\n---\nUse a friendly tone.\n',
      );
      const availableSkills = await discoverSkills(projectDir);
      let selectedSkills = availableSkills.filter((skill) => skill.id === 'agents-root');
      const answer = plainUserMessage('Use a short greeting.');
      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId: 'session-init-planner-skill-snapshot',
        feature: 'Add a greeting',
        newWorkflow: true,
        selectedSkills,
        getSelectedSkills: () => selectedSkills,
        onPlannerReply: async () => answer,
      });
      if (!init.ok) throw new Error('Expected the run to initialize.');
      const reply = init.wctx.callbacks.onPlannerReply;
      if (reply === undefined) throw new Error('Expected a PLAN reply callback.');
      const question: Parameters<typeof reply>[0] = {
        call: 'plan',
        text: 'Which greeting?',
        questions: [],
        answers: [],
        answered: false,
      };

      writeFileSync(root, 'Use the revised greeting.\n');
      expect(await reply(question)).toEqual(answer);
      expect(init.wctx.context.skillsContext).toContain('Use the original greeting.');

      selectedSkills = [
        ...selectedSkills,
        ...availableSkills.filter((skill) => skill.id === 'greeting-style'),
      ];
      expect(await reply(question)).toEqual(answer);
      expect(init.wctx.context.skillsContext).toContain('Use the revised greeting.');
      expect(init.wctx.context.skillsContext).toContain('Use a friendly tone.');
    });
  });

  it('records the ids of the skills the seats carry on the run config event', async () => {
    await withTempDir('splitbrief-init-skills-record', async (tempDir) => {
      const projectDir = realpathSync(tempDir);
      const skillDir = join(projectDir, '.claude', 'skills', 'auth-skill');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        '---\nname: AuthSkill\ndescription: d\n---\nAUTH-BODY',
      );
      const events: EngineEvent[] = [];

      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId: 'session-init-skills-record',
        feature: 'record the skills',
        selectedSkills: [
          {
            id: 'auth-skill',
            name: 'AuthSkill',
            description: 'd',
            path: join(skillDir, 'SKILL.md'),
            scope: 'project',
            projectDir,
          },
        ],
        eventSink: (event) => events.push(event),
      });

      expect(init.ok).toBe(true);
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'workflow_config', skills: ['auth-skill'] }),
      );
    });
  });

  it('signals skills_truncated when the selected skills overflow the budget', async () => {
    await withTempDir('splitbrief-init-skills-budget', async (tempDir) => {
      const projectDir = realpathSync(tempDir);
      const sessionId = 'session-init-skills-budget';
      const skillDir = join(projectDir, '.claude', 'skills', 'huge');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, 'SKILL.md'), `---\nname: Huge\n---\n${'h'.repeat(20_000)}`);
      const events: EngineEvent[] = [];

      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature: 'overflow the skills budget',
        selectedSkills: [
          {
            id: 'huge',
            name: 'Huge',
            description: '',
            path: join(skillDir, 'SKILL.md'),
            scope: 'project',
            projectDir,
          },
        ],
        eventSink: (event) => events.push(event),
      });

      expect(init.ok).toBe(true);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'warning',
          code: 'skills_truncated',
          message: '1 skill over the skills budget, named by path: Huge',
        }),
      );
    });
  });

  it('surfaces the api provider cause when an api planner is unavailable', async () => {
    await withTempDir('splitbrief-init-api-unavailable', async (projectDir) => {
      const feature = 'needs a reachable provider';
      const sessionId = 'session-init-api-unavailable';
      const events: EngineEvent[] = [];

      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        configOverrides: {
          planner: {
            kind: 'api',
            provider: 'custom-endpoint',
            model: 'some-model',
            apiBase: 'https://api.example.com/v1',
            apiKey: 'k',
          },
        },
        plannerTool: 'custom-endpoint',
        plannerRunner: makePlanner({
          isAvailable: vi.fn().mockResolvedValue(false),
          unavailabilityReason: () => 'HTTP 401',
        }),
        eventSink: (e) => events.push(e),
      });

      expect(init.ok).toBe(false);
      const errorEvent = events.find(
        (e): e is Extract<EngineEvent, { type: 'error' }> => e.type === 'error',
      );
      expect(errorEvent?.message).toContain('Planner custom-endpoint is not available');
      expect(errorEvent?.message).toContain('HTTP 401');
      expect(errorEvent?.message).not.toContain("Make sure it's installed");
    });
  });

  it('keeps the partial of an old run cut mid-research in the planner context it continues with', async () => {
    await withTempDir('splitbrief-init-old-cut-research', async (projectDir) => {
      const feature = 'old cut research';
      const sessionId = 'session-init-old-cut-research';
      ensureSessionDir(projectDir, sessionId);
      const ref = { projectDir, sessionId };
      appendMessage(ref, { role: 'user', phase: 'researching', text: 'Plan the greeting' });
      appendMessage(ref, {
        role: 'assistant',
        phase: 'researching',
        text: 'PARTIAL-RESEARCH so far',
        interrupted: true,
      });
      const resumeHolder: ResumeContextHolder = { messages: [] };

      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        resumeHolder,
        savedState: {
          ...createInitialState(feature),
          phase: 'researching',
          mode: 'standard',
          awaitingContinue: true,
          interruptedStep: {
            step: { kind: 'planner', call: 'research' },
            source: 'user',
            cut: 'mid-step',
            at: new Date(0).toISOString(),
          },
        },
      });

      expect(init.ok).toBe(true);
      expect(JSON.stringify(resumeHolder.messages)).toContain('PARTIAL-RESEARCH so far');
    });
  });

  it('does not publish a planner_status fallback when resuming an implementer phase', async () => {
    await withTempDir('splitbrief-init-resume-implementing', async (projectDir) => {
      const feature = 'resume implementation';
      const sessionId = 'session-init-resume-implementing';
      const events: EngineEvent[] = [];

      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        savedState: { ...createInitialState(feature), phase: 'implementing' },
        eventSink: (e) => events.push(e),
      });

      expect(init.ok).toBe(true);
      expect(events).toContainEqual(expect.objectContaining({ type: 'workflow_resumed' }));
      expect(events).not.toContainEqual(
        expect.objectContaining({
          type: 'planner_status',
          phase: 'implementing',
          status: 'running',
        }),
      );
    });
  });

  it('cli planner without a reason keeps the install hint', async () => {
    await withTempDir('splitbrief-init-cli-unavailable', async (projectDir) => {
      const feature = 'needs an installed cli';
      const sessionId = 'session-init-cli-unavailable';
      const events: EngineEvent[] = [];

      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        configOverrides: { planner: { kind: 'cli', tool: 'claude-code' } },
        plannerTool: 'claude-code',
        plannerRunner: makePlanner({ isAvailable: vi.fn().mockResolvedValue(false) }),
        eventSink: (e) => events.push(e),
      });

      expect(init.ok).toBe(false);
      const errorEvent = events.find(
        (e): e is Extract<EngineEvent, { type: 'error' }> => e.type === 'error',
      );
      expect(errorEvent?.message).toBe(
        "Planner Claude Code CLI is not available. Make sure it's installed.",
      );
    });
  });

  it('carries the run-scoped isolation handle on the workflow context', async () => {
    await withTempDir('splitbrief-init-isolation', async (projectDir) => {
      const feature = 'carry isolation handle';
      const sessionId = 'session-init-isolation';
      const isolation = makeCopyingIsolation(projectDir, sessionId);

      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        isolation,
      });

      expect(init.ok).toBe(true);
      if (!init.ok) return;
      expect(init.wctx.isolation).toBe(isolation);
    });
  });

  it('seeds a correction typed at a task halt into the reset brief at attempt 0, once', async () => {
    await withTempDir('splitbrief-init-halt-steer', async (projectDir) => {
      createTestGitRepo(projectDir);
      const feature = 'ship the banner';
      const events: EngineEvent[] = [];
      // The state retry-same-worker leaves: RESET_TASK put T001 back at attempt 0 and cleared the halt.
      const result = await initializeTestWorkflow({
        projectDir,
        sessionId: 'session-init-halt-steer',
        feature,
        steer: plainUserMessage('use the registry'),
        eventSink: (event) => events.push(event),
        savedState: {
          ...createInitialState(feature),
          phase: 'implementing',
          tasks: [makeTask({ id: 'T001', status: 'pending', suggestedFiles: ['src/banner.ts'] })],
          currentTaskIndex: 0,
          attempt: 0,
        },
      });

      expect(result.init.ok).toBe(true);
      if (!result.init.ok) return;
      expect(
        result.init.wctx.continuation?.take({ kind: 'brief', taskId: taskId('T001'), attempt: 0 }),
      ).toEqual({ steer: plainUserMessage('use the registry') });
      expect(
        events.filter(
          (event) => event.type === 'user_message' && event.text === 'use the registry',
        ),
      ).toHaveLength(1);
    });
  });

  it('waits for a persisted seat reset before the task continues', async () => {
    await withTempDir('splitbrief-init-seat-wait', async (tempDir) => {
      const projectDir = realpathSync(tempDir);
      const feature = 'resume during a seat wait';
      const sessionId = 'session-init-seat-wait';
      ensureSessionDir(projectDir, sessionId);
      const events: EngineEvent[] = [];
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

      const pending = initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        eventSink: (event) => events.push(event),
        savedState: {
          ...createInitialState(feature),
          phase: 'implementing',
          tasks: [makeTask({ id: 'T001', status: 'pending', suggestedFiles: ['src/banner.ts'] })],
          currentTaskIndex: 0,
          seatWait: { seat: 'build', resetAt: '2026-01-01T02:00:00.000Z' },
        },
      });
      let settled = false;
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      // Let init reach the persisted wait without moving the clock past it.
      while (!settled && !events.some((event) => event.type === 'seat_wait_started')) {
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(events.filter((event) => event.type === 'seat_wait_started')).toHaveLength(1);

      while (!settled) {
        await vi.advanceTimersByTimeAsync(vi.getTimerCount() === 0 ? 1 : 7_200_000);
      }
      const { init } = await pending;

      expect(init.ok).toBe(true);
      expect(loadState({ projectDir, sessionId })?.seatWait).toBeUndefined();
    });
  });
});

const PLANNER_WORDS = [
  {
    name: 'cli codex',
    runner: { kind: 'cli', tool: 'codex', model: 'gpt-5-codex' },
    word: 'OpenAI Codex CLI',
  },
  {
    name: 'cli claude-code',
    runner: { kind: 'cli', tool: 'claude-code' },
    word: 'Claude Code CLI',
  },
  {
    name: 'cli opencode route',
    runner: { kind: 'cli', tool: 'opencode', model: 'deepseek/deepseek-chat' },
    word: 'OpenCode CLI',
  },
  {
    name: 'api ollama',
    runner: {
      kind: 'api',
      provider: 'ollama',
      service: 'ollama',
      offering: 'local',
      apiBase: 'http://localhost:11434/v1',
      model: 'llama3',
    },
    word: 'Ollama',
  },
  {
    name: 'api custom endpoint',
    runner: {
      kind: 'api',
      provider: 'custom-endpoint',
      model: 'some-model',
      apiBase: 'https://api.example.com/v1',
      apiKey: 'k',
    },
    word: 'custom-endpoint',
  },
  {
    name: 'shell',
    runner: { kind: 'shell', command: './run.sh', model: 'auto' },
    word: 'Custom Shell',
  },
  { name: 'agent', runner: { kind: 'agent', command: './agent.sh', model: 'auto' }, word: 'Agent' },
] as const;

describe('initializeWorkflow — a planner that is not available', () => {
  it.each(PLANNER_WORDS)('names a $name planner by its catalog name', async ({ runner, word }) => {
    await withTempDir('splitbrief-init-planner-word', async (projectDir) => {
      const events: EngineEvent[] = [];
      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId: 'session-init-planner-word',
        feature: 'needs a planner',
        configOverrides: { planner: runner },
        plannerRunner: makePlanner({ isAvailable: vi.fn().mockResolvedValue(false) }),
        eventSink: (e) => events.push(e),
      });

      expect(init.ok).toBe(false);
      const errorEvent = events.find(
        (e): e is Extract<EngineEvent, { type: 'error' }> => e.type === 'error',
      );
      const hint =
        runner.kind === 'api'
          ? 'Check the API key, endpoint, and model.'
          : "Make sure it's installed.";
      expect(errorEvent?.message).toBe(`Planner ${word} is not available. ${hint}`);
    });
  });
});

describe('initializeWorkflow — a stop while the api planner is checked', () => {
  it('ends the start without calling the planner unavailable', async () => {
    const controller = new AbortController();
    const server = http.createServer((request) => {
      if (request.url === '/api/tags') controller.abort(WORKFLOW_USER_CANCELLED_ABORT_REASON);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await withTempDir('splitbrief-init-api-stop', async (projectDir) => {
        const events: EngineEvent[] = [];

        await initializeTestWorkflow({
          projectDir,
          sessionId: 'session-init-api-stop',
          feature: 'stop while the planner is checked',
          configOverrides: {
            planner: {
              kind: 'api',
              provider: 'ollama',
              service: 'ollama',
              offering: 'local',
              model: 'qwen3-coder:30b',
              apiBase: `http://127.0.0.1:${port}/v1`,
            },
          },
          configuredPlanner: true,
          signal: controller.signal,
          eventSink: (event) => events.push(event),
        }).catch(() => undefined);

        expect(
          events.filter((event) => event.type === 'error').map((event) => event.message),
        ).toEqual([]);
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('runTaskLoop — a stop while the api implementer is checked before a brief', () => {
  it('stops the run without a recovery and without calling the implementer unavailable', async () => {
    const controller = new AbortController();
    const server = http.createServer((request) => {
      if (request.url === '/api/tags') controller.abort(WORKFLOW_USER_CANCELLED_ABORT_REASON);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await withTempDir('splitbrief-loop-api-stop', async (projectDir) => {
        const events: EngineEvent[] = [];
        const { init } = await initializeTestWorkflow({
          projectDir,
          sessionId: 'session-loop-api-stop',
          feature: 'stop while the implementer is checked',
          configOverrides: {
            implementer: {
              kind: 'api',
              provider: 'ollama',
              service: 'ollama',
              offering: 'local',
              model: 'qwen3-coder:30b',
              apiBase: `http://127.0.0.1:${port}/v1`,
            },
          },
          configuredImplementer: true,
          signal: controller.signal,
          eventSink: (event) => events.push(event),
        });
        if (!init.ok) throw new Error('the run did not start');

        const result = await runTaskLoop({
          wctx: init.wctx,
          initialState: makeImplState([makeTask({ id: 'T001' })]),
          setTrackedState: vi.fn(),
          setCurrentTask: vi.fn(),
        });

        expect(controller.signal.aborted).toBe(true);
        expect(
          events.filter((event) => event.type === 'error').map((event) => event.message),
        ).toEqual([]);
        expect(result.state.pendingRecovery).toBeUndefined();
        expect(result.status).toBe('stopped');
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('initializeWorkflow — a task interrupted mid-gate', () => {
  it.each(['worktree', 'staged-copy'] as const)(
    'restores the interrupted brief in its recorded %s and preserves checkout edits',
    async (strategy) => {
      await withTempDir('splitbrief-init-interrupted-worktree', async (projectDir) => {
        createTestGitRepo(projectDir, { 'src/two.ts': 'original' });
        const feature = 'resume in the run workspace';
        const sessionId = 'session-init-interrupted-worktree';
        const config = makeConfig();
        const isolation = createRunIsolation({
          projectDir,
          sessionId,
          strategy,
          onFallback: () => {},
        });
        try {
          const workspace = await isolation.open({ config });
          expect(workspace.kind).toBe(strategy);
          writeFileSync(join(workspace.projectDir, 'src/two.ts'), 'pre-task input');
          const snapshot = (
            await isolation.acquire({ role: 'implementer', config, brief: makeAttemptBrief() })
          ).snapshot;
          writeFileSync(join(workspace.projectDir, 'src/two.ts'), 'half written by the killed run');
          writeFileSync(join(projectDir, 'src/two.ts'), 'operator edit');
          const task = makeTask({
            id: 'T001',
            status: 'in_progress',
            suggestedFiles: ['src/two.ts'],
          });
          const { init, tracked } = await initializeTestWorkflow({
            projectDir,
            sessionId,
            feature,
            isolation,
            savedState: {
              ...createInitialState(feature),
              phase: 'validating-task',
              tasks: [task],
              currentTaskIndex: 0,
              attempt: 2,
              workspace: {
                kind: workspace.kind,
                path: workspace.projectDir,
                base: { snapshotId: 'baseline', head: workspace.head },
              },
              changedFilesBaseline: { head: null, fingerprints: {}, activeTaskSnapshot: snapshot },
            },
          });

          expect(init.ok).toBe(true);
          expect(tracked.current).toMatchObject({
            phase: 'implementing',
            attempt: 0,
            tasks: [{ id: 'T001', status: 'pending' }],
          });
          expect(readFileSync(join(workspace.projectDir, 'src/two.ts'), 'utf8')).toBe(
            'pre-task input',
          );
          expect(readFileSync(join(projectDir, 'src/two.ts'), 'utf8')).toBe('operator edit');
        } finally {
          await isolation.dispose();
        }
      });
    },
  );

  it('restarts the in-flight brief and restores its files from the task-start snapshot', async () => {
    await withTempDir('splitbrief-init-interrupted-task', async (projectDir) => {
      createTestGitRepo(projectDir, { 'src/two.ts': 'original' });
      writeFileSync(join(projectDir, 'src/two.ts'), 'half written by the killed run');
      const feature = 'resume the interrupted brief';
      const sessionId = 'session-init-interrupted-task';
      const task = makeTask({ id: 'T001', status: 'in_progress', suggestedFiles: ['src/two.ts'] });

      const { init, tracked } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        savedState: {
          ...createInitialState(feature),
          phase: 'validating-task',
          tasks: [task],
          currentTaskIndex: 0,
          attempt: 2,
          changedFilesBaseline: {
            head: null,
            fingerprints: {},
            activeTaskSnapshot: {
              head: 'HEAD',
              files: ['src/two.ts'],
              dirtyFileContents: { 'src/two.ts': 'original' },
            },
          },
        },
      });

      expect(init.ok).toBe(true);
      expect(tracked.current).toMatchObject({
        phase: 'implementing',
        attempt: 0,
        currentTaskIndex: 0,
        tasks: [{ id: 'T001', status: 'pending' }],
      });
      expect(readFileSync(join(projectDir, 'src/two.ts'), 'utf-8')).toBe('original');
      expect(loadState({ projectDir, sessionId })?.phase).toBe('implementing');
    });
  });

  it('a file the operator edited after the kill is not restored', async () => {
    await withTempDir('splitbrief-init-operator-edit', async (projectDir) => {
      createTestGitRepo(projectDir, { 'src/two.ts': 'original', 'src/operator.ts': 'original' });
      writeFileSync(join(projectDir, 'src/two.ts'), 'half written by the killed run');
      writeFileSync(join(projectDir, 'src/operator.ts'), 'edited by the operator after the kill');
      const feature = 'resume without clobbering the operator';
      const sessionId = 'session-init-operator-edit';
      const task = makeTask({ id: 'T001', status: 'in_progress', suggestedFiles: ['src/two.ts'] });
      const events: EngineEvent[] = [];

      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        eventSink: (event) => events.push(event),
        savedState: {
          ...createInitialState(feature),
          phase: 'validating-task',
          tasks: [task],
          currentTaskIndex: 0,
          changedFilesBaseline: {
            head: null,
            fingerprints: {},
            activeTaskSnapshot: {
              head: 'HEAD',
              files: ['src/two.ts', 'src/operator.ts'],
              dirtyFileContents: { 'src/two.ts': 'original', 'src/operator.ts': 'original' },
            },
          },
        },
      });

      expect(init.ok).toBe(true);
      expect(readFileSync(join(projectDir, 'src/operator.ts'), 'utf-8')).toBe(
        'edited by the operator after the kill',
      );
      expect(readFileSync(join(projectDir, 'src/two.ts'), 'utf-8')).toBe('original');
      // A run without a workspace worked in the checkout, so the restore saved what it replaced.
      expect(
        events
          .filter((e): e is Extract<EngineEvent, { type: 'warning' }> => e.type === 'warning')
          .map((e) => e.message),
      ).toContainEqual(
        expect.stringMatching(
          /^Restored 1 unfinished change from the interrupted T001: src\/two\.ts\. The replaced files are saved in \.splitbrief\/sessions\/session-init-operator-edit\/reverted\//,
        ),
      );
    });
  });
  it('restores an unplanned file the interrupted brief promoted, as well as its declared files', async () => {
    await withTempDir('splitbrief-init-unplanned-promotion', async (projectDir) => {
      createTestGitRepo(projectDir, { 'src/two.ts': 'original', 'src/shared.ts': 'original' });
      writeFileSync(join(projectDir, 'src/two.ts'), 'half written by the killed run');
      writeFileSync(join(projectDir, 'src/shared.ts'), 'promoted by the killed run');
      const feature = 'resume a brief that touched an unplanned file';
      const sessionId = 'session-init-unplanned-promotion';
      const task = makeTask({ id: 'T001', status: 'in_progress', suggestedFiles: ['src/two.ts'] });
      ensureSessionDir(projectDir, sessionId);
      const ledger = createEvidenceLedger({ sessionId, feature, tasks: [task] });
      writeEvidenceLedger(
        { projectDir, sessionId },
        {
          ...ledger,
          tasks: ledger.tasks.map((entry) => ({
            ...entry,
            promotedBriefHash: hashTaskBrief([task]),
            promotedFiles: [
              {
                path: 'src/shared.ts',
                sha256: sha256Hex('promoted by the killed run'),
                mode: 0o644,
              },
            ],
          })),
        },
      );

      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        savedState: {
          ...createInitialState(feature),
          phase: 'validating-task',
          tasks: [task],
          currentTaskIndex: 0,
          changedFilesBaseline: {
            head: null,
            fingerprints: {},
            activeTaskSnapshot: {
              head: 'HEAD',
              files: ['src/two.ts', 'src/shared.ts'],
              dirtyFileContents: { 'src/two.ts': 'original', 'src/shared.ts': 'original' },
            },
          },
        },
      });

      expect(init.ok).toBe(true);
      expect(readFileSync(join(projectDir, 'src/two.ts'), 'utf-8')).toBe('original');
      expect(readFileSync(join(projectDir, 'src/shared.ts'), 'utf-8')).toBe('original');
    });
  });
});

describe('initializeWorkflow — a continue that a moved project folder refuses', () => {
  async function continueMoved(
    projectDir: string,
    sessionId: string,
    task: Task,
  ): Promise<{ refusal: unknown; events: EngineEvent[]; trackedBuses: EventBus[] }> {
    const feature = 'continue after the project folder moved';
    const events: EngineEvent[] = [];
    const trackedBuses: EventBus[] = [];
    const refusal = await initializeTestWorkflow({
      projectDir,
      sessionId,
      feature,
      eventSink: (event) => events.push(event),
      setTrackedBus: (bus) => trackedBuses.push(bus),
      savedState: {
        ...createInitialState(feature),
        phase: 'implementing',
        tasks: [task],
        currentTaskIndex: 0,
        workspace: {
          kind: 'checkout',
          path: `${projectDir}-before-the-move`,
          base: { snapshotId: 'baseline', head: null },
        },
        changedFilesBaseline: {
          head: null,
          fingerprints: {},
          activeTaskSnapshot: { head: 'HEAD', files: [], dirtyFileContents: {} },
        },
      },
    }).then(
      () => undefined,
      (err: unknown) => err,
    );
    return { refusal, events, trackedBuses };
  }

  function expectRefusedWithoutResume(
    projectDir: string,
    result: Awaited<ReturnType<typeof continueMoved>>,
  ): void {
    expect(result.refusal).toMatchObject({
      kind: 'isolation-project-moved',
      message: `This run started in ${projectDir}-before-the-move. Move the project back to that folder and start SPLITBRIEF there to continue the run, or end the run.`,
    });
    expect(result.events.map((event) => event.type)).not.toContain('workflow_resumed');
    // The run's bus is handed over, so the run records the refusal in its history.
    expect(result.trackedBuses).toHaveLength(1);
  }

  it('refuses a brief stopped mid-build before the run records a resume', async () => {
    await withTempDir('splitbrief-init-moved-mid-build', async (projectDir) => {
      createTestGitRepo(projectDir, { 'src/two.ts': 'original' });
      const result = await continueMoved(
        projectDir,
        'session-init-moved-mid-build',
        makeTask({ id: 'T001', status: 'in_progress', suggestedFiles: ['src/two.ts'] }),
      );
      expectRefusedWithoutResume(projectDir, result);
    });
  });

  it('refuses a run stopped between briefs before the run records a resume', async () => {
    await withTempDir('splitbrief-init-moved-between-briefs', async (projectDir) => {
      createTestGitRepo(projectDir, { 'src/two.ts': 'original' });
      const sessionId = 'session-init-moved-between-briefs';
      ensureSessionDir(projectDir, sessionId);
      await reserveWorkspaceSeed({ projectDir, sessionId }, 'none');
      const result = await continueMoved(
        projectDir,
        sessionId,
        makeTask({ id: 'T001', status: 'pending', suggestedFiles: ['src/two.ts'] }),
      );
      expectRefusedWithoutResume(projectDir, result);
    });
  });
});

describe('initializeWorkflow — a continue of a run stopped while it acquired its workspace', () => {
  const feature = 'continue a run stopped before its workspace was recorded';

  async function stopDuringAcquisition(
    projectDir: string,
    sessionId: string,
    strategy: 'staged-copy' | 'worktree',
  ): Promise<WorkflowState> {
    createTestGitRepo(projectDir, { 'src/two.ts': 'original' });
    ensureSessionDir(projectDir, sessionId);
    await reserveWorkspaceSeed({ projectDir, sessionId }, strategy);
    // The isolation saves its record before the run records the workspace in its state.
    const stopped = createRunIsolation({ projectDir, sessionId, strategy, onFallback: () => {} });
    await stopped.open({ config: makeConfig() });
    await stopped.dispose();
    const state: WorkflowState = { ...createInitialState(feature), phase: 'planning' };
    saveState({ projectDir, sessionId }, state);
    return state;
  }

  it.each(['staged-copy', 'worktree'] as const)(
    'refuses a %s run in a moved project folder before the run records a resume',
    async (strategy) => {
      await withTempDir('splitbrief-init-moved-acquiring', async (startDir) => {
        const sessionId = `session-init-moved-acquiring-${strategy}`;
        const savedState = await stopDuringAcquisition(startDir, sessionId, strategy);
        const startedIn = realpathSync(startDir);
        const movedDir = `${startDir}-moved`;
        renameSync(startDir, movedDir);
        try {
          const events: EngineEvent[] = [];
          const trackedBuses: EventBus[] = [];
          const refusal = await initializeTestWorkflow({
            projectDir: movedDir,
            sessionId,
            feature,
            eventSink: (event) => events.push(event),
            setTrackedBus: (bus) => trackedBuses.push(bus),
            isolation: createRunIsolation({
              projectDir: movedDir,
              sessionId,
              strategy,
              onFallback: () => {},
            }),
            savedState,
          }).then(
            () => undefined,
            (err: unknown) => err,
          );

          expect(refusal).toMatchObject({
            kind: 'isolation-project-moved',
            message: `This run started in ${startedIn}. Move the project back to that folder and start SPLITBRIEF there to continue the run, or end the run.`,
          });
          expect(events.map((event) => event.type)).not.toContain('workflow_resumed');
          // The run's bus is handed over, so the run records the refusal in its history.
          expect(trackedBuses).toHaveLength(1);
        } finally {
          renameSync(movedDir, startDir);
        }
      });
    },
  );

  it.each(['staged-copy', 'worktree'] as const)(
    'records the %s workspace once and resumes the run in it',
    async (strategy) => {
      await withTempDir('splitbrief-init-resume-acquiring', async (projectDir) => {
        const sessionId = `session-init-resume-acquiring-${strategy}`;
        const savedState = await stopDuringAcquisition(projectDir, sessionId, strategy);
        const isolation = createRunIsolation({
          projectDir,
          sessionId,
          strategy,
          onFallback: () => {},
        });
        try {
          const events: EngineEvent[] = [];
          const { init, tracked } = await initializeTestWorkflow({
            projectDir,
            sessionId,
            feature,
            eventSink: (event) => events.push(event),
            isolation,
            savedState,
          });

          expect(init.ok).toBe(true);
          const workspace = (await isolation.open({ config: makeConfig() })).projectDir;
          expect(tracked.current?.workspace).toMatchObject({ kind: strategy, path: workspace });
          expect(loadState({ projectDir, sessionId })?.workspace?.path).toBe(workspace);
          expect(events.filter((event) => event.type === 'workflow_resumed')).toHaveLength(1);
          expect(
            events.filter(
              (event) => event.type === 'snapshot_created' && event.name === 'workspace-base',
            ),
          ).toHaveLength(1);
        } finally {
          await isolation.dispose();
        }
      });
    },
  );
});

describe('initializeWorkflow — a brief killed while its runner was building', () => {
  it('restarts the brief and restores its files, the same as a kill mid-gate', async () => {
    await withTempDir('splitbrief-init-killed-implementing', async (projectDir) => {
      createTestGitRepo(projectDir, { 'src/two.ts': 'original' });
      writeFileSync(join(projectDir, 'src/two.ts'), 'half written by the killed run');
      const feature = 'resume a brief killed during the subprocess';
      const sessionId = 'session-init-killed-implementing';

      const { init, tracked } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        savedState: {
          ...createInitialState(feature),
          phase: 'implementing',
          tasks: [makeTask({ id: 'T001', status: 'in_progress', suggestedFiles: ['src/two.ts'] })],
          currentTaskIndex: 0,
          attempt: 1,
          changedFilesBaseline: {
            head: null,
            fingerprints: {},
            activeTaskSnapshot: {
              head: 'HEAD',
              files: ['src/two.ts'],
              dirtyFileContents: { 'src/two.ts': 'original' },
            },
          },
        },
      });

      expect(init.ok).toBe(true);
      expect(tracked.current).toMatchObject({
        phase: 'implementing',
        attempt: 0,
        tasks: [{ id: 'T001', status: 'pending' }],
      });
      expect(readFileSync(join(projectDir, 'src/two.ts'), 'utf-8')).toBe('original');
    });
  });

  it('keeps the partial edits of a brief the operator parked on purpose', async () => {
    await withTempDir('splitbrief-init-parked-brief', async (projectDir) => {
      createTestGitRepo(projectDir, { 'src/two.ts': 'original' });
      writeFileSync(join(projectDir, 'src/two.ts'), 'half written before the park');
      const feature = 'continue a parked brief';
      const sessionId = 'session-init-parked-brief';

      const { init, tracked } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        savedState: {
          ...createInitialState(feature),
          phase: 'implementing',
          tasks: [makeTask({ id: 'T001', status: 'in_progress', suggestedFiles: ['src/two.ts'] })],
          currentTaskIndex: 0,
          attempt: 1,
          interruptedStep: {
            step: { kind: 'brief', taskId: taskId('T001'), attempt: 1 },
            source: 'user',
            cut: 'mid-step',
            at: '2026-01-01T00:00:00.000Z',
          },
          changedFilesBaseline: {
            head: null,
            fingerprints: {},
            activeTaskSnapshot: {
              head: 'HEAD',
              files: ['src/two.ts'],
              dirtyFileContents: { 'src/two.ts': 'original' },
            },
          },
        },
      });

      expect(init.ok).toBe(true);
      expect(readFileSync(join(projectDir, 'src/two.ts'), 'utf-8')).toBe(
        'half written before the park',
      );
      expect(tracked.current).toMatchObject({ tasks: [{ id: 'T001', status: 'in_progress' }] });
    });
  });

  it('puts the park of a cut brief back and says in a SPLITBRIEF row that it continues', async () => {
    await withTempDir('splitbrief-init-cut-brief-restored', async (projectDir) => {
      createTestGitRepo(projectDir, { 'src/two.ts': 'original' });
      writeFileSync(join(projectDir, 'src/two.ts'), 'half written before the stop');
      const feature = 'continue a brief whose park a halt cleared';
      const sessionId = 'session-init-cut-brief-restored';
      ensureSessionDir(projectDir, sessionId);
      const cut: EngineEvent = {
        type: 'turn_interrupted',
        ts: Date.parse('2026-01-01T00:00:00.000Z'),
        phase: 'implementing',
        source: 'user',
        at: 'mid-step',
        step: { kind: 'brief', taskId: taskId('T001'), attempt: 1 },
      };
      createJsonlSink({ projectDir, sessionId })(cut);
      const events: EngineEvent[] = [];

      const { init, tracked } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        eventSink: (event) => events.push(event),
        savedState: {
          ...createInitialState(feature),
          phase: 'implementing',
          tasks: [makeTask({ id: 'T001', status: 'in_progress', suggestedFiles: ['src/two.ts'] })],
          currentTaskIndex: 0,
          attempt: 1,
          changedFilesBaseline: {
            head: null,
            fingerprints: {},
            activeTaskSnapshot: {
              head: 'HEAD',
              files: ['src/two.ts'],
              dirtyFileContents: { 'src/two.ts': 'original' },
            },
          },
        },
      });

      expect(init.ok).toBe(true);
      expect(tracked.current).toMatchObject({
        tasks: [{ id: 'T001', status: 'in_progress' }],
        interruptedStep: { step: { kind: 'brief', taskId: 'T001', attempt: 1 }, cut: 'mid-step' },
      });
      expect(readFileSync(join(projectDir, 'src/two.ts'), 'utf-8')).toBe(
        'half written before the stop',
      );
      expect(events.filter((event) => event.type === 'info')).toEqual([
        expect.objectContaining({ message: 'T001 continues where the stop left it.' }),
      ]);
      expect(events.filter((event) => event.type === 'warning')).toEqual([]);
    });
  });
});

describe('initializeWorkflow — a cut step that names a passed brief', () => {
  it('continues the brief that ran, not the passed one the stale index named', async () => {
    await withTempDir('splitbrief-init-stale-cut', async (projectDir) => {
      createTestGitRepo(projectDir, { 'src/passed.ts': 'passed', 'src/running.ts': 'original' });
      writeFileSync(join(projectDir, 'src/running.ts'), 'half written before the stop');
      const feature = 'continue after a skipped brief';
      const sessionId = 'session-init-stale-cut';
      const events: EngineEvent[] = [];

      const { init, tracked } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        eventSink: (event) => events.push(event),
        savedState: {
          ...createInitialState(feature),
          phase: 'escalating',
          tasks: [
            makeTask({ id: 'T001', status: 'done', suggestedFiles: ['src/reopened.ts'] }),
            makeTask({ id: 'T002', status: 'done', suggestedFiles: ['src/passed.ts'] }),
            makeTask({ id: 'T003', status: 'in_progress', suggestedFiles: ['src/running.ts'] }),
          ],
          currentTaskIndex: 1,
          attempt: 1,
          awaitingContinue: true,
          interruptedStep: {
            step: { kind: 'brief', taskId: taskId('T002'), attempt: 1 },
            source: 'user',
            cut: 'mid-step',
            at: '2026-01-01T00:00:00.000Z',
          },
          changedFilesBaseline: {
            head: null,
            fingerprints: {},
            activeTaskSnapshot: {
              head: 'HEAD',
              files: ['src/running.ts'],
              dirtyFileContents: { 'src/running.ts': 'original' },
            },
          },
        },
      });

      expect(init.ok).toBe(true);
      expect(tracked.current).toMatchObject({
        // The realigned cut names T003, and a mid-step brief cut is a park: the run continues
        // T003 with the partial it left instead of resetting it to the brief's start.
        phase: 'escalating',
        currentTaskIndex: 2,
        tasks: [
          { id: 'T001', status: 'done' },
          { id: 'T002', status: 'done' },
          { id: 'T003', status: 'in_progress' },
        ],
        interruptedStep: { step: { kind: 'brief', taskId: 'T003', attempt: 1 } },
      });
      expect(readFileSync(join(projectDir, 'src/running.ts'), 'utf-8')).toBe(
        'half written before the stop',
      );
      const realigned = 'The saved run pointed at T002, which already passed; continuing at T003.';
      expect(events.filter((e) => e.type === 'debug').map((e) => e.message)).toContain(realigned);
      expect(events.filter((e) => e.type === 'warning').map((e) => e.message)).not.toContain(
        realigned,
      );
    });
  });

  it('continues at the first open brief, not at a brief the user skipped', async () => {
    await withTempDir('splitbrief-init-stale-skipped', async (projectDir) => {
      createTestGitRepo(projectDir, { 'src/passed.ts': 'passed' });
      const feature = 'continue past a skipped brief';
      const events: EngineEvent[] = [];

      const { init, tracked } = await initializeTestWorkflow({
        projectDir,
        sessionId: 'session-init-stale-skipped',
        feature,
        eventSink: (event) => events.push(event),
        savedState: {
          ...createInitialState(feature),
          phase: 'implementing',
          tasks: [
            makeTask({ id: 'T001', status: 'done', suggestedFiles: ['src/passed.ts'] }),
            makeTask({ id: 'T002', status: 'skipped', suggestedFiles: ['src/skipped.ts'] }),
            makeTask({ id: 'T003', status: 'pending', suggestedFiles: ['src/open.ts'] }),
          ],
          currentTaskIndex: 0,
        },
      });

      expect(init.ok).toBe(true);
      expect(tracked.current).toMatchObject({ currentTaskIndex: 2 });
      const realigned = 'The saved run pointed at T001, which already passed; continuing at T003.';
      expect(events.filter((e) => e.type === 'debug').map((e) => e.message)).toContain(realigned);
      expect(events.filter((e) => e.type === 'warning').map((e) => e.message)).not.toContain(
        realigned,
      );
    });
  });
});

describe('initializeWorkflow — seat record', () => {
  it('builds the replacement PLAN seat without the primary native session and rebuilds its context', async () => {
    await withTempDir('splitbrief-init-recorded-plan-switch', async (projectDir) => {
      const ref = { projectDir, sessionId: 'recorded-plan-switch' };
      const feature = 'continue planning on the replacement';
      const config = makeConfig({
        planner: { kind: 'cli', tool: 'codex', model: 'gpt-6.1-sol' },
        reviewer: { kind: 'cli', tool: 'codex', model: 'gpt-6.1-sol' },
      });
      ensureSessionDir(projectDir, ref.sessionId);
      writeConfig(projectDir, config);
      writeSeatIdentities(ref, seatIdentitiesFromConfig(config));
      const candidate = { tool: 'claude-code', model: 'sonnet' };
      const state = {
        ...createInitialState(feature),
        phase: 'planning' as const,
        plannerSessionId: 'native-session-from-primary',
        pendingRecovery: makeRecoveryIssue({
          phase: 'planning',
          taskId: undefined,
          reason: 'runner-usage-limit',
          availableActions: ['switch-seat'],
          recommendedAction: 'switch-seat',
          switchSeat: { seat: 'plan', candidates: [candidate] },
        }),
      };
      saveState(ref, state);
      appendMessage(ref, { role: 'user', phase: state.phase, text: feature });
      const events: EngineEvent[] = [];
      const switched = await switchSeatAndPrepareResume({
        ...ref,
        config,
        state,
        candidate,
        bus: createRecoveryBus(ref),
        signal: new AbortController().signal,
        policy: {
          purpose: 'resume',
          interaction: 'headless',
          allowRepoRunners: false,
          allowHooks: false,
          unverifiedAuth: 'denied',
        },
        prepare: async (input) => ({
          kind: 'prepared',
          execution: makePreparedExecution({
            ...ref,
            feature,
            config: input.effectiveConfig,
            purpose: 'resume',
          }),
        }),
      });
      if (switched.kind !== 'switched') throw new Error('Expected PLAN switch');
      const planner = makePlanner();
      planner.capabilities.supportsSessionResume = true;
      const resumeHolder: ResumeContextHolder = { messages: [] };
      const { init } = await initializeTestWorkflow({
        ...ref,
        feature,
        savedState: switched.state,
        configOverrides: { planner: switched.config.planner },
        reviewer: switched.config.reviewer,
        plannerRunner: planner,
        resumeHolder,
        eventSink: (event) => events.push(event),
      });
      if (!init.ok) throw new Error('Expected resume init');
      expect(init.state.plannerSessionId).toBeNull();
      expect(createPlannerSeat).toHaveBeenLastCalledWith(
        expect.objectContaining({ initialSessionId: null }),
      );
      expect(resumeHolder.messages).toContainEqual(
        expect.objectContaining({ role: 'user', content: feature }),
      );
      expect(readSeatIdentities(ref)).toEqual(seatIdentitiesFromConfig(switched.config));
      expect(
        events.filter((event) => event.type === 'warning' && /seat changed/.test(event.message)),
      ).toEqual([]);
    });
  });

  it.each([
    { name: 'a tool default', candidate: { tool: 'opencode' }, notice: false },
    {
      name: 'a collision in the model words',
      candidate: { tool: 'opencode', model: 'opencode-go/deepseek-v4.1-flash', variant: 'high' },
      notice: false,
    },
    { name: 'an unrecorded config edit', candidate: undefined, notice: true },
    {
      name: 'a switch on another seat',
      candidate: { tool: 'opencode' },
      seat: 'review',
      notice: true,
    },
    {
      name: 'another destination with the same model words and axis',
      candidate: { tool: 'opencode', model: 'deepseek/deepseek-flash', variant: 'high' },
      notice: true,
    },
    {
      name: 'a switch already resumed',
      candidate: { tool: 'opencode', model: 'opencode-go/deepseek-v4.1-flash', variant: 'high' },
      resumed: true,
      notice: true,
    },
  ] as const)('reconciles BUILD after $name', async (scenario) => {
    await withTempDir('splitbrief-init-switch-notice', async (projectDir) => {
      const ref = { projectDir, sessionId: 'switch-notice' };
      const feature = 'continue the brief';
      const config = makeConfig({
        implementer: { kind: 'cli', tool: 'opencode', model: 'deepseek/deepseek-flash' },
      });
      const replacement =
        scenario.candidate === undefined || scenario.notice
          ? { tool: 'opencode', model: 'opencode-go/deepseek-v4.1-flash', variant: 'high' }
          : scenario.candidate;
      const current = configWithSwitchedSeat(config, 'build', replacement);
      if (current === null) throw new Error('Expected switched config');
      ensureSessionDir(projectDir, ref.sessionId);
      writeConfig(projectDir, config);
      writeSeatIdentities(ref, seatIdentitiesFromConfig(config));
      const state = { ...createInitialState(feature), phase: 'implementing' as const };
      saveState(ref, state);
      const bus = createRecoveryBus(ref);
      if (scenario.candidate !== undefined) {
        bus.publish({
          type: 'seat_switched',
          ts: Date.now(),
          phase: state.phase,
          seat: 'seat' in scenario ? scenario.seat : 'build',
          from: { tool: 'opencode', model: 'deepseek/deepseek-flash' },
          to: scenario.candidate,
          cause: 'runner-usage-limit',
          auto: true,
          configRevision: 'recorded-revision',
        });
      }
      if ('resumed' in scenario) {
        bus.publish({ type: 'workflow_resumed', ts: Date.now(), phase: state.phase });
      }
      writeConfig(projectDir, current);
      const events: EngineEvent[] = [];
      const { init } = await initializeTestWorkflow({
        ...ref,
        feature,
        savedState: state,
        configOverrides: { implementer: loadConfig(projectDir).config.implementer },
        eventSink: (event) => events.push(event),
      });
      expect(init.ok).toBe(true);
      const changes = events.filter(
        (event) =>
          event.type === 'seat_switched' &&
          event.seat === 'build' &&
          event.cause === 'crew-changed',
      );
      expect(changes).toHaveLength(scenario.notice ? 1 : 0);
      expect(
        events.filter((event) => event.type === 'warning' && /seat changed/.test(event.message)),
      ).toEqual([]);
      expect(readSeatIdentities(ref)).toEqual(seatIdentitiesFromConfig(current));
    });
  });

  it('records the seats every run starts on, interactive included', async () => {
    await withTempDir('splitbrief-init-seats', async (projectDir) => {
      const sessionId = 'session-init-seats';

      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature: 'record the seats',
      });

      expect(init.ok).toBe(true);
      const recorded = readSeatIdentities({ projectDir, sessionId });
      expect(recorded).not.toBeNull();
      const identities = [recorded?.plan, recorded?.build, recorded?.review];
      expect(identities.every((identity) => (identity ?? '').length > 0)).toBe(true);
    });
  });

  it('records the persisted seat kinds beside their tools and reads them back', async () => {
    await withTempDir('splitbrief-init-seat-kinds', async (projectDir) => {
      const sessionId = 'session-init-seat-kinds';

      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature: 'record the seat kinds',
        plannerKind: 'cli',
        implementerKind: 'api',
      });

      expect(init.ok).toBe(true);
      const saved = loadState({ projectDir, sessionId });
      expect(saved?.plannerKind).toBe('cli');
      expect(saved?.implementerKind).toBe('api');
      expect(saved).not.toHaveProperty('reviewerKind');
    });
  });

  it('keeps a resumed legacy state without kinds instead of re-labelling its seats', async () => {
    await withTempDir('splitbrief-init-seat-kinds-legacy', async (projectDir) => {
      const feature = 'resume a legacy state';
      const sessionId = 'session-init-seat-kinds-legacy';

      const { init, tracked } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        plannerKind: 'cli',
        implementerKind: 'api',
        savedState: { ...createInitialState(feature), phase: 'implementing' },
      });

      expect(init.ok).toBe(true);
      expect(tracked.current).not.toHaveProperty('plannerKind');
      expect(tracked.current).not.toHaveProperty('implementerKind');
    });
  });

  it('names both sides of a moved seat in the words the seat identity uses', async () => {
    await withTempDir('splitbrief-init-seat-labels', async (projectDir) => {
      const feature = 'resume on another model';
      const sessionId = 'session-init-seat-labels';
      const events: EngineEvent[] = [];
      ensureSessionDir(projectDir, sessionId);
      writeSeatIdentities(
        { projectDir, sessionId },
        seatIdentitiesFromConfig(
          makeConfig({
            planner: { kind: 'cli', tool: 'claude-code', model: 'opus', effort: 'max' },
          }),
        ),
      );

      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        savedState: { ...createInitialState(feature), phase: 'implementing' },
        eventSink: (e) => events.push(e),
      });

      expect(init.ok).toBe(true);
      // With no review block the planner holds the review seat, so both seats moved.
      expect(events.filter((e) => e.type === 'seat_switched')).toEqual(
        (['plan', 'review'] as const).map((seat) =>
          expect.objectContaining({
            seat,
            from: 'Claude Code CLI · Opus 5.5 · max',
            to: 'Claude Code CLI · auto',
            cause: 'crew-changed',
            auto: false,
          }),
        ),
      );
      expect(events.filter((e) => e.type === 'warning' && /seat changed/.test(e.message))).toEqual(
        [],
      );
    });
  });

  it('records a seat moved on a BUILD profile other than the default as a crew change', async () => {
    await withTempDir('splitbrief-init-seat-profile', async (projectDir) => {
      const feature = 'resume on a moved profile';
      const sessionId = 'session-init-seat-profile';
      const events: EngineEvent[] = [];
      const profiles = (small: { tool: 'antigravity' | 'claude-code'; model: string }) => ({
        implementerProfiles: {
          default: 'big',
          profiles: {
            big: { kind: 'cli' as const, tool: 'claude-code' as const, model: 'haiku' },
            small: { kind: 'cli' as const, ...small },
          },
        },
      });
      ensureSessionDir(projectDir, sessionId);
      writeSeatIdentities(
        { projectDir, sessionId },
        seatIdentitiesFromConfig(
          makeConfig(profiles({ tool: 'antigravity', model: 'gemini-nonexistent-9' })),
        ),
      );

      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        savedState: { ...createInitialState(feature), phase: 'implementing' },
        eventSink: (e) => events.push(e),
        configOverrides: profiles({ tool: 'claude-code', model: 'haiku' }),
      });

      expect(init.ok).toBe(true);
      expect(events.filter((e) => e.type === 'seat_switched')).toEqual([
        expect.objectContaining({
          seat: 'build',
          from: expect.stringContaining('Google Antigravity CLI'),
          to: expect.stringContaining('Claude Code CLI'),
          cause: 'crew-changed',
          auto: false,
        }),
      ]);
    });
  });

  it("keeps the plan seat's session when its record left out the level its id spells", async () => {
    await withTempDir('splitbrief-init-seat-id-level', async (projectDir) => {
      const feature = 'resume on the same crew';
      const ref = { projectDir, sessionId: 'session-init-seat-id-level' };
      const planner = { kind: 'cli', tool: 'antigravity', model: 'gemini-3.8-flash-high' } as const;
      const events: EngineEvent[] = [];
      ensureSessionDir(projectDir, ref.sessionId);
      // The record an older version wrote for this crew: the axes held the effort flag alone.
      const ids = { tool: 'antigravity', model: planner.model, axes: [], kind: 'cli' } as const;
      const identity = 'Google Antigravity CLI · Gemini 3.8 Flash (High)';
      writeSeatIdentities(ref, {
        plan: identity,
        build: identity,
        review: identity,
        ids: { plan: ids, build: ids, review: ids },
      });

      const { init, tracked } = await initializeTestWorkflow({
        ...ref,
        feature,
        configOverrides: { planner, implementer: planner },
        reviewer: planner,
        savedState: {
          ...createInitialState(feature),
          phase: 'implementing',
          plannerSessionId: 'session-minted-by-the-same-seat',
        },
        eventSink: (e) => events.push(e),
      });

      expect(init.ok).toBe(true);
      expect(
        events.filter((event) => event.type === 'warning' && /seat changed/.test(event.message)),
      ).toEqual([]);
      expect(tracked.current?.plannerSessionId).toBe('session-minted-by-the-same-seat');
      expect(readSeatIdentities(ref)?.plan).toBe(
        'Google Antigravity CLI · Gemini 3.8 Flash · high',
      );
    });
  });

  it("re-records the crew on resume and clears the moved plan seat's session", async () => {
    await withTempDir('splitbrief-init-seat-change', async (projectDir) => {
      const feature = 'resume on another crew';
      const sessionId = 'session-init-seat-change';
      const retired = 'Retired Tool · retired-model';
      const events: EngineEvent[] = [];
      ensureSessionDir(projectDir, sessionId);
      writeSeatIdentities(
        { projectDir, sessionId },
        { plan: retired, build: retired, review: retired },
      );

      const { init, tracked } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        savedState: {
          ...createInitialState(feature),
          phase: 'implementing',
          plannerSessionId: 'session-minted-by-the-retired-tool',
        },
        eventSink: (e) => events.push(e),
      });

      expect(init.ok).toBe(true);
      const changes = events.filter((e) => e.type === 'seat_switched');
      expect(changes).toEqual([
        expect.objectContaining({
          seat: 'plan',
          from: retired,
          cause: 'crew-changed',
          auto: false,
        }),
        expect.objectContaining({
          seat: 'build',
          from: retired,
          cause: 'crew-changed',
          auto: false,
        }),
        expect.objectContaining({
          seat: 'review',
          from: retired,
          cause: 'crew-changed',
          auto: false,
        }),
      ]);
      expect(events.filter((e) => e.type === 'warning' && /seat changed/.test(e.message))).toEqual(
        [],
      );
      expect(readSeatIdentities({ projectDir, sessionId })?.plan).not.toBe(retired);
      expect(tracked.current?.plannerSessionId).toBeNull();
    });
  });

  it("clears the moved plan seat's session when the resume restarts the brief in flight", async () => {
    await withTempDir('splitbrief-init-seat-change-in-flight', async (projectDir) => {
      const feature = 'resume a brief in flight on another crew';
      const ref = { projectDir, sessionId: 'session-init-seat-change-in-flight' };
      const retired = 'Retired Tool · retired-model';
      ensureSessionDir(projectDir, ref.sessionId);
      writeSeatIdentities(ref, { plan: retired, build: retired, review: retired });
      const state: WorkflowState = {
        ...createInitialState(feature),
        phase: 'escalating',
        tasks: [makeTask({ id: 'T001', status: 'in_progress' })],
        currentTaskIndex: 0,
        plannerSessionId: 'session-minted-by-the-retired-tool',
      };
      // The restart of the brief saves on the head on disk, so the run must have one.
      saveState(ref, state);
      expect(loadState(ref)?.plannerSessionId).toBe('session-minted-by-the-retired-tool');

      const { init, tracked } = await initializeTestWorkflow({
        ...ref,
        feature,
        savedState: state,
      });

      expect(init.ok).toBe(true);
      expect(createPlannerSeat).toHaveBeenLastCalledWith(
        expect.objectContaining({ initialSessionId: null }),
      );
      expect(tracked.current).toMatchObject({
        phase: 'implementing',
        tasks: [{ id: 'T001', status: 'pending' }],
        plannerSessionId: null,
      });
      expect(loadState(ref)?.plannerSessionId).toBeNull();
    });
  });
});

describe('initializeWorkflow — a review seat change and the render checks', () => {
  const textOnly = { kind: 'cli', tool: 'opencode', model: 'opencode-go/qwen3.7-max' } as const;
  const modelCache = makeModelCacheAccessor({
    providerModels: { opencode: [{ id: textOnly.model, supportsImages: false }] },
  });
  const NOTE =
    'The review seat, OpenCode CLI, cannot see images. The criteria of render check K1 cannot pass with this seat. Change the review seat to a tool that reads images with /crew review.';
  const RENDER_TASK = makeTask({
    id: 'T001',
    checks: [{ id: 'K1', kind: 'render', value: 'dashboard' }],
  });
  const CMD_TASK = makeTask({ id: 'T001', checks: [{ id: 'C1', kind: 'cmd', value: 'npm test' }] });

  async function resumeOnMovedSeat(
    name: string,
    input: Readonly<{
      before: Parameters<typeof makeConfig>[0];
      after: Parameters<typeof makeConfig>[0];
      task: Task;
    }>,
  ): Promise<EngineEvent[]> {
    let events: EngineEvent[] = [];
    await withTempDir(`splitbrief-init-${name}`, async (projectDir) => {
      const feature = 'resume on a moved review seat';
      const sessionId = `session-init-${name}`;
      const sink: EngineEvent[] = [];
      ensureSessionDir(projectDir, sessionId);
      writeSeatIdentities(
        { projectDir, sessionId },
        seatIdentitiesFromConfig(makeConfig(input.before)),
      );

      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        savedState: { ...createInitialState(feature), phase: 'implementing', tasks: [input.task] },
        eventSink: (e) => sink.push(e),
        configOverrides: input.after,
        modelCache,
      });

      expect(init.ok).toBe(true);
      events = sink;
    });
    return events;
  }

  const notes = (events: readonly EngineEvent[]) =>
    events.filter((e) => e.type === 'info' && e.message.includes('cannot see images'));

  it('publishes the note when the review seat moves to a tool with no image input', async () => {
    const events = await resumeOnMovedSeat('review-no-image', {
      before: { reviewer: { kind: 'cli', tool: 'claude-code' } },
      after: { reviewer: textOnly },
      task: RENDER_TASK,
    });

    expect(events.filter((e) => e.type === 'seat_switched')).toEqual([
      expect.objectContaining({ seat: 'review', cause: 'crew-changed' }),
    ]);
    expect(notes(events)).toEqual([expect.objectContaining({ type: 'info', message: NOTE })]);
  });

  it('has no note when the review seat moves to a tool that reads images', async () => {
    const events = await resumeOnMovedSeat('review-image', {
      before: { reviewer: textOnly },
      after: { reviewer: { kind: 'cli', tool: 'claude-code' } },
      task: RENDER_TASK,
    });

    expect(events.filter((e) => e.type === 'seat_switched')).toHaveLength(1);
    expect(notes(events)).toEqual([]);
  });

  it('has no note when only the BUILD seat moves beside a review seat with no image input', async () => {
    const events = await resumeOnMovedSeat('build-no-image', {
      before: { reviewer: textOnly },
      after: {
        reviewer: textOnly,
        implementer: { kind: 'cli', tool: 'antigravity' },
      },
      task: RENDER_TASK,
    });

    expect(events.filter((e) => e.type === 'seat_switched')).toEqual([
      expect.objectContaining({ seat: 'build' }),
    ]);
    expect(notes(events)).toEqual([]);
  });

  it('has no note when the plan has no render check', async () => {
    const events = await resumeOnMovedSeat('review-no-render', {
      before: { reviewer: { kind: 'cli', tool: 'claude-code' } },
      after: { reviewer: textOnly },
      task: CMD_TASK,
    });

    expect(events.filter((e) => e.type === 'seat_switched')).toHaveLength(1);
    expect(notes(events)).toEqual([]);
  });
});

describe('initializeWorkflow — the @ context outlives the process', () => {
  const CONTEXT = '# tasks.md\n- T001 wire the banner';

  it('persists the context at start and hands it back on a continue that has none', async () => {
    await withTempDir('splitbrief-init-planner-context', async (projectDir) => {
      const feature = 'ship the banner';
      const sessionId = 'session-init-planner-context';

      const started = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        plannerContext: CONTEXT,
      });

      expect(started.init.ok).toBe(true);
      if (!started.init.ok) return;
      expect(started.init.wctx.plannerContext).toBe(CONTEXT);
      const saved = loadState({ projectDir, sessionId });
      expect(saved?.plannerContext).toBe(CONTEXT);
      if (!saved) return;

      const continued = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        savedState: saved,
      });

      expect(continued.init.ok).toBe(true);
      if (!continued.init.ok) return;
      expect(continued.init.wctx.plannerContext).toBe(CONTEXT);
    });
  });
});

describe('initializeWorkflow — the mode a run starts in', () => {
  it.each([
    ['quick', 'planning'],
    ['standard', 'planning'],
    ['speckit', 'planning'],
  ] as const)('saves the %s setup in %s, the one planning session', async (mode, phase) => {
    await withTempDir('splitbrief-init-first-phase', async (projectDir) => {
      const sessionId = `session-init-${mode}-phase`;
      const events: EngineEvent[] = [];
      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature: 'ship the banner',
        configOverrides: { workflow: { mode } },
        eventSink: (event) => events.push(event),
      });

      expect(init.ok).toBe(true);
      expect(loadState({ projectDir, sessionId })?.phase).toBe(phase);
      expect(events).toContainEqual(expect.objectContaining({ type: 'workflow_started', phase }));
      expect(events).toContainEqual(expect.objectContaining({ type: 'planner_status', phase }));
    });
  });

  it('saves the approval level it resolves with the start, and no workflow mode', async () => {
    await withTempDir('splitbrief-init-mode', async (projectDir) => {
      const sessionId = 'session-init-mode';
      const started = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature: 'ship the banner',
        configOverrides: { workflow: { approve: 'plan' } },
      });

      expect(started.init.ok).toBe(true);
      const saved = loadState({ projectDir, sessionId });
      expect(saved).toMatchObject({ approve: 'plan' });
      expect(saved).not.toHaveProperty('mode');
    });
  });
});

describe('initializeWorkflow — a resume that saves a changed approval level', () => {
  it('names the state file when another write lands first', async () => {
    await withTempDir('splitbrief-init-approve-conflict', async (projectDir) => {
      const sessionId = 'session-init-approve-conflict';
      const started = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature: 'ship the banner',
        configOverrides: { workflow: { approve: 'plan' } },
      });
      if (!started.init.ok) throw new Error('Expected run start');
      const savedState = started.init.state;
      saveState(
        { projectDir, sessionId },
        { ...savedState, stateRevision: (savedState.stateRevision ?? 0) + 1 },
      );

      await expect(
        initializeTestWorkflow({
          projectDir,
          sessionId,
          feature: 'ship the banner',
          configOverrides: { workflow: { approve: 'none' } },
          savedState,
        }),
      ).rejects.toThrow(
        `Another process changed the run state, so this change was not saved · .splitbrief/sessions/${sessionId}/state.json`,
      );
    });
  });
});

describe('initializeWorkflow — a file halt saved before the run workspace', () => {
  /** The brief is in flight with its output on record, so the halt read as standing before S7. */
  function recordBriefOutput(projectDir: string, sessionId: string, task: Task): void {
    ensureSessionDir(projectDir, sessionId);
    const ledger = createEvidenceLedger({ sessionId, feature: 'feat', tasks: [task] });
    writeEvidenceLedger(
      { projectDir, sessionId },
      {
        ...ledger,
        tasks: ledger.tasks.map((entry) => ({
          ...entry,
          promotedBriefHash: hashTaskBrief([task]),
          promotedFiles: [{ path: 'src/edited.ts', sha256: sha256Hex('original'), mode: 0o644 }],
        })),
      },
    );
  }

  async function initWithHalt(
    projectDir: string,
    sessionId: string,
    feature: string,
    halt: Partial<RecoveryIssue>,
    run: Partial<WorkflowState> = {},
  ) {
    const baseline = serializeChangedFilesBaseline(await captureChangedFilesBaseline(projectDir));
    const task = makeTask({ id: 'T001', status: 'in_progress', suggestedFiles: ['src/edited.ts'] });
    recordBriefOutput(projectDir, sessionId, task);
    writeFileSync(join(projectDir, 'src/edited.ts'), 'still edited');
    const events: EngineEvent[] = [];
    const result = await initializeTestWorkflow({
      projectDir,
      sessionId,
      feature,
      eventSink: (event) => events.push(event),
      savedState: {
        ...createInitialState(feature),
        phase: 'implementing',
        tasks: [task],
        currentTaskIndex: 0,
        changedFilesBaseline: baseline,
        ...run,
        pendingRecovery: makeRecoveryIssue({
          phase: 'implementing',
          taskId: taskId('T001'),
          files: ['src/edited.ts'],
          availableActions: ['retry-same-worker', 'end-run'],
          recommendedAction: 'retry-same-worker',
          ...halt,
        }),
      },
    });
    return { ...result, events };
  }

  it.each([
    { name: 'user-edit conflict', halt: { reason: 'user-edit-conflict' } },
    { name: 'constitution check', halt: { reason: 'constitution-check-failed' } },
    { name: 'scope violation', halt: { reason: 'scope-violation' } },
    { name: 'consult allowance', halt: { reason: 'consult-bound-spent' } },
    { name: 'planner-call allowance', halt: { reason: 'planner-calls-spent' } },
    { name: 'no-progress', halt: { reason: 'no-progress' } },
    {
      name: 'partial approval promotion conflict',
      halt: { reason: 'approval-promotion-conflict', facts: { partialPromotion: true } },
    },
    {
      name: 'checkout HEAD and current-branch move',
      halt: {
        reason: 'checkout-changed',
        message: 'Your checkout changed under T001 — HEAD · branch main',
        details: ['Changed while Codex ran: HEAD · branch main'],
      },
    },
  ] satisfies { name: string; halt: Partial<RecoveryIssue> }[])(
    'an old pending $name halt resolves on continue with a notice',
    async ({ halt }) => {
      await withTempDir('splitbrief-init-old-halt', async (projectDir) => {
        createTestGitRepo(projectDir, { 'src/edited.ts': 'original' });
        const sessionId = 'session-init-old-halt';

        const { init, tracked, events } = await initWithHalt(
          projectDir,
          sessionId,
          'continue past a halt the run workspace retired',
          halt,
        );

        expect(init.ok).toBe(true);
        expect(tracked.current?.pendingRecovery).toBeUndefined();
        expect(loadState({ projectDir, sessionId })?.pendingRecovery).toBeUndefined();
        expect(events.find((event) => event.type === 'recovery_resolved')).toMatchObject({
          action: 'continue',
          outcome: 'continued',
        });
        const settled = 'The halt this run saved no longer applies; continuing.';
        expect(events.filter((event) => event.type === 'debug')).toContainEqual(
          expect.objectContaining({ message: settled, code: 'stale_file_halt_resolved' }),
        );
        expect(
          events.filter((event) => event.type === 'warning').map((event) => event.message),
        ).not.toContain(settled);
      });
    },
  );

  it('keeps a branch-only checkout-changed halt raised in a run that has its own workspace', async () => {
    await withTempDir('splitbrief-init-workspace-halt', async (projectDir) => {
      createTestGitRepo(projectDir, { 'src/edited.ts': 'original' });
      const sessionId = 'session-init-workspace-halt';

      const { init, tracked, events } = await initWithHalt(
        projectDir,
        sessionId,
        'keep a halt about a branch the implementer created',
        {
          reason: 'checkout-changed',
          message: 'Your checkout changed under T001 — branch topic',
        },
        {
          workspace: {
            kind: 'worktree',
            path: join(projectDir, '.splitbrief', 'worktrees', 'run'),
            base: { snapshotId: 'base', head: null },
          },
        },
      );

      expect(init.ok).toBe(true);
      expect(tracked.current?.pendingRecovery).toMatchObject({ reason: 'checkout-changed' });
      expect(events.find((event) => event.type === 'recovery_resolved')).toBeUndefined();
    });
  });

  it.each([
    'Your checkout changed under T001 — HEAD · stash',
    'Your checkout changed under T001 — branch main · hook pre-commit',
    'Your checkout changed under T001 — HEAD · branch main · branch topic · 1 more',
  ])(
    'keeps a checkout-changed halt that names more than a HEAD or branch move: %s',
    async (message) => {
      await withTempDir('splitbrief-init-standing-halt', async (projectDir) => {
        createTestGitRepo(projectDir, { 'src/edited.ts': 'original' });
        const sessionId = 'session-init-standing-halt';

        const { init, tracked, events } = await initWithHalt(
          projectDir,
          sessionId,
          'keep a halt about a git write Apply does not merge',
          { reason: 'checkout-changed', message },
        );

        expect(init.ok).toBe(true);
        expect(tracked.current?.pendingRecovery).toMatchObject({ reason: 'checkout-changed' });
        expect(events.find((event) => event.type === 'recovery_resolved')).toBeUndefined();
      });
    },
  );
});

const ROOT_MARKER = 'SEAT-ROOT-8E36';
const REFERENCE_MARKER = 'SEAT-REFERENCE-5F7B';
const NATIVE_SEAT = { kind: 'cli', tool: 'command-code' } as const;
const OUTPUT_SEAT = { kind: 'shell', command: 'node' } as const;
const DIRECT_SEAT = { kind: 'agent', command: 'node', model: 'fixture' } as const;
it.each(['PLAN', 'initial BUILD', 'retry'] as const)(
  'chooses skill delivery for the actual %s recipient',
  async (recipient) => {
    await withTempDir('initialize-mixed-root-skill', async (tempDir) => {
      const projectDir = realpathSync(tempDir);
      const sessionId = 'mixed-skills';
      const feature = 'Add a greeting';
      const ordinary = join('.claude', 'skills', 'house-style');
      createTestGitRepo(projectDir, {
        'AGENTS.md': `Project rule ${ROOT_MARKER}\n`,
        [join(ordinary, 'SKILL.md')]: '---\nname: House style\n---\nCheck the reference.',
        [join(ordinary, 'references', 'style.md')]: REFERENCE_MARKER,
      });
      const selectedSkills = await discoverSkills(projectDir);
      const nativePlan = recipient === 'PLAN';
      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        newWorkflow: true,
        selectedSkills,
        configOverrides: {
          planner: nativePlan ? NATIVE_SEAT : OUTPUT_SEAT,
          implementer: nativePlan ? DIRECT_SEAT : NATIVE_SEAT,
        },
      });
      if (!init.ok) throw new Error('expected mixed crew initialization');
      const { wctx } = init;
      const plan = await planTurnText({
        wctx: plannerCallbacksContextOf(wctx),
        planner: wctx.planner,
        feature,
        language: undefined,
        onWarn: () => {},
      });
      const planText = await plan((prompt) => prompt);
      const options = {
        task: makeTask(),
        projectDir: wctx.workspaceDir,
        config: wctx.config,
        context: wctx.context,
        onOutput: () => {},
      };
      const build =
        recipient === 'retry'
          ? retryPrompt(
              { ...options, error: 'check failed', attempt: 1, kind: 'consult' },
              'direct',
              'direct',
            )
          : taskPrompt(options, 'direct', 'direct');

      expect.soft(planText.includes(ROOT_MARKER), 'PLAN transported body').toBe(!nativePlan);
      expect.soft(build.includes(ROOT_MARKER), 'BUILD transported body').toBe(nativePlan);
      expect(planText).toContain(REFERENCE_MARKER);
      expect(build).toContain(REFERENCE_MARKER);
      if (recipient === 'PLAN') {
        const shell = taskPrompt(
          {
            ...options,
            config: { ...wctx.config, implementer: { ...OUTPUT_SEAT, model: 'fixture' } },
          },
          'extracted-code',
          'legacy-code-v1',
        );
        expect(shell).toContain(ROOT_MARKER);
        expect(shell).toContain(REFERENCE_MARKER);
      }
      expect(readFileSync(join(wctx.workspaceDir, 'AGENTS.md'), 'utf8')).toContain(ROOT_MARKER);
      expect(loadState({ projectDir, sessionId })?.selectedSkills).toEqual([
        'house-style',
        'agents-root',
      ]);
    });
  },
);

it.each(['inherited REVIEW', 'separate REVIEW'] as const)(
  'chooses skill delivery for the actual %s recipient',
  async (recipient) => {
    await withTempDir('initialize-mixed-root-review', async (tempDir) => {
      const projectDir = realpathSync(tempDir);
      const sessionId = 'mixed-review';
      const feature = 'Review the greeting';
      const ordinary = join('.claude', 'skills', 'house-style');
      createTestGitRepo(projectDir, {
        'AGENTS.md': `Project rule ${ROOT_MARKER}\n`,
        [join(ordinary, 'SKILL.md')]: '---\nname: House style\n---\nCheck the reference.',
        [join(ordinary, 'references', 'style.md')]: REFERENCE_MARKER,
      });
      const tasks = [makeTask({ status: 'done' })];
      const savedState = makeImplState(tasks, {
        feature,
        phase: 'final-review',
        selectedSkills: ['agents-root', 'house-style'],
        changedFilesBaseline: { head: null, fingerprints: {}, runStartChangedFiles: [] },
      });
      const ref = { projectDir, sessionId };
      writeEvidenceLedger(
        ref,
        createEvidenceLedger({
          sessionId,
          feature,
          tasks,
          briefHash: hashTaskBrief(tasks),
        }),
      );
      const prompts: string[] = [];
      const reviewer = makePlanner({
        typedCall: typedCallPlanAndReview(
          () => planFromTasks([]),
          (prompt) => {
            prompts.push(prompt);
            return passingReviewVerdict(prompt);
          },
        ),
      });
      const { init } = await initializeTestWorkflow({
        projectDir,
        sessionId,
        feature,
        savedState,
        configOverrides: {
          planner: recipient === 'inherited REVIEW' ? NATIVE_SEAT : OUTPUT_SEAT,
          ...(recipient === 'separate REVIEW' && { reviewer: NATIVE_SEAT }),
          implementer: DIRECT_SEAT,
        },
      });
      if (!init.ok) throw new Error('expected mixed crew initialization');
      const { wctx } = init;
      const review = await runFinalReviewPhase({
        ...wctx,
        skills: wctx.context,
        state: init.state,
        reviewer,
        modelCache: wctx.modelCache,
      });
      expect(prompts, JSON.stringify(review.state.lastFailure)).toHaveLength(1);
      expect(prompts[0]).toContain(REFERENCE_MARKER);
      expect(prompts[0]).not.toContain(ROOT_MARKER);
      expect(prompts[0]).toContain('Apply the root instructions in `AGENTS.md`');
    });
  },
);
