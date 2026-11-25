import { isSeatIdentity } from '../../../../core/crew/seat-ids.js';
import {
  cliCanReadRouteCatalog,
  cliHasKnownInstallation,
  cliRouteReadinessFacts,
  cliSeatModel,
  cliSeatReadiness,
} from '../../../../core/readiness/cli-remediation.js';
import {
  automaticSwitchUsed,
  type SeatFallback,
  type FallbackBlock,
  fallbackBlockedReason,
  fallbackRunner,
} from '../../../../core/crew/fallback.js';
import { sameSeatCandidate, type CrewSeatId } from '../../../../core/crew/identity.js';
import { CREW_SEAT_ROLES, probedCliTools } from '../../../../core/crew/seats.js';
import type { SavedCatalog } from '../../../../core/discovery/catalog-read-merge.js';
import type {
  CliReadinessState,
  CliToolDetection,
} from '../../../../core/discovery/detection/tool.js';
import type { CliProviderAuth } from '../../../../core/discovery/detection/auth.js';
import { classifyHaltSignature } from '../../../../core/pipeline-spec/halts.js';
import {
  isCliToolId,
  PROVIDER_ORACLE_TOOL_IDS,
} from '../../../../core/runners/cli-tool/catalog.js';
import { type RouteAuthState, routeAuthState } from '../../../../core/runners/route-auth.js';
import { runnerRoleForActiveRole } from '../../../../core/runners/seat-roles.js';
import type { Config } from '../../../../core/schemas/config.js';
import type {
  RecoverySeatIdentity,
  SeatSwapCandidate,
} from '../../../../core/schemas/recovery/schemas.js';
import type { SeatSwitchRecord } from '../../../../core/schemas/workflow/seat.js';
import type { ReviewerConfig } from '../../../../core/schemas/runner/reviewer.js';
import { includes } from '../../../../utils/type-guards.js';
import { throwIfAborted } from '../../../../utils/abort.js';
import { loadRememberedCatalogs } from '../../../detection/cache/store.js';
import type { RememberedCliCatalog } from '../../../detection/cache/schema.js';
import { cliSeatDiscoveryContext } from '../../../detection/cli-context.js';
import { detectAvailableCliTools } from '../../../detection/detect.js';
import {
  savedRouteCatalog,
  routeReadsCatalog,
  freshRouteCatalog,
} from '../../../detection/route-catalog.js';
import { detectRunnerEvidence } from '../../../detection/runner-evidence/detect.js';
import { readCliToolReadiness } from '../../../detection/service/create.js';
import type { ModelCacheAccessor } from '../../../providers/model/runtime-snapshot.js';
import { findExternalCliTools } from '../../../runners/cli-executable/resolve.js';
import { automaticSeatSwitch, seatRouteRefusal } from '../builders/switch-offer.js';
import { readSeatOfRecord, resolveRecoverySeat } from './of-record.js';
import { seatCandidateOfRunner } from './switch/config.js';

type SeatRunner = Config['planner'] | Config['implementer'] | ReviewerConfig;

/** A CLI-hosted seat can name the tool it is leaving; an API or shell seat cannot. */
function currentSeatTool(runner: SeatRunner): string {
  return runner.kind === 'cli' ? runner.tool : '';
}

/** A credential listing the halt could not read; the route then reads as `unknown`. */
const UNREAD_PROVIDER_AUTH: CliProviderAuth = { kind: 'unreadable', reason: 'exit-failure' };

/**
 * A model refusal reads the list again in the halted seat's context. Other halts use the
 * remembered list with the current sign-in facts.
 */
