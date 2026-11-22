import { isSeatIdentity } from '../../../../core/crew/seat-ids.js';
import { cliDetectionState } from '../../../../core/readiness/cli-remediation.js';
import {
  automaticSwitchUsed,
  type SeatFallback,
  fallbackBlockedReason,
  fallbackRunner,
} from '../../../../core/crew/fallback.js';
import type { CrewSeatId } from '../../../../core/crew/identity.js';
import { CREW_SEAT_ROLES, probedCliTools } from '../../../../core/crew/seats.js';
import type { SavedCatalog } from '../../../../core/discovery/catalog-read-merge.js';
import type { CliToolDetection } from '../../../../core/discovery/detection/tool.js';
import type { CliProviderAuth } from '../../../../core/discovery/detection/auth.js';
import { classifyHaltSignature } from '../../../../core/pipeline-spec/halts.js';
import { resolveCliModel } from '../../../../core/providers/automatic-model.js';
import {
  isCliToolId,
  PROVIDER_ORACLE_TOOL_IDS,
} from '../../../../core/runners/cli-tool/catalog.js';
import type { CliToolId } from '../../../../core/runners/cli-tool/types.js';
import { type RouteAuthState, routeAuthState } from '../../../../core/runners/route-auth.js';
import { runnerRoleForActiveRole } from '../../../../core/runners/seat-roles.js';
import type { Config } from '../../../../core/schemas/config.js';
import type { SeatSwapCandidate } from '../../../../core/schemas/recovery/schemas.js';
import type { SeatSwitchRecord } from '../../../../core/schemas/workflow/seat.js';
import type { ReviewerConfig } from '../../../../core/schemas/runner/reviewer.js';
import { includes } from '../../../../utils/type-guards.js';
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
import type { ModelCacheAccessor } from '../../../providers/model/runtime-snapshot.js';
import { automaticSeatSwitch, seatRouteRefusal } from '../builders/switch-offer.js';
import { readSeatOfRecord } from './of-record.js';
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
  if (runner.model === undefined) return { kind: 'unchecked' };
  let providerAuth = liveTools.find((cli) => cli.tool === runner.tool)?.evidence.providerAuth;
  let catalog: SavedCatalog | undefined = savedRouteCatalog(remembered, runner.tool, runner.model);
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
  return routeAuthState({ tool: runner.tool, model: runner.model, providerAuth, catalog });
}

