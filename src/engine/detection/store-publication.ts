import type { Config } from '../../core/schemas/config.js';
import type {
  DiscoveryRefreshLaneSummary,
  DiscoveryRefreshSummary,
} from '../../core/runtime/commands/types.js';
import type { DetectionSourceOutcome } from './types.js';
import { runOutsideProcessScope } from '../../lib/process/registry.js';
import { createProductionDetectionDeps } from './deps.js';
import type { DetectionLanePublication } from './lane-channel.js';
import type { ModelsDevRefreshOutcome } from './models-dev-lane.js';
import type {
  DetectionService,
  DetectionServiceResult,
  ResolvedDetectionSourceContexts,
} from './service/types.js';

export interface DetectionPublicationRequest {
  readonly id: number;
  readonly contexts: ResolvedDetectionSourceContexts;
}

/**
 * The engine publishes an already-resolved generation through this small
 * store-facing port. The port deliberately receives no discovery dependencies
 * or context labels from its caller.
 */
export interface DetectionPublicationPort {
  beginRefresh(
    input: Readonly<{
      contexts: ResolvedDetectionSourceContexts;
      cancel?: (() => void) | undefined;
      service?: DetectionService | undefined;
    }>,
  ): DetectionPublicationRequest;
  publishLane(
    input: Readonly<{
      lane: DetectionLanePublication;
      request: DetectionPublicationRequest;
    }>,
  ): boolean;
  publish(
    input: Readonly<{
      result: DetectionServiceResult;
      request: DetectionPublicationRequest;
    }>,
  ): boolean;
}

export interface CurrentDetectionConfig {
  readonly config: Config;
  readonly projectDir: string;
}

function sourceLane<Value extends object>(
  outcome: DetectionSourceOutcome<Value>,
): DiscoveryRefreshLaneSummary {
  switch (outcome.kind) {
    case 'fresh':
    case 'stale':
    case 'failed':
      return { outcome: outcome.kind };
    case 'not-run':
      return { outcome: 'not-run', reason: outcome.reason };
  }
}

function modelsDevLane(outcome: ModelsDevRefreshOutcome): DiscoveryRefreshLaneSummary {
  switch (outcome.kind) {
    case 'cached':
    case 'fresh':
    case 'not-modified':
    case 'stale':
    case 'failed':
      return { outcome: outcome.kind };
    case 'not-run':
      return { outcome: 'not-run', reason: outcome.reason };
  }
}

function legacyLanes(result: DetectionServiceResult): DiscoveryRefreshSummary['lanes'] {
  return {
    readiness: { outcome: 'fresh' },
    modelsDev:
      result.catalog === null
        ? { outcome: 'not-run', reason: 'uninitialized' }
        : { outcome: 'fresh' },
    cliModels: { outcome: 'fresh' },
  };
}

function refreshLanes(result: DetectionServiceResult): DiscoveryRefreshSummary['lanes'] {
  const outcomes = result.outcomes;
  if (outcomes === undefined) return legacyLanes(result);
  return {
    readiness: sourceLane(outcomes.readiness),
    modelsDev: modelsDevLane(outcomes.modelsDev),
    cliModels: sourceLane(outcomes.cliModels),
  };
}

function isSuccessful(outcome: DiscoveryRefreshLaneSummary['outcome']): boolean {
  return outcome === 'fresh' || outcome === 'cached' || outcome === 'not-modified';
}

function isUninitialized(lanes: DiscoveryRefreshSummary['lanes']): boolean {
  return Object.values(lanes).every(
    (lane) => lane.outcome === 'not-run' && lane.reason === 'uninitialized',
  );
}

