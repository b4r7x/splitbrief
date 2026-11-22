import type { RunnerDiscoveryContext } from '../../core/config/accessors/runner-discovery-context.js';
import type { CliExecutableIdentity } from '../../core/discovery/detection/executable.js';
import { hasNativeCliCatalog } from '../../core/runners/cli-tool/catalog.js';
import type { CliToolId } from '../../core/runners/cli-tool/types.js';
import { throwIfAborted } from '../../utils/abort.js';
import { detectRunnerEvidence } from '../detection/runner-evidence/detect.js';
import type { RunnerReadinessReads } from '../detection/runner-evidence/readiness-read.js';
import type { DetectRunnerEvidenceOptions } from '../detection/runner-evidence/types.js';
import {
  scopedCliCatalogConnection,
  type ScopedCliCatalogAttempt,
} from '../detection/cli-catalog-outcomes.js';
import type { CliExecutableResolver } from '../runners/cli-executable/types.js';

type NativeCatalogContext = RunnerDiscoveryContext &
  Readonly<{
    kind: 'cli';
    id: CliToolId;
  }>;
function isNativeCatalogContext(context: RunnerDiscoveryContext): context is NativeCatalogContext {
  return context.kind === 'cli' && hasNativeCliCatalog(context.id);
}

/**
 * The native CLI catalog lane is only a context-bound adapter over canonical
 * runner evidence. It deliberately owns no executable lookup, subprocess,
 * sandbox, version decision, cancellation policy, or parser execution.
 */
export interface DiscoverAllCliToolsOptions {
  readonly contexts: readonly RunnerDiscoveryContext[];
  readonly projectDir: string;
  /** The tools the crew uses; only their listings name `projectDir`. */
  readonly crewTools?: ReadonlySet<string> | undefined;
  readonly refresh?: 'automatic' | 'manual' | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly readinessReads?: RunnerReadinessReads | undefined;
  /** A test resolver may choose a real receipt; detector-owned readiness remains canonical. */
  readonly resolveExecutable?: CliExecutableResolver | undefined;
  readonly now?: (() => number) | undefined;
}

function detectorOptions(
  input: Readonly<{
    context: NativeCatalogContext;
    options: DiscoverAllCliToolsOptions;
    namesProject: boolean;
    onResolvedCliExecutable: (executable: CliExecutableIdentity) => void;
  }>,
): DetectRunnerEvidenceOptions {
  return {
    context: input.context,
    projectDir: input.options.projectDir,
    includeCatalog: true,
    catalogRefresh: input.options.refresh ?? 'automatic',
    catalogNamesProject: input.namesProject,
    onResolvedCliExecutable: input.onResolvedCliExecutable,
    readinessReads: input.options.readinessReads,
    ...(input.options.resolveExecutable === undefined
      ? {}
      : { resolveExecutable: input.options.resolveExecutable }),
    ...(input.options.now === undefined ? {} : { now: input.options.now }),
    ...(input.options.signal === undefined ? {} : { signal: input.options.signal }),
  };
}

export async function discoverAllCliTools(
  options: DiscoverAllCliToolsOptions,
): Promise<readonly ScopedCliCatalogAttempt[]> {
  throwIfAborted(options.signal);
  const contexts = options.contexts.filter(isNativeCatalogContext);
  const attempts = await Promise.all(
    contexts.map(async (context): Promise<ScopedCliCatalogAttempt> => {
      let executable: CliExecutableIdentity | undefined;
      const namesProject = options.crewTools?.has(context.id) === true;
      const evidence = await detectRunnerEvidence(
        detectorOptions({
          context,
          options,
          namesProject,
          onResolvedCliExecutable: (resolved) => {
            executable = resolved;
          },
        }),
      );
      return {
        connection: scopedCliCatalogConnection({
          tool: context.id,
          ...(executable === undefined ? {} : { executable }),
        }),
        outcome: evidence.catalog,
        namesProject,
      };
    }),
  );
  throwIfAborted(options.signal);
  return attempts;
}
