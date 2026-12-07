import { errorText } from '../../../utils/format/errors.js';
import type { SessionRef } from '../../../core/types/session-ref.js';
import {
  invocationFlag,
  headlessFlag,
  type HeadlessFlag,
} from '../../../core/recovery/resume-command.js';
import { createElement } from 'react';
import { panelModel } from '../../../components/preparation-problem.js';
import { openApprovalPrompt } from '../../../stores/prompts/approval.js';
import { App, type AppProps } from '../../../app/root.js';
import { sessionSelectDeps } from '../../../app/prepare-resume.js';
import { bootstrapObserverStores, initStores } from '../../bootstrap/init.js';
import { loadRememberedCatalog } from '../../bootstrap/discovery.js';
import { oneLineDisplayText } from '../../../utils/display-text/sanitize.js';
import { routerStore } from '../../../stores/navigation/router.js';
import { continueRunInPlace, showRunAtRest } from '../../../stores/navigation/session-select.js';
import { readRunRecord } from '../../../core/sessions/run/record-io.js';
import type { RunRecord } from '../../../core/sessions/run/record.js';
import { sessionError } from '../../../core/sessions/errors.js';
import { hydrateRun } from '../../../features/workflow/run-history.js';
import { keepRunTerms } from '../../../features/workflow/resume/policy.js';
import { workflowOptsToCLIOverrides } from '../../../core/config/runtime/overrides/from-options.js';
import { loadConfig } from '../../../core/config/load/io.js';
import { skillsStore } from '../../../stores/project/skills.js';
import { resolveSelectedSkills } from '../../options/skills.js';
import { runHeadless } from '../../headless/run.js';
import { withHeadlessStop, writeRunStopped } from '../../headless/stop.js';
import { assertResumableState } from '../../sessions/resolve.js';
import {
  assertInteractiveTty,
  isInteractiveTty,
  setupWorkflow,
  workflowDisplayOptions,
} from '../../setup.js';
import { cliError } from '../../errors.js';
import { resolveRunConfig } from '../../build-overrides.js';
import { ensureHooksTrusted } from '../../hook-trust-prompt.js';
import { readSeatIdentities, seatIdentitiesFromConfig } from '../../../core/state/seats/record.js';
import { formatSeatChangeNotice, seatIdentityChanges } from '../../../core/state/seats/changes.js';
import { labelSeatChange } from '../../../engine/providers/model/display-names.js';
import { modelCacheStore } from '../../../stores/discovery/model-cache/state.js';
import type { WorkflowOpts } from '../../../core/types/config-options.js';
import type { Config } from '../../../core/schemas/config.js';
import type { ContinueDeps } from './command.js';
import type { ContinueOpts, Resumed } from './types.js';
import { cliPreparationPolicy, preparedExecutionOrThrow } from '../../preparation.js';
import { prepareExecution } from '../../../engine/runners/prepare-execution/prepare.js';
import type { PreparationOutcome } from '../../../engine/runners/prepare-execution/prepared.js';
import { briefPosition } from '../../../core/state/selectors.js';
import { configStore } from '../../../stores/project/config.js';

export type ResumeTailDeps = Pick<
  ContinueDeps,
  'initStores' | 'renderApp' | 'runHeadless' | 'setupWorkflow' | 'prepareExecution'
>;

/**
 * The render stack — Ink, fullscreen, the xterm-backed terminal selection — is
 * part of the call, not the import: a headless resume (`--json`, `--plain`)
 * never mounts the TUI, so loading it at module scope would make every importer
 * pay for terminal state it never uses.
 */
const renderAppOnDemand: ResumeTailDeps['renderApp'] = (appElement, options) =>
  import('../../render/app.js').then(({ renderApp }) => renderApp(appElement, options));

const defaultResumeTailDeps: ResumeTailDeps = {
  initStores,
  renderApp: renderAppOnDemand,
  runHeadless,
  setupWorkflow,
  prepareExecution,
};