function refreshStatus(
  lanes: DiscoveryRefreshSummary['lanes'],
): Exclude<DiscoveryRefreshSummary['status'], 'superseded'> {
  const values = Object.values(lanes);
  const successful = values.filter((lane) => isSuccessful(lane.outcome)).length;
  if (successful === values.length) return 'fresh';
  if (successful > 0) return 'partial';
  if (values.some((lane) => lane.outcome === 'stale')) return 'stale';
  if (values.some((lane) => lane.outcome === 'failed')) return 'failed';
  return isUninitialized(lanes) ? 'uninitialized' : 'not-run';
}

export function summarizeDetectionRefresh(input: {
  result: DetectionServiceResult;
  published: boolean;
}): DiscoveryRefreshSummary {
  const lanes = refreshLanes(input.result);
  return {
    status: input.published ? refreshStatus(lanes) : 'superseded',
    published: input.published,
    lanes,
  };
}

export function uninitializedDetectionRefreshSummary(): DiscoveryRefreshSummary {
  const lanes: DiscoveryRefreshSummary['lanes'] = {
    readiness: { outcome: 'not-run', reason: 'uninitialized' },
    modelsDev: { outcome: 'not-run', reason: 'uninitialized' },
    cliModels: { outcome: 'not-run', reason: 'uninitialized' },
  };
  return { status: 'uninitialized', published: false, lanes };
}

function hasUntrustedDependencyInput(input: object): boolean {
  return (
    Object.hasOwn(input, 'deps') ||
    Object.hasOwn(input, 'contexts') ||
    Object.hasOwn(input, 'sourceContexts')
  );
}

/**
 * Compute only the safe opaque context labels for cache hydration. Publication
 * functions below independently construct their own dependency closures.
 */
export function detectionContextsForCurrentConfig(
  current: CurrentDetectionConfig,
): ResolvedDetectionSourceContexts {
  return createProductionDetectionDeps(current).sourceContexts;
}

export async function loadDetectionForCurrentConfig(
  input: Readonly<{
    service: DetectionService;
    publication: DetectionPublicationPort;
    current: CurrentDetectionConfig;
  }>,
): Promise<void> {
  if (hasUntrustedDependencyInput(input) || hasUntrustedDependencyInput(input.current)) return;
  const deps = createProductionDetectionDeps(input.current);
  const controller = new AbortController();
  const request = input.publication.beginRefresh({
    contexts: deps.sourceContexts,
    cancel: () => controller.abort(),
    service: input.service,
  });
  // Startup lanes are seconds apart; withholding the fast ones behind the CLI
  // probe lane is what leaves the model column on bundled fallbacks.
  await input.service.loadDetection({
    deps,
    projectDir: input.current.projectDir,
    signal: controller.signal,
    onLane: (lane) => {
      input.publication.publishLane({ lane, request });
    },
  });
}

/**
 * The shared detection is never a run's work, so a refresh runs outside any process scope: a run
 * whose reload of the config started it does not end its probes when the run stops.
 */
export function refreshDetectionForCurrentConfig(
  input: Readonly<{
    service: DetectionService;
    publication: DetectionPublicationPort;
    getCurrent: () => CurrentDetectionConfig | null;
  }>,
): Promise<DiscoveryRefreshSummary> {
  return runOutsideProcessScope(async () => {
    if (hasUntrustedDependencyInput(input)) return uninitializedDetectionRefreshSummary();
    const current = input.getCurrent();
    if (current === null || hasUntrustedDependencyInput(current)) {
      return uninitializedDetectionRefreshSummary();
    }

    const deps = createProductionDetectionDeps(current);
    const controller = new AbortController();
    const request = input.publication.beginRefresh({
      contexts: deps.sourceContexts,
      cancel: () => controller.abort(),
      service: input.service,
    });
    let accepted: boolean | undefined;
    const result = await input.service.refreshDetection({
      deps,
      projectDir: current.projectDir,
      signal: controller.signal,
      onLane: (lane) => {
        const published = input.publication.publishLane({ lane, request });
        accepted = (accepted ?? true) && published;
      },
    });
    const published = accepted ?? input.publication.publish({ result, request });
    return summarizeDetectionRefresh({ result, published });
  });
}