async function haltRouteAuth(
  input: Readonly<{
    projectDir: string;
    seat: CrewSeatId;
    runner: SeatRunner;
    config: Config;
    refusal?: string | undefined;
    signal: AbortSignal | undefined;
  }>,
  remembered: readonly RememberedCliCatalog[],
  liveTools: readonly CliToolDetection[],
): Promise<RouteAuthState | undefined> {
  const { runner } = input;
  if (runner.kind !== 'cli') return undefined;
  const detection = liveTools.find((cli) => cli.tool === runner.tool);
  const model = cliSeatModel(
    { tool: runner.tool, selectedModel: detection?.selectedModel },
    runner.model,
  );
  if (model === undefined) return { kind: 'unchecked' };
  let providerAuth = detection?.evidence.providerAuth;
  let catalog: SavedCatalog | undefined = savedRouteCatalog(remembered, runner.tool, model);
  if (
    includes(PROVIDER_ORACLE_TOOL_IDS, runner.tool) &&
    classifyHaltSignature([input.refusal ?? '']) === 'missing-model'
  ) {
    try {
      const evidence = await detectRunnerEvidence({
        context: cliSeatDiscoveryContext({
          role: runnerRoleForActiveRole(CREW_SEAT_ROLES[input.seat]),
          runner,
          config: input.config,
        }),
        projectDir: input.projectDir,
        includeCatalog: true,
        catalogNamesProject: true,
        signal: input.signal,
      });
      providerAuth = evidence.providerAuth ?? UNREAD_PROVIDER_AUTH;
      catalog =
        evidence.catalog.kind === 'success' ? { models: evidence.catalog.value } : undefined;
    } catch (error) {
      if (input.signal?.aborted) throw error;
      providerAuth = UNREAD_PROVIDER_AUTH;
      catalog = undefined;
    }
  }
  return routeAuthState({ tool: runner.tool, model, providerAuth, catalog });
}

async function fallbackDecision(
  input: Readonly<{
    projectDir: string;
    seat: CrewSeatId;
    config: Config;
    fallback: SeatFallback;
    remembered: readonly RememberedCliCatalog[];
    live: CliToolDetection | undefined;
    refreshRoute: boolean;
    signal: AbortSignal | undefined;
  }>,
): Promise<FallbackBlock | undefined> {
  const { fallback, remembered, live } = input;
  const runner = fallbackRunner(fallback);
  const model =
    runner?.kind === 'cli'
      ? cliSeatModel({ tool: runner.tool, selectedModel: live?.selectedModel }, runner.model)
      : undefined;
  let catalog: SavedCatalog | undefined = savedRouteCatalog(remembered, fallback.tool, model);
  if (runner?.kind !== 'cli') return fallbackBlockedReason(fallback, live, catalog);
  const readiness = live === undefined ? undefined : cliRouteReadinessFacts(live);
  if (
    input.refreshRoute &&
    readiness !== undefined &&
    cliCanReadRouteCatalog(readiness.status) &&
    routeReadsCatalog(cliSeatReadiness(readiness, model, catalog).route)
  ) {
    catalog = await freshRouteCatalog(new Map(), runner.tool, () =>
      detectRunnerEvidence({
        context: cliSeatDiscoveryContext({
          role: runnerRoleForActiveRole(CREW_SEAT_ROLES[input.seat]),
          runner,
          config: input.config,
        }),
        projectDir: input.projectDir,
        includeCatalog: true,
        catalogNamesProject: true,
        signal: input.signal,
      }),
    );
  }
  return fallbackBlockedReason(fallback, live, catalog);
}

type SeatSwapInput = Readonly<{
  projectDir: string;
  seat: CrewSeatId;
  runner: SeatRunner;
  config: Config;
  modelCache: ModelCacheAccessor | undefined;
  signal: AbortSignal | undefined;
  implementerProfile?: string | undefined;
  refusal?: string | undefined;
}>;

type AutomaticSwap = Readonly<{
  seatSwitches: readonly SeatSwitchRecord[] | undefined;
  offerManual: boolean;
}>;

export function loadSeatSwapContext(input: SeatSwapInput): Promise<SeatSwapContext | undefined> {
  return readSeatSwapContext(input);
}

export function loadAutomaticSeatSwapContext(
  input: SeatSwapInput,
  seatSwitches: readonly SeatSwitchRecord[] | undefined,
): Promise<SeatSwapContext | undefined> {
  return readSeatSwapContext(input, { seatSwitches, offerManual: false });
}

export function loadSeatDownSwapContext(
  input: SeatSwapInput,
  seatSwitches: readonly SeatSwitchRecord[] | undefined,
): Promise<SeatSwapContext | undefined> {
  return readSeatSwapContext(input, { seatSwitches, offerManual: true });
}