export async function openRunViewer(
  record: RunRecord,
  opts: ContinueOpts,
  renderApp = renderAppOnDemand,
): Promise<boolean> {
  const { owner, ref } = record;
  if (
    owner === undefined &&
    record.status.kind !== 'ready-to-apply' &&
    record.status.kind !== 'closed'
  ) {
    return false;
  }

  if (
    opts.action !== undefined ||
    opts.json === true ||
    opts.plain === true ||
    !process.stdin.isTTY ||
    !isInteractiveTty()
  ) {
    if (owner === undefined) return false;
    if (owner.kind === 'stale') {
      throw cliError(`session process ${owner.pid} exists but is unresponsive — kill it first`, 1);
    }
    throw cliError(errorText(sessionError.stillActive(ref, invocationFlag(opts))), 1);
  }

  bootstrapObserverStores(ref.projectDir, opts);
  keepRunTerms(ref, {
    allowRepoRunners: opts.allowRepoRunners === true,
    allowHooks: opts.allowHooks === true,
  });
  await showRunAtRest(record, sessionSelectDeps);
  const { useFullscreen, useMouse, useHover } = workflowDisplayOptions(opts);
  const app = createElement<AppProps>(App, {
    workflowDeps: {
      sessionSelect: {
        ...sessionSelectDeps,
        loadResumeSkills: async (candidate) =>
          candidate.projectDir === ref.projectDir && candidate.sessionId === ref.sessionId
            ? resolveSelectedSkills(ref.projectDir, opts.skills)
            : undefined,
      },
    },
  });
  await renderApp(app, {
    fullscreen: useFullscreen,
    mouse: useMouse,
    hover: useHover,
    projectDir: ref.projectDir,
  });
  return true;
}

/**
 * A resume that lands on a different crew than the one the run last used says
 * so before it prepares anything: the saved planner session cannot be reused
 * across a plan-seat change, so the context is rebuilt. Reporting only — the
 * record is rewritten by the run itself (`reconcileSeatIdentities`, called from
 * `initializeWorkflow`), so a resume that never starts does not consume the
 * notice. Written to stderr so a `--json` or `--plain` stdout stays
 * machine-readable.
 */
function reportSeatChanges(ref: { projectDir: string; sessionId: string }, config: Config): void {
  const current = seatIdentitiesFromConfig(config);
  for (const change of seatIdentityChanges(readSeatIdentities(ref), current)) {
    console.warn(formatSeatChangeNotice(labelSeatChange(change, modelCacheStore)));
  }
}

/**
 * A resume without `--json` or `--plain` mounts the TUI, which needs a terminal. `continue` asks
 * before its recovery action writes anything, so a refused resume leaves the run as it was.
 */
export function assertResumeTerminal(opts: Pick<WorkflowOpts, 'json' | 'plain'>): void {
  if (opts.json !== true && opts.plain !== true) assertInteractiveTty('use --json or --plain');
}

/**
 * A resume with `--json` or `--plain` never mounts the screen whose start settles hook trust, so
 * it settles that trust here. `continue` asks before its recovery action writes, so a refused
 * resume keeps its halt for the same command with `--allow-hooks`.
 */
export async function ensureHeadlessHooksTrusted(
  projectDir: string,
  opts: WorkflowOpts,
  signal?: AbortSignal,
): Promise<void> {
  if (opts.json !== true && opts.plain !== true) return;
  await ensureHooksTrusted({
    projectDir,
    hooks: loadConfig(projectDir).config.hooks,
    allowHooks: opts.allowHooks ?? false,
    signal,
  });
}

export async function withRunStop<T>(
  ref: SessionRef,
  mode: HeadlessFlag | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  const { stopped, value } = await withHeadlessStop(async (signal) => {
    try {
      return await work(signal);
    } catch (cause) {
      if (!signal.aborted || cause !== signal.reason) throw cause;
      writeRunStopped(ref, mode);
      return undefined;
    }
  });
  return stopped ? undefined : value;
}

