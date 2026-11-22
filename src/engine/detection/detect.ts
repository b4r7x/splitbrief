import type { CliToolDetection, ProviderDetection } from '../../core/discovery/detection/tool.js';
import {
  LISTED_CLI_TOOL_IDS,
  PROVIDER_ORACLE_TOOL_IDS,
  defaultCliAuthChannel,
} from '../../core/runners/cli-tool/catalog.js';
import type { CliToolId } from '../../core/runners/cli-tool/types.js';
import { deriveCliReadinessStatus, type CliReadinessResult } from '../../core/schemas/readiness.js';
import {
  cliReadinessFactsFromDetection,
  deriveCliReadiness,
} from '../../core/readiness/cli-remediation.js';
import { includes } from '../../utils/type-guards.js';
import { throwIfAborted } from '../../utils/abort.js';
import { detectAvailableProviders } from '../providers/catalog-detection.js';
import type { CliRunnerDiscoveryContext } from './cli-context.js';
import { detectRunnerEvidence } from './runner-evidence/detect.js';
import type { RunnerReadinessReads } from './runner-evidence/readiness-read.js';
import { readHostModelSelection } from '../runners/host-model-selection.js';

export interface DetectCliToolsOptions {
  projectDir?: string | undefined;
  /** Limit a live probe to the tools selected by a start configuration. */
  tools?: readonly CliToolId[] | undefined;
  signal?: AbortSignal | undefined;
}

function standaloneCliContext(tool: CliToolId): CliRunnerDiscoveryContext {
  return {
    role: 'planner',
    kind: 'cli',
    id: tool,
    authChannel: defaultCliAuthChannel(tool).id,
    credentialPresent: false,
    configGeneration: 'tool-check',
  };
}

type CliDetectionInput = Readonly<{
  projectDir: string | undefined;
  signal: AbortSignal | undefined;
  readinessReads?: RunnerReadinessReads | undefined;
}>;

export function detectAvailableCliReadiness(
  options: DetectCliToolsOptions = {},
): Promise<CliReadinessResult[]> {
  return Promise.all(
    (options.tools ?? LISTED_CLI_TOOL_IDS).map(async (tool) => {
      const evidence = await detectRunnerEvidence({
        context: standaloneCliContext(tool),
        projectDir: options.projectDir,
        signal: options.signal,
      });
      return deriveCliReadiness(cliReadinessFactsFromDetection({ tool, evidence }));
    }),
  );
}

export function detectCliToolsForContexts(
  contexts: readonly CliRunnerDiscoveryContext[],
  input: CliDetectionInput,
): Promise<CliToolDetection[]> {
  return Promise.all(
    contexts.map(async (context) => {
      const evidence = await detectRunnerEvidence({ ...input, context });
      const detection = { tool: context.id, evidence };
      if (
        !includes(PROVIDER_ORACLE_TOOL_IDS, context.id) ||
        deriveCliReadinessStatus(cliReadinessFactsFromDetection(detection)) !== 'unauthenticated'
      ) {
        return detection;
      }
      const selection = await readHostModelSelection(context.id);
      return selection === null ? detection : { ...detection, selectedModel: selection.model };
    }),
  );
}

export function detectAvailableCliTools(
  options: DetectCliToolsOptions = {},
): Promise<CliToolDetection[]> {
  return detectCliToolsForContexts(
    (options.tools ?? LISTED_CLI_TOOL_IDS).map(standaloneCliContext),
    {
      projectDir: options.projectDir,
      signal: options.signal,
    },
  );
}

export interface DetectAllResult {
  providers: ProviderDetection[];
  cliTools: CliToolDetection[];
}

export interface DetectAllOptions {
  detectProviders?:
    | ((input: Readonly<{ signal?: AbortSignal | undefined }>) => Promise<ProviderDetection[]>)
    | undefined;
  detectCliTools?: ((input: DetectCliToolsOptions) => Promise<CliToolDetection[]>) | undefined;
  tools?: readonly CliToolId[] | undefined;
  signal?: AbortSignal | undefined;
}

export async function detectAll(options: DetectAllOptions = {}): Promise<DetectAllResult> {
  throwIfAborted(options.signal);
  const [providers, cliTools] = await Promise.all([
    (options.detectProviders ?? detectAvailableProviders)({ signal: options.signal }),
    (options.detectCliTools ?? detectAvailableCliTools)({
      tools: options.tools,
      signal: options.signal,
    }),
  ]);
  throwIfAborted(options.signal);
  return { providers, cliTools };
}