async function readSeatSwapContext(
  input: SeatSwapInput,
  automatic?: AutomaticSwap,
): Promise<SeatSwapContext | undefined> {
  throwIfAborted(input.signal);
  const record = readSeatOfRecord(input);
  const fallback = record.kind === 'read' ? record.seat?.fallback : undefined;
  const configRevision = record.kind === 'read' ? record.configRevision : undefined;
  const fallbackReadFailed = record.kind === 'read-failed' ? true : undefined;
  const currentTool = currentSeatTool(input.runner);
  const missingModel = classifyHaltSignature([input.refusal ?? '']) === 'missing-model';
  const fallbackTool =
    fallback !== undefined && isCliToolId(fallback.tool) ? fallback.tool : undefined;
  const maySwitch =
    automatic !== undefined &&
    fallback !== undefined &&
    fallbackTool !== undefined &&
    configRevision !== undefined &&
    !automaticSwitchUsed(automatic.seatSwitches, input.seat) &&
    !isSeatIdentity({ tool: currentTool, model: input.runner.model }, fallback);
  if (!maySwitch && automatic?.offerManual === false) return undefined;

  const observed = readCliToolReadiness(input);
  const knownInstalled = new Set(
    observed?.tools.filter(cliHasKnownInstallation).map((tool) => tool.tool),
  );
  const [remembered, checked, onPath] = await Promise.all([
    loadRememberedCatalogs(input.projectDir),
    maySwitch
      ? detectAvailableCliTools({
          projectDir: input.projectDir,
          tools: [fallbackTool],
          signal: input.signal,
        })
      : [],
    automatic?.offerManual === false
      ? []
      : findExternalCliTools(
          input.projectDir,
          probedCliTools(input.config).filter(
            (tool) => tool !== currentTool && !knownInstalled.has(tool),
          ),
        ),
  ]);
  const fallbackRead = (maySwitch ? checked : observed?.tools)?.find(
    (tool) => tool.tool === fallbackTool,
  );
  const tools = [
    ...(observed?.tools ?? []).filter((tool) => !checked.some((row) => row.tool === tool.tool)),
    ...checked,
  ];
  const [routeAuth, blockedReason] = await Promise.all([
    haltRouteAuth(input, remembered, tools),
    fallback === undefined || (!maySwitch && onPath.some((tool) => tool === fallbackTool))
      ? undefined
      : fallbackDecision({
          ...input,
          fallback,
          remembered,
          live: fallbackRead,
          refreshRoute: maySwitch,
        }),
  ]);
  throwIfAborted(input.signal);
  const recordedSeat =
    record.kind === 'read' &&
    configRevision !== undefined &&
    fallback !== undefined &&
    blockedReason === undefined
      ? resolveRecoverySeat(record.config, input.seat, input.implementerProfile)
      : undefined;
  const detectedTools: DetectedSeatTool[] = tools.flatMap((cli) => {
    const catalog = remembered.find((saved) => saved.tool === cli.tool);
    const { state: seatState, toolState: state } = cliSeatReadiness(cli, undefined, catalog);
    if (state === 'unavailable' && !knownInstalled.has(cli.tool)) return [];
    const ready = seatState === 'ready';
    const age = checked.some((row) => row === cli) ? undefined : observed?.ageMs;
    return [
      {
        tool: cli.tool,
        ready,
        ...((state !== 'ready' || !ready) && { readinessState: state }),
        ...(age !== undefined && { readinessAgeMs: age }),
      },
    ];
  });
  const context = buildSeatSwapContext(input, {
    detectedTools: [
      ...detectedTools,
      ...onPath
        .filter((tool) => !detectedTools.some((row) => row.tool === tool))
        .map((tool) => ({ tool })),
    ],
    fallback,
    blockedReason,
    configRevision,
    fallbackReadFailed,
    recordedSeat,
    routeAuth,
  });
  if (
    automatic?.offerManual === false &&
    ((missingModel && seatRouteRefusal(context).kind !== 'signed-out') ||
      automaticSeatSwitch(context, automatic.seatSwitches) === undefined)
  )
    return undefined;
  return context;
}