export async function resumeSavedSession(
  args: Resumed & {
    projectDir: string;
    sessionId: string;
    opts: WorkflowOpts & { plain?: boolean | undefined };
    invocationSignal?: AbortSignal | undefined;
    deps?: ResumeTailDeps | undefined;
  },
): Promise<void> {
  const { projectDir, sessionId, opts } = args;
  const deps = { ...defaultResumeTailDeps, ...(args.deps ?? {}) };
  // The caller must pass the result of loadState. That seam is the only place
  // allowed to validate or promote persisted state.
  assertResumableState(args.state, args, headlessFlag(opts.plain));
  assertResumeTerminal(opts);
  const { state, seatSwitch } = args;
  if (seatSwitch === undefined) {
    await ensureHeadlessHooksTrusted(projectDir, opts, args.invocationSignal);
  }
  const ref = { projectDir, sessionId };
  await loadRememberedCatalog(projectDir);
  const resolved = seatSwitch === undefined ? resolveRunConfig({ projectDir, opts }) : undefined;
  if (resolved !== undefined) reportSeatChanges(ref, resolved.config);
  const selectedSkills = await resolveSelectedSkills(projectDir, opts.skills);
  const headless = opts.json === true || opts.plain === true;
  const interaction = headless ? 'headless' : 'interactive';

  const prepareResume = async (
    signal: AbortSignal,
    onTieredApproval?: typeof openApprovalPrompt,
  ): Promise<PreparationOutcome> => {
    if (seatSwitch !== undefined) {
      const outcome = await seatSwitch.prepare(signal, onTieredApproval);
      if (outcome.kind === 'prepared') {
        if (onTieredApproval !== undefined) configStore.reloadIfChanged();
        reportSeatChanges(ref, outcome.execution.sourceConfig);
      }
      return outcome;
    }
    const current =
      onTieredApproval === undefined && resolved !== undefined
        ? resolved
        : resolveRunConfig({ projectDir, opts });
    return deps.prepareExecution({
      existingSession: ref,
      feature: state.feature,
      effectiveConfig: current.config,
      configWarnings: current.warnings,
      policy: cliPreparationPolicy({
        purpose: 'resume',
        interaction,
        opts,
        signal,
        ...(onTieredApproval !== undefined && { onTieredApproval }),
      }),
      signal,
      resumeState: state,
    });
  };
  const initial = async (signal: AbortSignal) => {
    const outcome = await prepareResume(signal);
    if (outcome.kind === 'aborted') signal.throwIfAborted();
    return outcome;
  };

  if (interaction === 'headless') {
    const execution = preparedExecutionOrThrow(
      await initial(args.invocationSignal ?? new AbortController().signal),
      'structured',
    );
    await deps.runHeadless({
      prepared: execution,
      ...(state.pendingRecovery?.switchSeat?.auto !== undefined &&
        seatSwitch === undefined && { resumeOverrides: workflowOptsToCLIOverrides(opts) }),
      ...(args.invocationSignal !== undefined && { invocationSignal: args.invocationSignal }),
      ...(opts.plain === true && { plain: true }),
      ...(selectedSkills !== undefined && { selectedSkills }),
      ...(opts.onSeatDown !== undefined && { onSeatDown: opts.onSeatDown }),
      ...(opts.allowUnverifiedAuth === true && { allowUnverifiedAuth: true }),
      ...(opts.allowProtectedWrites === true && { allowProtectedWrites: true }),
    });
    return;
  }

  const switched =
    seatSwitch === undefined ? undefined : await withRunStop(ref, invocationFlag(opts), initial);
  if (seatSwitch !== undefined && switched === undefined) return;
  const brief = briefPosition(state);
  console.log(
    `Resuming: ${oneLineDisplayText(state.feature)}${brief === undefined ? '' : ` (task ${brief.position}/${brief.total})`}`,
  );
  const renderOptions = await deps.setupWorkflow({ ...opts, project: projectDir });
  await deps.initStores(projectDir, seatSwitch?.options ?? opts);
  skillsStore.restoreSelected(state.selectedSkills ?? []);
  const outcome = switched ?? (await initial(new AbortController().signal));
  if (outcome.kind === 'blocked' && panelModel(outcome)?.isolationRepair) {
    const record = readRunRecord(ref, configStore.reviewNone());
    await showRunAtRest(record, sessionSelectDeps);
    let first = true;
    await continueRunInPlace({
      record,
      state,
      deps: {
        ...sessionSelectDeps,
        loadResumeSkills: async () => selectedSkills,
        prepareResume: async (_input, signal) => {
          if (first) {
            first = false;
            return outcome;
          }
          return prepareResume(signal, openApprovalPrompt);
        },
      },
    });
  } else {
    const execution = preparedExecutionOrThrow(outcome, 'prose');
    const record = readRunRecord(ref, configStore.reviewNone());
    // The run keeps the history it already wrote: replayed before the screen mounts, appended to by
    // the live bus from there.
    await hydrateRun(record);
    routerStore.init({
      screen: 'workflow',
      run: record,
      execution: {
        kind: 'local',
        prepared: execution,
        ...(selectedSkills !== undefined && { selectedSkills }),
      },
    });
  }

  await deps.renderApp(createElement(App), {
    fullscreen: renderOptions.useFullscreen,
    mouse: renderOptions.useMouse,
    hover: renderOptions.useHover,
    projectDir,
  });
}
