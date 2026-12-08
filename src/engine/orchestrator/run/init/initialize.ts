import { headlessFlag } from '../../../../core/recovery/resume-command.js';
import { randomUUID } from 'node:crypto';
import { getIsolationStrategy } from '../../../../core/config/accessors/values.js';
import { resolveReviewCadence } from '../../../../core/config/runtime/resolve.js';
import { initLogger } from '../../../../core/logger.js';
import { projectName } from '../../../../core/project-meta.js';
import type { Phase } from '../../../../core/schemas/enums.js';
import { awaitsApply } from '../../../../core/sessions/run/status.js';
import { ensureSplitbriefDir, ensureSessionDir } from '../../../../core/sessions/spec-files.js';
import type { WorkflowState } from '../../../../core/schemas/workflow/state.js';
import { createInitialState } from '../../../../core/state/machine.js';
import { recordSeatIdentities } from '../../../../core/state/seats/record.js';
import type { ProjectContext } from '../../../../core/state/types.js';
import { resolveCrewDisplayNames } from '../../../providers/model/display-names.js';
import { NULL_CACHE } from '../../../providers/model/runtime-snapshot.js';
import { publishWorkflowConfig } from '../../publish/notice.js';
import { buildSummary } from '../../summary/build.js';
import type { WorkflowContext } from '../../types.js';
import { createValidator } from '../../validation/run.js';
import { readWorkspaceSeed, reserveWorkspaceSeed } from '../../isolation/seed.js';
import { runCodeDir } from '../../kept-work.js';
import { ensureRunWorkspace } from '../workspace.js';
import { resumeContinuation } from './resume-repair.js';
import type { InitializeWorkflowArgs, InitResult } from './options.js';
import { composeWorkflowCustomRunnerRuntime } from './custom-runtime.js';
import { attachRunSinks } from './sinks.js';
import { settleSavedState } from './saved-state.js';
import { enterRunState } from './start-state.js';
import { buildSeats } from './build-seats.js';

