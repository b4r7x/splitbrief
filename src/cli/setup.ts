import {
  cliCanReadRouteCatalog,
  cliRouteReadinessFacts,
  cliSeatModel,
  cliSeatReadiness,
} from '../core/readiness/cli-remediation.js';
import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig, initConfig } from '../core/config/load/io.js';
import { configPath, IGNORE_RULE_ADDED, readConfigDocument } from '../core/config/load/document.js';
import { selectDefaultCrew, selectInitialCrew } from '../core/crew/default.js';
import { inferKindFromTool } from '../core/config/runtime/build-runner.js';
import type { CLIOverrides } from '../core/config/runtime/overrides/schema.js';
import type { EffectiveConfigResult } from '../core/config/runtime/effective-config.js';
import { loadRememberedCatalogs } from '../engine/detection/cache/store.js';
import {
  detectAll,
  detectAvailableCliTools,
  standaloneCliContext,
} from '../engine/detection/detect.js';
import { detectRunnerEvidence } from '../engine/detection/runner-evidence/detect.js';
import {
  freshRouteCatalog,
  routeReadsCatalog,
  savedRouteCatalog,
  type RouteCatalogReads,
} from '../engine/detection/route-catalog.js';
import { checkCrewAvailability } from '../engine/detection/crew.js';
import { readConfiguredCliRoutes } from './configured-readiness.js';
import { isGitRepo, getRepoToplevel } from '../lib/git/repository.js';
import { reapOrphanRunners } from '../engine/orchestrator/run/orphan-reaper.js';
import { removeClosedRunWorkspaces } from '../engine/orchestrator/isolation/closed-runs.js';
import { cliError } from './errors.js';
import { setProjectRoot, toErrorMessage } from '../utils/format/errors.js';
import { initLogger } from '../core/logger.js';
import { warnStderr } from '../lib/warn.js';
import type { WorkflowOpts } from '../core/types/config-options.js';

function resolveProjectDir(dir?: string): string {
  return resolve(dir ?? process.cwd());
}

/**
 * Every command resolves its project through here, so a session started from
 * `packages/web` is the same session `ps`, `status` and `doctor` see from the
 * repository root, and `spec` never auto-creates a second config next to a
 * nested package.json.
 */
export async function canonicalizeProjectDir(opts: {
  project?: string | undefined;
}): Promise<string> {
  const resolved = resolveProjectDir(opts.project);
  // getRepoToplevel returns a realpath-canonicalized path (git resolves
  // symlinks); resolve() does not, so canonicalize before comparing or a
  // symlinked path component (e.g. macOS /tmp -> /private/tmp) makes an exact
  // repo-root invocation look like a subdirectory.
  const canonical = existsSync(resolved) ? realpathSync(resolved) : resolved;
  const toplevel = await getRepoToplevel(resolved);
  const projectDir = toplevel ?? canonical;
  setProjectRoot(projectDir);
  if (toplevel === null) return projectDir;

  initLogger(toplevel);
  if (toplevel === canonical) return toplevel;

  if (opts.project !== undefined) {
    warnStderr(
      `--project ${resolved} is inside git repository ${toplevel}; using repository root.`,
      'feedback',
    );
  }
  return toplevel;
}

export function isInteractiveTty(): boolean {
  return Boolean(process.stdout.isTTY) && !process.env['CI'];
}

// The remedy is the caller's, not this helper's: `start` has `--json`, `init`
// has `--yes`. Naming a flag the command does not define is the failure this
// parameter exists to prevent.
export function assertInteractiveTty(remedy: string): void {
  if (!process.stdin.isTTY) {
    throw cliError(`interactive mode needs a TTY — ${remedy}`, 1);
  }
}

export function loadConfigOrExit(projectDir: string): ReturnType<typeof loadConfig> {
  try {
    return loadConfig(projectDir);
  } catch (err) {
    throw cliError(toErrorMessage(err), 1);
  }
}

export async function assertGitRepo(projectDir: string): Promise<void> {
  if (!(await isGitRepo(projectDir))) {
    throw cliError('not a git repository. Run `git init` first.', 1);
  }
}

