import { configStore } from '../../stores/project/config.js';
import { eventsStore } from '../../stores/workflow/events/state.js';
import { getRunnerCommand } from '../../core/config/accessors/runner-config.js';
import type { CopyTarget } from '../../core/runtime/commands/types.js';
import { assertNever } from '../../utils/type-guards.js';

function lastAssistantMessage(): string | null {
  const { events } = eventsStore.get();
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event?.type === 'planner_text' && event.text.length > 0) return event.text;
  }
  return null;
}

// Resolves the canonical source value for a copy target — the raw, un-sanitized, un-truncated value
// the user is reviewing (never the redacted/strip-filtered display). Returns null when the target
// has no value available; callers report "Nothing to copy".
export function resolveCopyValue(target: CopyTarget): string | null {
  switch (target) {
    case 'message':
      return lastAssistantMessage();
    case 'command': {
      const config = configStore.get().config;
      return config ? (getRunnerCommand(config.planner) ?? null) : null;
    }
    default:
      return assertNever(target);
  }
}
