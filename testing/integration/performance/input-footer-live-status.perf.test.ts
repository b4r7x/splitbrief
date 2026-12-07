import { describe, expect, it } from 'vitest';
import type { Phase } from '../../../src/core/schemas/enums.js';
import type { EngineEventOf } from '../../../src/engine/events/types.js';
import { deriveLiveStatus } from '../../../src/features/workflow/display/live-activity.js';
import { addEvent } from '../../../src/stores/workflow/actions/event.js';
import { resetWorkflow } from '../../../src/stores/workflow/actions/reset.js';
import { lifecycleStore } from '../../../src/stores/workflow/lifecycle/state.js';
import type { LifecycleState } from '../../../src/stores/workflow/lifecycle/types.js';
import { runViewStore } from '../../../src/stores/workflow/run-view.js';
import type { RunView } from '../../../src/core/run-view/reduce.js';

const PHASE_SEQUENCE: readonly Phase[] = [
  'researching',
  'specifying',
  'planning',
  'reviewing-plan',
  'implementing',
];

function forceGc(): void {
  globalThis.gc?.();
}

function plannerText(ts: number, phase: Phase): EngineEventOf<'planner_text'> {
  return {
    type: 'planner_text',
    ts,
    phase,
    text: `planner update ${ts}`,
  };
}

// Ingests a whole workflow through the store dispatcher so phaseFirstSeen is derived exactly the
// way the footer sees it. The resulting map is O(#phases) regardless of eventCount.
function storesAfterWorkflow(eventCount: number): { lifecycle: LifecycleState; view: RunView } {
  resetWorkflow();
  addEvent({ type: 'workflow_started', ts: 1, phase: 'researching', feature: 'live status perf' });
  const perPhase = Math.ceil(eventCount / PHASE_SEQUENCE.length);
  for (let index = 0; index < eventCount; index += 1) {
    const phase = PHASE_SEQUENCE[Math.floor(index / perPhase)] ?? 'implementing';
    addEvent(plannerText(index + 2, phase));
  }
  return { lifecycle: lifecycleStore.get(), view: runViewStore.get() };
}

// Derivation loops finish in microseconds, where a single sample is at the mercy of GC and
// scheduler jitter; the ratio assertion compares the best of five samples instead.
function derivationLoopMs({
  lifecycle: state,
  view,
}: {
  lifecycle: LifecycleState;
  view: RunView;
}): number {
  const input = {
    phase: view.phase,
    briefCut: view.briefCut,
    awaitsConsult: view.awaitsConsult,
    status: state.status,
    cancelled: state.cancelled,
    startedAt: state.startedAt,
    phaseFirstSeen: view.phaseFirstSeen,
    waitedMs: state.waitedMs ?? {},
    resumedAt: state.resumedAt ?? null,
    reviewerLabel: null,
    reviewNone: view.reviewNone,
    plannerCall: state.plannerCall ?? null,
    plannerCallStartedTs: state.plannerCallStartedTs ?? null,
    suiteStage: null,
    briefClock: state.briefClock ?? null,
    now: Date.now(),
  };
  let live = 0;
  const derivations = (): void => {
    for (let index = 0; index < 1_000; index += 1) {
      if (deriveLiveStatus(input) !== null) live += 1;
    }
  };
  derivations();
  let best = Number.POSITIVE_INFINITY;
  for (let rep = 0; rep < 5; rep += 1) {
    forceGc();
    const startedAt = performance.now();
    derivations();
    best = Math.min(best, performance.now() - startedAt);
  }
  expect(live).toBe(6_000);
  return best;
}

describe.skipIf(process.env.SPLITBRIEF_PERF !== '1')('input footer live status perf', () => {
  it('derives live status per tick in time independent of event count', () => {
    const small = storesAfterWorkflow(1_000);
    const large = storesAfterWorkflow(10_000);
    expect(Object.keys(small.view.phaseFirstSeen).length).toBe(PHASE_SEQUENCE.length);
    expect(Object.keys(large.view.phaseFirstSeen).length).toBe(PHASE_SEQUENCE.length);

    const smallMs = derivationLoopMs(small);
    const largeMs = derivationLoopMs(large);

    expect(smallMs).toBeLessThanOrEqual(10);
    expect(largeMs).toBeLessThanOrEqual(10);
    expect(largeMs).toBeLessThanOrEqual(smallMs * 2);
  });
});
