import { createElement } from 'react';
import { App, type AppProps } from '../../../app/root.js';
import { sessionSelectDeps } from '../../../app/prepare-resume.js';
import { bootstrapObserverStores, initStores } from '../../bootstrap/init.js';
import { loadRememberedCatalog } from '../../bootstrap/discovery.js';
import { oneLineDisplayText } from '../../../utils/display-text/sanitize.js';
import { routerStore } from '../../../stores/navigation/router.js';
import { showRunAtRest } from '../../../stores/navigation/session-select.js';
import { readRunRecord } from '../../../core/sessions/run/record-io.js';
import type { RunRecord } from '../../../core/sessions/run/record.js';
import { sessionError } from '../../../core/sessions/errors.js';
import { hydrateRun } from '../../../features/workflow/run-history.js';
import { keepRunTerms } from '../../../features/workflow/resume/policy.js';
import { skillsStore } from '../../../stores/project/skills.js';
import { resolveSelectedSkills } from '../../options/skills.js';
import { runHeadless } from '../../headless/run.js';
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
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { Config } from '../../../core/schemas/config.js';
import type { ContinueDeps } from './command.js';
import type { ContinueOpts } from './types.js';
import { cliPreparationPolicy, preparedExecutionOrThrow } from '../../preparation.js';
import { prepareExecution } from '../../../engine/runners/prepare-execution/prepare.js';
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

export async function openOwnedRun(
  record: RunRecord,
  opts: ContinueOpts,
  renderApp = renderAppOnDemand,
): Promise<boolean> {
  const { owner, ref } = record;
  if (owner === undefined) return false;

  if (
    opts.action !== undefined ||
    opts.json === true ||
    opts.plain === true ||
    !process.stdin.isTTY ||
    !isInteractiveTty()
  ) {
    if (owner.kind === 'stale') {
      throw cliError(`session process ${owner.pid} exists but is unresponsive — kill it first`, 1);
    }
    throw cliError(sessionError.stillActive(ref.sessionId).message, 1);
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
): Promise<void> {
  if (opts.json !== true && opts.plain !== true) return;
  await ensureHooksTrusted({
    projectDir,
    hooks: resolveRunConfig({ projectDir, opts }).config.hooks,
    allowHooks: opts.allowHooks ?? false,
  });
}

export async function resumeSavedSession(args: {
  projectDir: string;
  sessionId: string;
  state: WorkflowState;
  opts: WorkflowOpts & { plain?: boolean | undefined };
  /** The run config a `switch-seat` recovery action produced; otherwise resolved from opts. */
  config?: Config | undefined;
  deps?: ResumeTailDeps | undefined;
}): Promise<void> {
  const { projectDir, sessionId, opts } = args;
  const deps = { ...defaultResumeTailDeps, ...(args.deps ?? {}) };
  // The caller must pass the result of loadState. That seam is the only place
  // allowed to validate or promote persisted state.
  assertResumableState(args.state, sessionId);
  assertResumeTerminal(opts);
  await ensureHeadlessHooksTrusted(projectDir, opts);
  const { state } = args;

  const resolved = resolveRunConfig({ projectDir, opts });
  const config = args.config ?? resolved.config;
  const ref = { projectDir, sessionId };
  await loadRememberedCatalog(projectDir);
  reportSeatChanges(ref, config);
  const selectedSkills = await resolveSelectedSkills(projectDir, opts.skills);
  const headless = opts.json === true || opts.plain === true;
  const interaction = headless ? 'headless' : 'interactive';

  const prepareResume = async (mode: 'interactive' | 'headless') =>
    preparedExecutionOrThrow(
      await deps.prepareExecution({
        existingSession: ref,
        feature: state.feature,
        effectiveConfig: config,
        configWarnings: resolved.warnings,
        policy: cliPreparationPolicy({ purpose: 'resume', interaction: mode, opts }),
        signal: new AbortController().signal,
        resumeState: state,
      }),
      mode === 'headless' ? 'structured' : 'prose',
    );

  if (interaction === 'headless') {
    const execution = await prepareResume(interaction);
    await deps.runHeadless({
      prepared: execution,
      ...(opts.plain === true && { plain: true }),
      ...(selectedSkills !== undefined && { selectedSkills }),
      ...(opts.onSeatDown !== undefined && { onSeatDown: opts.onSeatDown }),
      ...(opts.allowUnverifiedAuth === true && { allowUnverifiedAuth: true }),
      ...(opts.allowProtectedWrites === true && { allowProtectedWrites: true }),
    });
    return;
  }

  const brief = briefPosition(state);
  console.log(
    `Resuming: ${oneLineDisplayText(state.feature)}${brief === undefined ? '' : ` (task ${brief.position}/${brief.total})`}`,
  );
  const renderOptions = await deps.setupWorkflow({ ...opts, project: projectDir });
  await deps.initStores(projectDir, opts);
  const resumeSkillIds = selectedSkills?.map((skill) => skill.id) ?? state.selectedSkills;
  if (resumeSkillIds && resumeSkillIds.length > 0) {
    skillsStore.setSelected(new Set(resumeSkillIds));
  }
  const execution = await prepareResume(interaction);
  const record = readRunRecord(ref, configStore.reviewNone());
  // The run keeps the history it already wrote: replayed before the screen mounts, appended to by
  // the live bus from there.
  await hydrateRun(record);
  routerStore.init({
    screen: 'workflow',
    run: record,
    execution: { kind: 'local', prepared: execution },
  });

  await deps.renderApp(createElement(App), {
    fullscreen: renderOptions.useFullscreen,
    mouse: renderOptions.useMouse,
    hover: renderOptions.useHover,
    projectDir,
  });
}
