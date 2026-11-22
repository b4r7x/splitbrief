import type { HookEvent, HookEntry, HookOutcome, HooksConfig } from '../../core/schemas/hooks.js';
import type { Phase } from '../../core/schemas/enums.js';
import type { EngineEvent, EventBus, EventSink } from '../events/types.js';
import { eventPhase } from '../../core/phases/of-event.js';
import { hookTrustRefusal, runTrustedHook } from './dispatch.js';
import type { HookContext } from './types.js';
import { toErrorMessage } from '../../utils/format/errors.js';
import { isAbortError } from '../../utils/abort.js';

export function createHookSink(
  hooks: HooksConfig,
  getCtx: () => HookContext,
  bus: EventBus,
  runFailureHook?: (run: () => Promise<void>) => void,
): EventSink {
  return (event) => {
    const hookEvent = eventToHookKey(event);
    if (!hookEvent) return;
    const entries = hooks[hookEvent] ?? [];
    if (entries.length === 0) return;
    const ctx = getCtx();
    const run = () =>
      runEntriesAndReport({ hooks, entries, hookEvent, event, ctx, bus }).catch((err: unknown) =>
        publishHookWarning(hookEvent, getEventPhase(event), bus, `crashed: ${toErrorMessage(err)}`),
      );
    if (runFailureHook !== undefined && (hookEvent === 'on_halt' || hookEvent === 'on_error')) {
      runFailureHook(run);
    } else {
      void run();
    }
  };
}

async function runAndReport(
  label: string,
  phase: Phase,
  bus: EventBus,
  fn: () => Promise<HookOutcome>,
): Promise<void> {
  try {
    const outcome = await fn();
    if (outcome.kind === 'crash') {
      bus.publish({
        type: 'warning',
        ts: Date.now(),
        phase,
        message: `${label} crashed: ${outcome.message}`,
      });
    } else if (outcome.kind === 'warn' && outcome.message) {
      bus.publish({
        type: 'warning',
        ts: Date.now(),
        phase,
        message: `${label} ${outcome.message}`,
      });
    } else if (outcome.kind === 'deny') {
      bus.publish({
        type: 'warning',
        ts: Date.now(),
        phase,
        message: `${label} denied (post-hook deny is informational only): ${outcome.message ?? ''}`,
      });
    }
  } catch (err) {
    if (isAbortError(err)) return;
    bus.publish({
      type: 'warning',
      ts: Date.now(),
      phase,
      message: `${label} crashed: ${toErrorMessage(err)}`,
    });
  }
}

async function runEntriesAndReport(opts: {
  hooks: HooksConfig;
  entries: HookEntry[];
  hookEvent: HookEvent;
  event: EngineEvent;
  ctx: HookContext;
  bus: EventBus;
}): Promise<void> {
  const { hooks, entries, hookEvent, event, ctx, bus } = opts;
  const phase = getEventPhase(event);
  const initialTrustRefusal = hookTrustRefusal(ctx.projectDir, hooks);
  if (initialTrustRefusal) {
    publishHookWarning(hookEvent, phase, bus, initialTrustRefusal);
    return;
  }
  for (const entry of entries) {
    const label = entry.name ?? entry.command;
    await runAndReport(`[hook ${hookEvent} ${label}]`, phase, bus, () =>
      runTrustedHook(entry, event, ctx, hooks),
    );
  }
}

function publishHookWarning(
  hookEvent: HookEvent,
  phase: Phase,
  bus: EventBus,
  message: string,
): void {
  bus.publish({
    type: 'warning',
    ts: Date.now(),
    phase,
    message: `[hook ${hookEvent}] ${message}`,
  });
}

function getEventPhase(event: EngineEvent): Phase {
  return eventPhase(event) ?? 'implementing';
}

function eventToHookKey(e: EngineEvent): HookEvent | null {
  switch (e.type) {
    case 'task_completed':
      return 'post_task';
    case 'checks_run':
      return 'post_validation';
    case 'recovery_prompted':
      return 'on_halt';
    case 'workflow_complete':
      return 'on_complete';
    case 'error':
      return 'on_error';
    default:
      return null;
  }
}
