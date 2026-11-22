import { createStore, storeBase } from '../create.js';
import { clamp } from '../../utils/math.js';

export interface ConversationScrollMetrics {
  renderableCount: number;
  totalHeight: number;
  maxOffset: number;
  viewportHeight: number;
}

export function computeAnchoredScrollOffset({
  rawScrollOffset,
  heightAtScroll,
  totalDynamicHeight,
  maxOffset,
}: {
  rawScrollOffset: number;
  heightAtScroll: number;
  totalDynamicHeight: number;
  maxOffset: number;
}): number {
  const heightDelta =
    rawScrollOffset > 0 && heightAtScroll > 0 ? totalDynamicHeight - heightAtScroll : 0;
  return clamp(rawScrollOffset + heightDelta, 0, maxOffset);
}

interface ConversationScrollState {
  scrollOffset: number;
  expandedDiffs: Set<string>;
  expandedActivityBatches: Set<string>;
  renderableCountAtScroll: number;
  heightAtScroll: number;
}

const initial = (): ConversationScrollState => ({
  scrollOffset: 0,
  expandedDiffs: new Set(),
  expandedActivityBatches: new Set(),
  renderableCountAtScroll: 0,
  heightAtScroll: 0,
});

function clearAnchor<T extends { renderableCountAtScroll: number; heightAtScroll: number }>(
  s: T,
): T {
  return { ...s, renderableCountAtScroll: 0, heightAtScroll: 0 };
}

const store = createStore<ConversationScrollState>(initial);

type ScrollAnchorMetrics = Pick<
  ConversationScrollMetrics,
  'renderableCount' | 'totalHeight' | 'maxOffset'
>;

function scrollBy({ renderableCount, totalHeight, maxOffset }: ScrollAnchorMetrics, delta: number) {
  store.set((s) => {
    const visibleOffset = computeAnchoredScrollOffset({
      rawScrollOffset: s.scrollOffset,
      heightAtScroll: s.heightAtScroll,
      totalDynamicHeight: totalHeight,
      maxOffset,
    });
    const next = clamp(visibleOffset + delta, 0, maxOffset);
    if (next === 0) return clearAnchor({ ...s, scrollOffset: 0 });

    return {
      ...s,
      scrollOffset: next,
      heightAtScroll: totalHeight,
      renderableCountAtScroll: visibleOffset === 0 ? renderableCount : s.renderableCountAtScroll,
    };
  });
}

// Test escape hatch — see docs/STORES-AND-UI.md#test-escape-hatches. Do not use outside tests.
function __testReset(next?: Partial<ConversationScrollState>): void {
  store.set(next ? { ...initial(), ...next } : initial());
}

export const conversationScrollStore = {
  ...storeBase(store),
  __testReset,
  scrollUp: ({ step = 1, ...metrics }: ScrollAnchorMetrics & { step?: number }) =>
    scrollBy(metrics, Math.max(1, step)),
  scrollDown: ({ step = 1, ...metrics }: ScrollAnchorMetrics & { step?: number }) =>
    scrollBy(metrics, -Math.max(1, step)),
  scrollToBottom: (renderableCount: number) =>
    store.set((s) => ({
      ...clearAnchor({ ...s, scrollOffset: 0 }),
      renderableCountAtScroll: renderableCount,
    })),
  toggleDiff: (key: string) =>
    store.set((s) => {
      const next = new Set(s.expandedDiffs);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return { ...s, expandedDiffs: next };
    }),
  toggleActivityBatch: (key: string) =>
    store.set((s) => {
      const next = new Set(s.expandedActivityBatches);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return { ...s, expandedActivityBatches: next };
    }),
};