function buildSeatSwapContext(
  input: SeatSwapInput,
  {
    detectedTools,
    fallback,
    blockedReason,
    configRevision,
    fallbackReadFailed,
    recordedSeat,
    routeAuth,
  }: Readonly<{
    detectedTools: readonly DetectedSeatTool[];
    fallback: SeatFallback | undefined;
    blockedReason: FallbackBlock | undefined;
    configRevision: string | undefined;
    fallbackReadFailed: true | undefined;
    recordedSeat: ReturnType<typeof resolveRecoverySeat>;
    routeAuth: RouteAuthState | undefined;
  }>,
): SeatSwapContext | undefined {
  const currentTool = currentSeatTool(input.runner);
  const fallbackDetection = detectedTools.find((tool) => tool.tool === fallback?.tool);
  if (fallback !== undefined && blockedReason === undefined && fallbackDetection !== undefined) {
    const { readinessState, ...detection } = fallbackDetection;
    detectedTools = [
      {
        ...detection,
        ...fallback,
        ...(detection.ready !== undefined && { ready: true }),
        ...(readinessState === 'unverified' && { readinessState }),
      },
      ...detectedTools.filter((tool) => tool.tool !== fallback.tool),
    ];
  }
  if (
    detectedTools.length === 0 &&
    fallback === undefined &&
    fallbackReadFailed === undefined &&
    routeAuth === undefined
  )
    return undefined;
  const from = seatCandidateOfRunner(input.runner);
  const recordedFrom =
    recordedSeat === undefined ? undefined : seatCandidateOfRunner(recordedSeat.runner);
  return {
    seat: input.seat,
    ...(input.modelCache !== undefined && { modelCache: input.modelCache }),
    currentTool,
    ...(input.runner.model !== undefined && { currentModel: input.runner.model }),
    from,
    detectedTools,
    ...(fallback !== undefined && { fallback }),
    ...(blockedReason !== undefined && { fallbackBlockedReason: blockedReason }),
    ...(fallbackReadFailed !== undefined && { fallbackReadFailed }),
    ...(configRevision !== undefined && { configRevision }),
    ...(recordedSeat !== undefined && { seatIdentity: recordedSeat.identity }),
    ...(recordedFrom !== undefined && !sameSeatCandidate(from, recordedFrom) && { recordedFrom }),
    ...(routeAuth !== undefined && { routeAuth }),
  };
}

type DetectedSeatTool = SeatSwapCandidate &
  Readonly<{
    /** Absent when only the executable name is known. */
    ready?: boolean | undefined;
    /** The readiness state used to label the offer. */
    readinessState?: CliReadinessState | undefined;
    readinessAgeMs?: number | undefined;
  }>;

/**
 * What a seat-down halt needs to offer a swap: which seat went down, the
 * identity it was on, the replacement tools found in discovery or on PATH,
 * and any reason that prevents an automatic switch to the declared fallback.
 */
export type SeatSwapContext = Readonly<{
  seat: CrewSeatId;
  currentTool: string;
  currentModel?: string | undefined;
  /** The seat the halted call ran on, as the offer records it. */
  from?: SeatSwapCandidate | undefined;
  /** The file's runner when it differs from the runner that halted. */
  recordedFrom?: SeatSwapCandidate | undefined;
  modelCache?: ModelCacheAccessor | undefined;
  detectedTools: readonly DetectedSeatTool[];
  fallback?: SeatSwapCandidate | undefined;
  fallbackBlockedReason?: FallbackBlock | undefined;
  fallbackReadFailed?: true | undefined;
  /**
   * The config document's hash as the halt read it. The automatic-switch intent
   * records it so the engine can refuse to move a seat whose config changed
   * underneath it.
   */
  configRevision?: string | undefined;
  seatIdentity?: RecoverySeatIdentity | undefined;
  /**
   * What the halted seat's model route means, from the tool's own credential
   * listing and model catalog, both read fresh on a model refusal.
   * It tells a route refusal that is a sign-out from a model the tool cannot
   * serve. Absent for a seat no CLI tool hosts.
   */
  routeAuth?: RouteAuthState | undefined;
}>;
