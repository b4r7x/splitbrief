import {
  detectionSourceContextKey,
  type DetectionSourceOutcome,
  type DetectionSourceRequest,
} from '../types.js';
import {
  failureOutcome,
  loadedOutcome,
  noRun,
  offlineOutcome,
  supersededOutcome,
} from './outcomes.js';
import { cloneSnapshot, freshSnapshot, withinTtl } from './snapshots.js';
import type { DetectionCoordinatorState, PendingRequest } from './types.js';

export function supersede(state: DetectionCoordinatorState, request: PendingRequest): void {
  request.superseded = true;
  request.controller.abort();
  if (state.activeBySource.get(request.source) === request)
    state.activeBySource.delete(request.source);
}

function requestCanPublish(state: DetectionCoordinatorState, request: PendingRequest): boolean {
  return (
    !request.cancelled &&
    !request.superseded &&
    state.activeContexts.get(request.source) === request.contextKey &&
    state.activeBySource.get(request.source) === request
  );
}

async function perform(
  state: DetectionCoordinatorState,
  request: PendingRequest,
  input: DetectionSourceRequest,
): Promise<DetectionSourceOutcome<object>> {
  try {
    const value = await input.load(request.controller.signal);
    if (!requestCanPublish(state, request)) return supersededOutcome(request);
    return loadedOutcome(state, request, input, value);
  } catch (cause) {
    if (!requestCanPublish(state, request)) return supersededOutcome(request);
    return failureOutcome(state, request, input, cause);
  }
}

function subscribe(
  state: DetectionCoordinatorState,
  request: PendingRequest,
  promise: Promise<DetectionSourceOutcome<object>>,
  signal: AbortSignal | undefined,
): Promise<DetectionSourceOutcome<object>> {
  request.subscribers += 1;
  if (signal === undefined) return promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      request.subscribers -= 1;
      if (request.subscribers === 0 && state.activeBySource.get(request.source) === request) {
        request.cancelled = true;
        state.activeBySource.delete(request.source);
        request.controller.abort();
      }
      resolve(
        noRun({ source: request.source, contextKey: request.contextKey, reason: 'cancelled' }),
      );
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    void promise.then(
      (outcome) => {
        signal.removeEventListener('abort', onAbort);
        resolve(outcome);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export function refreshSource(
  state: DetectionCoordinatorState,
  input: DetectionSourceRequest,
): Promise<DetectionSourceOutcome<object>> {
  if (state.stopped || input.signal?.aborted) {
    return Promise.resolve(
      noRun({ source: input.source, contextKey: input.contextKey, reason: 'cancelled' }),
    );
  }
  const scopeKey = detectionSourceContextKey({
    source: input.source,
    contextKey: input.contextKey,
  });
  const active = state.activeBySource.get(input.source);
  if (active !== undefined && active.contextKey !== input.contextKey) supersede(state, active);
  state.activeContexts.set(input.source, input.contextKey);

  const checkedAt = state.now();
  if (input.offline === true) {
    return Promise.resolve(
      offlineOutcome(state, {
        source: input.source,
        contextKey: input.contextKey,
        scopeKey,
        checkedAt,
      }),
    );
  }

  const pending = state.pendingByScope.get(scopeKey);
  if (
    pending !== undefined &&
    !pending.superseded &&
    state.activeBySource.get(input.source) === pending &&
    pending.promise !== undefined
  ) {
    return subscribe(state, pending, pending.promise, input.signal);
  }

  const previous = state.snapshots.get(scopeKey);
  if (
    input.mode === 'automatic' &&
    previous !== undefined &&
    freshSnapshot(previous) &&
    withinTtl({ snapshot: previous, now: checkedAt, ttlMs: input.ttlMs })
  ) {
    return Promise.resolve({
      kind: 'fresh',
      origin: 'snapshot',
      snapshot: cloneSnapshot(previous),
    });
  }

  const request: PendingRequest = {
    source: input.source,
    contextKey: input.contextKey,
    scopeKey,
    generation: state.nextGeneration + 1,
    requestId: state.nextRequestId + 1,
    controller: new AbortController(),
    subscribers: 0,
    cancelled: false,
    superseded: false,
    promise: undefined,
  };
  state.nextGeneration = request.generation;
  state.nextRequestId = request.requestId;
  state.activeBySource.set(input.source, request);
  state.pendingByScope.set(scopeKey, request);
  request.promise = perform(state, request, input).finally(() => {
    if (state.pendingByScope.get(scopeKey) === request) state.pendingByScope.delete(scopeKey);
    if (state.activeBySource.get(input.source) === request)
      state.activeBySource.delete(input.source);
  });
  return subscribe(state, request, request.promise, input.signal);
}

export function stopRefreshes(state: DetectionCoordinatorState): void {
  state.stopped = true;
  for (const [source, request] of state.activeBySource) {
    request.cancelled = true;
    request.controller.abort();
    state.activeBySource.delete(source);
  }
}