export async function ensureHeadlessConfig(input: {
  projectDir: string;
  overrides?: CLIOverrides | undefined;
  reconfigure?: boolean | undefined;
  validateCrew?: 'persisted' | 'effective';
}): Promise<EffectiveConfigResult | undefined> {
  const { projectDir, overrides = {} } = input;
  const snapshot = readConfigDocument(projectDir);
  if (snapshot.revision !== null && !input.reconfigure) return undefined;

  const { planner, implementer, reviewer } = overrides;
  const plannerProvider =
    planner?.tool !== undefined && inferKindFromTool(planner.tool, planner) === 'api'
      ? { kind: 'api' as const, provider: planner.tool }
      : undefined;
  if (implementer?.tool !== undefined) inferKindFromTool(implementer.tool, implementer);
  if (reviewer?.tool !== undefined) {
    inferKindFromTool(reviewer.tool, { apiBase: reviewer.apiBase, existing: plannerProvider });
  }
  const detection = await detectAll({
    detectCliTools: (options) => detectAvailableCliTools({ ...options, projectDir }),
  });
  const remembered = await loadRememberedCatalogs(projectDir);
  const routeCatalogs: RouteCatalogReads = new Map();
  const defaultCatalogs = new Map(
    await Promise.all(
      detection.cliTools.map(async (cli) => {
        const model = cliSeatModel(cli, undefined);
        const saved = savedRouteCatalog(remembered, cli.tool, model);
        const facts = cliRouteReadinessFacts(cli);
        const { route } = cliSeatReadiness(facts, model, saved);
        const catalog =
          cliCanReadRouteCatalog(facts.status) && routeReadsCatalog(route)
            ? await freshRouteCatalog(routeCatalogs, cli.tool, () =>
                detectRunnerEvidence({
                  context: standaloneCliContext(cli.tool),
                  projectDir,
                  includeCatalog: true,
                  catalogNamesProject: true,
                }),
              )
            : saved;
        return [cli.tool, catalog] as const;
      }),
    ),
  );
  const detected = selectDefaultCrew({
    ...detection,
    cliCatalog: (tool) => defaultCatalogs.get(tool),
  });
  const { persisted, effective, warnings } = selectInitialCrew({ detected, overrides });
  const configToCheck = input.validateCrew === 'persisted' ? persisted : effective;
  // A tool that stores no credential is ready on a route its model list serves, read as start reads it.
  const { catalogs } = await readConfiguredCliRoutes({
    projectDir,
    config: configToCheck,
    cliReadiness: detection.cliTools.map(cliRouteReadinessFacts),
    routeCatalogs,
  });
  const [unavailable] = await checkCrewAvailability({
    config: configToCheck,
    detection: {
      ...detection,
      cliCatalog: (tool) => catalogs.find((catalog) => catalog.tool === tool),
    },
  });
  if (unavailable !== undefined) {
    throw cliError(
      detected === null
        ? `${snapshot.revision === null ? 'No config found and no' : 'No'} ready crew is available. Run splitbrief init to choose and sign in to your tools.`
        : `${unavailable.label} is unavailable. Choose a ready tool and model, then retry. Run splitbrief init to check your tools.`,
      1,
    );
  }
  const saved = await initConfig(projectDir, persisted, {
    force: input.reconfigure === true,
    expectedRevision: snapshot.revision,
  });
  if (saved.kind !== 'saved') {
    throw cliError(
      saved.kind === 'conflict'
        ? 'Config changed during setup. Retry the command.'
        : 'Could not finish saving the crew. Retry the command.',
      1,
    );
  }
  console.error(
    snapshot.revision === null
      ? 'No config found. Saved a ready crew to .splitbrief/config.yaml.'
      : 'Saved a ready crew to .splitbrief/config.yaml.',
  );
  if (saved.ignoreRuleAdded) console.error(`${IGNORE_RULE_ADDED}.`);
  return { config: effective, warnings };
}

export interface SetupResult {
  projectDir: string;
  useFullscreen: boolean;
  useMouse: boolean;
  useHover: boolean;
  needsSetup?: boolean | undefined;
}

export function workflowDisplayOptions(
  opts: WorkflowOpts,
): Omit<SetupResult, 'projectDir' | 'needsSetup'> {
  const useFullscreen = opts.fullscreen !== false && isInteractiveTty();
  const useMouse = opts.mouse !== false && useFullscreen;
  const useHover = opts.hover === true && useMouse;
  return { useFullscreen, useMouse, useHover };
}

export async function setupWorkflow(opts: WorkflowOpts): Promise<SetupResult> {
  const projectDir = await canonicalizeProjectDir(opts);

  await assertGitRepo(projectDir);
  await reapOrphanRunners(projectDir);
  await removeClosedRunWorkspaces(projectDir);

  const display = workflowDisplayOptions(opts);

  if (!existsSync(configPath(projectDir))) {
    return { projectDir, ...display, needsSetup: true };
  }

  return { projectDir, ...display };
}
