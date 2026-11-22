import type { EngineEvent } from '../../../../engine/events/types.js';
import type { ConversationRowBlock } from '../types.js';
import type { RunnerModelReport } from '../transcript-walk/types.js';

export interface EventBlockCacheKey {
  width: number;
  viewportRows: number;
  expanded: boolean;
  keyPrefix: string;
  dedupTitle: string | undefined;
  settled: boolean;
}

interface ActivityBatchCacheKey {
  modelReport?: RunnerModelReport | undefined;
  switched?: string | undefined;
  batchKey: string;
  events: readonly EngineEvent[];
  width: number;
  expanded: boolean;
  settled: boolean;
}

interface CacheEntry<Key> {
  key: Key;
  block: ConversationRowBlock | null;
}

// Object identity is the change signal: mergeEvent (src/stores/workflow/events/merge.ts) re-allocates
// every changed event and the events array, so a changed event misses here by identity and an
// evicted event's entry is GC'd with it.
let eventBlocks = new WeakMap<EngineEvent, CacheEntry<EventBlockCacheKey>>();
const activityBatchBlocks = new Map<string, CacheEntry<ActivityBatchCacheKey>>();

export function getCachedEventRowBlock(
  event: EngineEvent,
  key: EventBlockCacheKey,
): ConversationRowBlock | null | undefined {
  // Headers read the async model catalog; generate hints read the current stream.
  if (event.type === 'task_started' || event.type === 'implementer_generate_running') {
    return undefined;
  }
  const entry = eventBlocks.get(event);
  if (entry === undefined || !sameEventKey(entry.key, key)) return undefined;
  return entry.block;
}

export function rememberEventRowBlock(
  event: EngineEvent,
  key: EventBlockCacheKey,
  block: ConversationRowBlock | null,
): void {
  if (event.type === 'task_started' || event.type === 'implementer_generate_running') return;
  eventBlocks.set(event, { key, block });
}

export function getCachedActivityBatchBlock(
  key: ActivityBatchCacheKey,
): ConversationRowBlock | null | undefined {
  const entry = activityBatchBlocks.get(key.batchKey);
  if (entry === undefined || !sameBatchKey(entry.key, key)) return undefined;
  return entry.block;
}

export function rememberActivityBatchBlock(
  key: ActivityBatchCacheKey,
  block: ConversationRowBlock | null,
): void {
  activityBatchBlocks.set(key.batchKey, { key, block });
}

export function pruneActivityBatchBlocks(liveBatches: ReadonlySet<string>): void {
  for (const batchKey of activityBatchBlocks.keys()) {
    if (!liveBatches.has(batchKey)) activityBatchBlocks.delete(batchKey);
  }
}

export function resetEventBlockCache(): void {
  eventBlocks = new WeakMap();
  activityBatchBlocks.clear();
}

function sameEventKey(a: EventBlockCacheKey, b: EventBlockCacheKey): boolean {
  return (
    a.width === b.width &&
    a.viewportRows === b.viewportRows &&
    a.expanded === b.expanded &&
    a.keyPrefix === b.keyPrefix &&
    a.dedupTitle === b.dedupTitle &&
    a.settled === b.settled
  );
}

function sameBatchKey(a: ActivityBatchCacheKey, b: ActivityBatchCacheKey): boolean {
  return (
    a.switched === b.switched &&
    a.modelReport === b.modelReport &&
    a.events.length === b.events.length &&
    a.events.every((event, index) => event === b.events[index]) &&
    a.width === b.width &&
    a.expanded === b.expanded &&
    a.settled === b.settled
  );
}