export async function initializeWorkflow(args: InitializeWorkflowArgs): Promise<InitResult> {
  const { opts, sessionId, setTrackedState, resumeHolder, isolation, newWorkflow = false } = args;
  const { callbacks, sinks } = opts;
  const { config, summaryBase, metadata } = args;
  const { prepared } = opts;
  const { runtime } = opts.prepared;
  const feature = runtime.feature;
  const projectDir = opts.prepared.session.ref.projectDir;
  const ref = {
    projectDir,
    sessionId,
    continueMode: opts.headless ? headlessFlag(opts.plain) : undefined,
  };

  initLogger(projectDir);
  ensureSplitbriefDir(projectDir);
  ensureSessionDir(projectDir, sessionId);
  // Every run passes here — interactive, headless, resumed — so this is the one
  // place the seats a session started on get recorded. A session that already
  // has a record keeps it; the resume path compares against it.
  const modelCache = opts.modelCache ?? NULL_CACHE;
  recordSeatIdentities(
    { projectDir, sessionId },
    config,
    resolveCrewDisplayNames(config, modelCache),
  );

  const customRuntime = composeWorkflowCustomRunnerRuntime({
    projectDir,
    sessionId,
    callbacks,
    interaction: opts.headless ? 'headless' : 'interactive',
    allowRepoRunners: runtime.allowRepoRunners,
  });

  const bus = attachRunSinks({
    opts,
    config,
    projectDir,
    sessionId,
    getTrackedState: args.getTrackedState,
  });

  const settled = await settleSavedState({
    projectDir,
    sessionId,
    bus,
    config,
    modelCache,
    onTieredApproval: opts.headless ? undefined : callbacks.onTieredApproval,
    savedState: newWorkflow ? undefined : (args.savedState ?? opts.savedState),
    setTrackedState,
    signal: opts.signal,
  });
  // A refused continue records its refusal on the run's bus, and no resume.
  if (settled.movedProject !== undefined) {
    args.setTrackedBus?.(bus);
    throw settled.movedProject;
  }
  const steerId = opts.steer?.text.trim() ? randomUUID() : undefined;
  const continuation = await resumeContinuation({
    ref,
    state: settled.savedState,
    steer: opts.steer,
    steerId,
    reviewNone: resolveReviewCadence(config) === 'none',
  });

  const seed = await readWorkspaceSeed(ref);
  const planningWorkspace = newWorkflow || seed !== null;
  let recorded = settled.savedState;
  function enter(savedState: WorkflowState | undefined): WorkflowState {
    return enterRunState({
      projectDir,
      sessionId,
      bus,
      config,
      summaryBase,
      prepared,
      savedState,
      startFrom: newWorkflow ? args.savedState : undefined,
      selectedSkills: opts.selectedSkills,
      resumeCause: opts.resumeCause,
      drainPendingAttachments: opts.drainPendingAttachments,
      signal: opts.signal,
      setTrackedState: (state) => {
        setTrackedState(state);
        args.onEnteredState?.(bus, state);
      },
    });
  }
  let entered: WorkflowState | undefined;
  if (planningWorkspace && recorded !== undefined && !awaitsApply(recorded)) {
    // Seat setup can call the planner, so the workspace is verified, or acquired by a run stopped
    // before it recorded one, before that setup. A refused continue is reported before the resume.
    args.setTrackedBus?.(bus);
    recorded = await ensureRunWorkspace(ref, { config, isolation, bus }, recorded, true);
    entered = enter(recorded);
  }
  const seats = await buildSeats({
    opts,
    steerId,
    config,
    ...ref,
    workspaceDir: planningWorkspace ? runCodeDir(projectDir, recorded?.workspace) : projectDir,
    bus,
    customRuntime,
    modelCache,
    resumeHolder,
    setTrackedState,
    ...settled,
    savedState: recorded,
  });
  if (!seats.ok) {
    return {
      ok: false,
      summary: buildSummary({
        ...summaryBase,
        state: seats.savedState ?? createInitialState(feature),
      }),
      bus,
    };
  }
  const { skills } = seats;
  const { planner, reviewer, reviewerSeat } = seats.plannerSeat;
  const { implementer, createPreparedImplementer } = seats.implementerSeat;

  // Keep the selected inputs before START, then record START before copying them.
  // A stop during acquisition can continue with the reserved inputs.
  if (newWorkflow && seed === null) await reserveWorkspaceSeed(ref, getIsolationStrategy(config));
  let state = entered === undefined ? enter(seats.savedState) : (seats.savedState ?? entered);
  args.setTrackedBus?.(bus);

  if (planningWorkspace && state.workspace === undefined) {
    state = await ensureRunWorkspace(ref, { config, isolation, bus }, state, true);
    setTrackedState(state);
  }
  const workspaceDir = planningWorkspace ? runCodeDir(projectDir, state.workspace) : projectDir;

  const publishConfig = (phase: Phase, skillIds: string[] | undefined) =>
    publishWorkflowConfig(
      { bus, phase },
      {
        plannerTool: summaryBase.plannerTool,
        plannerModel: summaryBase.plannerModel,
        plannerKind: summaryBase.plannerKind,
        plannerAxes: summaryBase.plannerAxes,
        implementerTool: summaryBase.implementerTool,
        implementerModel: summaryBase.implementerModel,
        implementerKind: summaryBase.implementerKind,
        implementerAxes: summaryBase.implementerAxes,
        reviewerTool: reviewerSeat?.tool,
        reviewerModel: reviewerSeat?.model,
        reviewerKind: reviewerSeat?.kind,
        reviewerAxes: reviewerSeat?.axes,
        reviewerSeat: summaryBase.reviewerSeat,
        skills: skillIds,
      },
    );
  publishConfig(state.phase, skills.current.skillIds);

  const context: ProjectContext = {
    name: projectName(projectDir),
    dir: workspaceDir,
    get skillsContext() {
      return skills.current.skillsContext;
    },
    get skillDelivery() {
      return skills.current.skillDelivery;
    },
    get hasSkillOverride() {
      return skills.hasOverride;
    },
    get skillRoots() {
      return skills.current.skillRoots;
    },
  };
  const { onContinuationNeeded, onPlannerReply } = callbacks;
  const { getSelectedSkills } = opts;
  const runCallbacks = { ...callbacks };
  if (getSelectedSkills !== undefined) {
    const refreshSkills = async (trigger: 'park' | 'answer') => {
      if (opts.signal?.aborted) return;
      const phase = args.getTrackedState?.()?.phase ?? state.phase;
      if (await skills.update(getSelectedSkills(), phase, trigger)) {
        publishConfig(phase, skills.current.skillIds ?? []);
      }
    };
    if (onContinuationNeeded !== undefined) {
      runCallbacks.onContinuationNeeded = async (partial, at, kept) => {
        const steer = await onContinuationNeeded(partial, at, kept);
        await refreshSkills('park');
        return steer;
      };
    }
    if (onPlannerReply !== undefined) {
      runCallbacks.onPlannerReply = async (reply) => {
        const answer = await onPlannerReply(reply);
        if (answer !== undefined) await refreshSkills('answer');
        return answer;
      };
    }
  }

  const validator = createValidator();
  // A continue carries no runtime `@file` context; the state kept the one the run started with.
  const plannerContext = runtime.plannerContext ?? state.plannerContext;
  const wctx: WorkflowContext = {
    ...ref,
    workspaceDir,
    config,
    isolation,
    callbacks: runCallbacks,
    bus,
    planner,
    reviewer,
    context,
    implementer,
    createImplementer: createPreparedImplementer,
    signal: opts.signal,
    metadata,
    resumeHolder,
    sinks,
    validator,
    ...(opts.detectedContextLength !== undefined && {
      detectedContextLength: opts.detectedContextLength,
    }),
    ...(opts.modelCache !== undefined && { modelCache: opts.modelCache }),
    ...(opts.streamingSink !== undefined && { streamingSink: opts.streamingSink }),
    ...(plannerContext !== undefined && { plannerContext }),
    continuation,
  };

  return { ok: true, state, wctx };
}