async function fallbackDecision(
  input: Readonly<{
    projectDir: string;
    seat: CrewSeatId;
    config: Config;
    fallback: SeatFallback;
    remembered: readonly RememberedCliCatalog[];
    live: CliToolDetection | undefined;
    signal: AbortSignal | undefined;
  }>,
): Promise<string | undefined> {
  const { fallback, remembered, live } = input;
  const runner = fallbackRunner(fallback);
  const model = resolveCliModel(fallback.model, fallback.tool);
  let catalog: SavedCatalog | undefined = savedRouteCatalog(remembered, fallback.tool, model);
  if (runner?.kind !== 'cli') return fallbackBlockedReason(fallback, live, catalog);
  const state = live === undefined ? undefined : cliDetectionState(live);
  if (
    (state === 'ready' || state === 'unauthenticated') &&
    routeReadsCatalog(
      routeAuthState({
        tool: runner.tool,
        model,
        providerAuth: live?.evidence.providerAuth,
        catalog,
      }),
    )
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

  const detect = (tools: readonly CliToolId[]) =>
    detectAvailableCliTools({ projectDir: input.projectDir, tools, signal: input.signal });
  const rememberedRead = loadRememberedCatalogs(input.projectDir);
  const decide = (
    remembered: readonly RememberedCliCatalog[],
    live: CliToolDetection | undefined,
  ) =>
    fallback === undefined ? undefined : fallbackDecision({ ...input, fallback, remembered, live });
  const withRecord = (
    tools: readonly CliToolDetection[],
    blockedReason: string | undefined,
    routeAuth: RouteAuthState | undefined,
  ) =>
    buildSeatSwapContext(input, {
      tools,
      fallback,
      blockedReason,
      configRevision,
      fallbackReadFailed,
      routeAuth,
    });

  let checked: { tools: CliToolDetection[]; blockedReason: string | undefined } | undefined;
  let freshRoute: RouteAuthState | undefined;
  if (maySwitch) {
    const [remembered, tools] = await Promise.all([rememberedRead, detect([fallbackTool])]);
    const blockedReason = await decide(
      remembered,
      tools.find((tool) => tool.tool === fallbackTool),
    );
    checked = { tools, blockedReason };
    freshRoute = missingModel ? await haltRouteAuth(input, remembered, tools) : undefined;
    const targeted = withRecord(tools, blockedReason, freshRoute);
    if (
      (!missingModel || seatRouteRefusal(targeted).kind === 'signed-out') &&
      automaticSeatSwitch(targeted, automatic.seatSwitches) !== undefined
    )
      return targeted;
  }
  if (automatic?.offerManual === false) return undefined;

  const offerTools = [...probedCliTools(input.config)];
  if (fallback !== undefined && isCliToolId(fallback.tool) && !offerTools.includes(fallback.tool)) {
    offerTools.push(fallback.tool);
  }
  const [remembered, otherTools] = await Promise.all([
    rememberedRead,
    detect(
      checked === undefined ? offerTools : offerTools.filter((tool) => tool !== fallback?.tool),
    ),
  ]);
  const tools = [...(checked?.tools ?? []), ...otherTools];
  const routeAuth = freshRoute ?? (await haltRouteAuth(input, remembered, tools));
  const blockedReason =
    checked === undefined
      ? await decide(
          remembered,
          tools.find((tool) => tool.tool === fallback?.tool),
        )
      : checked.blockedReason;
  return withRecord(tools, blockedReason, routeAuth);
}

function buildSeatSwapContext(
  input: SeatSwapInput,
  {
    tools,
    fallback,
    blockedReason,
    configRevision,
    fallbackReadFailed,
    routeAuth,
  }: Readonly<{
    tools: readonly CliToolDetection[];
    fallback: SeatFallback | undefined;
    blockedReason: string | undefined;
    configRevision: string | undefined;
    fallbackReadFailed: true | undefined;
    routeAuth: RouteAuthState | undefined;
  }>,
): SeatSwapContext | undefined {
  const currentTool = currentSeatTool(input.runner);
  let detectedTools: DetectedSeatTool[] = tools.flatMap((cli) => {
    const state = cliDetectionState(cli);
    return state === 'unavailable' ? [] : [{ tool: cli.tool, ready: state === 'ready' }];
  });
  if (fallback !== undefined && blockedReason === undefined) {
    detectedTools = [
      {
        tool: fallback.tool,
        ...(fallback.model !== undefined && { model: fallback.model }),
        ...(fallback.effort !== undefined && { effort: fallback.effort }),
        ...(fallback.variant !== undefined && { variant: fallback.variant }),
        ready: true,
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
  return {
    seat: input.seat,
    ...(input.modelCache !== undefined && { modelCache: input.modelCache }),
    currentTool,
    ...(input.runner.model !== undefined && { currentModel: input.runner.model }),
    from: seatCandidateOfRunner(input.runner),
    detectedTools,
    ...(fallback !== undefined && { fallback }),
    ...(blockedReason !== undefined && { fallbackBlockedReason: blockedReason }),
    ...(fallbackReadFailed !== undefined && { fallbackReadFailed }),
    ...(configRevision !== undefined && { configRevision }),
    ...(routeAuth !== undefined && { routeAuth }),
  };
}

/**
 * One row of the discovery snapshot as the recovery context carries it: a tool
 * the machine detected for this seat, whether that detection came back ready to
 * run, and the model, effort and variant when the row is the seat's declared
 * fallback rather than a bare detection.
 */
export type DetectedSeatTool = Readonly<{
  tool: string;
  model?: string | undefined;
  effort?: SeatSwapCandidate['effort'];
  variant?: string | undefined;
  ready: boolean;
}>;

/**
 * What a seat-down halt needs to offer a swap: which seat went down, the
 * identity it was on, the detection snapshot to pick a replacement from, and —
 * when the seat declared a fallback the last readiness pass cannot run — why
 * that fallback is not offered. A declared fallback the snapshot saw ready or
 * unverified leads `detectedTools`, so the offer lists it first.
 */
export type SeatSwapContext = Readonly<{
  seat: CrewSeatId;
  currentTool: string;
  currentModel?: string | undefined;
  /** The seat the halted call ran on, as the offer records it. */
  from?: SeatSwapCandidate | undefined;
  modelCache?: ModelCacheAccessor | undefined;
  detectedTools: readonly DetectedSeatTool[];
  fallback?: SeatSwapCandidate | undefined;
  fallbackBlockedReason?: string | undefined;
  fallbackReadFailed?: true | undefined;
  /**
   * The config document's hash as the halt read it. The automatic-switch intent
   * records it so the engine can refuse to move a seat whose config changed
   * underneath it.
   */
  configRevision?: string | undefined;
  /**
   * What the halted seat's model route means, from the tool's own credential
   * listing and model catalog, both read fresh on a model refusal.
   * It tells a route refusal that is a sign-out from a model the tool cannot
   * serve. Absent for a seat no CLI tool hosts.
   */
  routeAuth?: RouteAuthState | undefined;
}>;
