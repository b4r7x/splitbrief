import { type FallbackBlock, formatFallbackBlock } from '../crew/fallback.js';
import { CliReadinessStateSchema } from '../discovery/detection/tool.js';

// The saved detail also carries the blocker code for replays of a parked run.
const BLOCKED_FALLBACK = /^(fallback: .+ · automatic switch unavailable \()([a-z -]+)\)$/u;

export function formatFallbackRecoveryDetail(
  detail: string,
  formatBlock: (block: FallbackBlock) => string = formatFallbackBlock,
): string {
  return detail.replace(BLOCKED_FALLBACK, (line, prefix: string, reason: string) => {
    switch (reason) {
      case 'not installed':
        reason = 'unavailable';
        break;
      case 'needs sign-in':
        reason = 'route-sign-in';
        break;
    }
    if (reason === 'unchecked' || reason === 'route-sign-in' || reason === 'model-required') {
      return `${prefix}${formatBlock(reason)})`;
    }
    const state = CliReadinessStateSchema.safeParse(reason);
    if (!state.success || state.data === 'ready') return line;
    return `${prefix}${formatBlock(state.data)})`;
  });
}
