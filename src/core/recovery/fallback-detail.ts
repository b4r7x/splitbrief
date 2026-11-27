import { type FallbackBlock, formatFallbackBlock } from '../crew/fallback.js';
import { CliReadinessStateSchema } from '../discovery/detection/tool.js';

// The saved detail also carries the blocker code for replays of a parked run.
const BLOCKED_FALLBACK = /^(fallback: .+ · )automatic switch unavailable \(([a-z -]+)\)$/u;

/** The saved blocked-fallback row, with `formatBlocked` giving the text after its identity. */
export function formatFallbackRecoveryDetail(
  detail: string,
  formatBlocked: (block: FallbackBlock) => string = (block) =>
    `automatic switch blocked (${formatFallbackBlock(block)})`,
): string {
  return detail.replace(BLOCKED_FALLBACK, (line, fallback: string, reason: string) => {
    switch (reason) {
      case 'not installed':
        reason = 'unavailable';
        break;
      case 'needs sign-in':
        reason = 'route-sign-in';
        break;
    }
    if (reason === 'unchecked' || reason === 'route-sign-in' || reason === 'model-required') {
      return `${fallback}${formatBlocked(reason)}`;
    }
    const state = CliReadinessStateSchema.safeParse(reason);
    if (!state.success || state.data === 'ready') return line;
    return `${fallback}${formatBlocked(state.data)}`;
  });
}
