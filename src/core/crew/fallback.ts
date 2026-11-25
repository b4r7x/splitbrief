import {
  cliSeatReadiness,
  type CliSeatReadinessState,
  formatPickerStatusLabel,
} from '../readiness/cli-remediation.js';
import { readActiveRunner } from '../config/accessors/active-runner.js';
import type { RunnerConfig } from '../config/accessors/runner-config.js';
import type { SavedCatalog, SavedCatalogOf } from '../discovery/catalog-read-merge.js';
import type { CliToolDetection } from '../discovery/detection/tool.js';
import { isCliToolId } from '../runners/cli-tool/catalog.js';
import { routeRefusal } from '../runners/route-auth.js';
import type { ActiveRunnerRole } from '../runners/seat-roles.js';
import type { Config } from '../schemas/config.js';
import type { SeatSwitchRecord } from '../schemas/workflow/seat.js';
import { SOFT_SEP } from '../separators.js';
import { formatSeatIdentity, type CrewSeatId, type SeatDisplayName } from './identity.js';
import { isSeatIdentity } from './seat-ids.js';
import { CREW_SEAT_ROLES, deriveCrewSeats, seatHasRunner } from './seats.js';

export type SeatFallback = NonNullable<RunnerConfig['fallback']>;

export type FallbackRowKey = `fallback:${CrewSeatId}`;

export type FallbackRow = Readonly<{
  id: CrewSeatId;
  /** The fallback the seat resolves to; undefined means none. */
  fallback?: SeatFallback | undefined;
  /** The fallback spelled like a seat (formatSeatIdentity of fallbackRunner). */
  identity?: string | undefined;
  /** REVIEW with no block of its own: it runs PLAN's fallback. */
  inherited: boolean;
  /** Why the halt cannot switch to this fallback automatically. */
  note?: string | undefined;
}>;

export const FALLBACK_NONE_WORDS = `none${SOFT_SEP}pause and ask`;

export function fallbackRowKey(row: FallbackRow): FallbackRowKey {
  return `fallback:${row.id}`;
}

export function seatFallback(config: Config, role: ActiveRunnerRole): SeatFallback | undefined {
  return readActiveRunner({ config, role }).fallback;
}

/** A seat moves to its declared fallback automatically at most once per run. */
export function automaticSwitchUsed(
  switches: readonly SeatSwitchRecord[] | undefined,
  seat: CrewSeatId,
): boolean {
  return (switches ?? []).some((record) => record.seat === seat && record.auto);
}

/**
 * A fallback is spelled like the seat it moves to, not like `<tool> · <model>`:
 * its axis word belongs to the identity, so a model-id channel's axis is peeled
 * off the id and stated once, the same as a configured seat.
 */
export function fallbackRunner(fallback: SeatFallback): RunnerConfig | undefined {
  if (!isCliToolId(fallback.tool)) return undefined;
  return {
    kind: 'cli',
    tool: fallback.tool,
    ...(fallback.model !== undefined && { model: fallback.model }),
    ...(fallback.effort !== undefined && { effort: fallback.effort }),
    ...(fallback.variant !== undefined && { variant: fallback.variant }),
  };
}

export type FallbackBlock = Exclude<CliSeatReadinessState, 'ready'> | 'unchecked' | 'route-sign-in';

export function formatFallbackBlock(state: FallbackBlock): string {
  return formatPickerStatusLabel({ state: state === 'route-sign-in' ? 'unauthenticated' : state });
}

/** Why a halt would not take the fallback. Unverified tools can still be tried. */
export function fallbackBlockedReason(
  fallback: SeatFallback,
  detection: CliToolDetection | undefined,
  catalog: SavedCatalog | null | undefined,
): FallbackBlock | undefined {
  if (detection === undefined) return 'unchecked';
  const { state, toolState, route } = cliSeatReadiness(detection, fallback.model, catalog);
  if (state === 'ready') return undefined;
  if (toolState === 'unverified')
    return routeRefusal(route).kind === 'signed-out' ? 'route-sign-in' : undefined;
  return state === 'unauthenticated' && toolState === 'ready' ? 'route-sign-in' : state;
}

export function deriveFallbackRows(
  input: Readonly<{
    config: Config;
    cliTools: readonly CliToolDetection[];
    /** Each CLI tool's own model listing, which tells a provider set up in the tool's config. */
    cliCatalog?: SavedCatalogOf | undefined;
    seatDisplayName?: SeatDisplayName | undefined;
  }>,
): readonly FallbackRow[] {
  return deriveCrewSeats({ config: input.config })
    .filter(seatHasRunner)
    .map((seat) => {
      const fallback = seatFallback(input.config, CREW_SEAT_ROLES[seat.id]);
      const inherited = seat.id === 'review' && seat.source === 'planner';
      if (fallback === undefined) return { id: seat.id, inherited };
      const runner = fallbackRunner(fallback);
      const identity =
        runner === undefined
          ? undefined
          : formatSeatIdentity({
              seat: runner,
              displayName: input.seatDisplayName?.(runner, CREW_SEAT_ROLES[seat.id]),
            });
      let note: string | undefined;
      if (
        isSeatIdentity(
          { tool: seat.runner.kind === 'cli' ? seat.runner.tool : '', model: seat.runner.model },
          fallback,
        )
      ) {
        note = 'same as the seat';
      } else {
        const detection = input.cliTools.find((candidate) => candidate.tool === fallback.tool);
        const block = fallbackBlockedReason(
          fallback,
          detection,
          detection === undefined ? undefined : input.cliCatalog?.(detection.tool),
        );
        if (block !== undefined) note = formatFallbackBlock(block);
      }
      return {
        id: seat.id,
        fallback,
        inherited,
        ...(identity !== undefined && { identity }),
        ...(note !== undefined && { note }),
      };
    });
}
