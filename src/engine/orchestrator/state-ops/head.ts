import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { sessionDir, STATE_FILE } from '../../../core/paths.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { assertSessionDirConfined } from '../../../core/sessions/confinement.js';
import type { SessionRef } from '../../../core/types/session-ref.js';
import type { ConfigRevision } from '../../../lib/fs/atomic-write/types.js';
import { loadStateWithRevision } from '../../../core/state/persistence.js';
import { stateOpsError } from './errors.js';

export type StateHead = Readonly<{
  state: WorkflowState;
  revision: ConfigRevision;
  digest: string;
}>;

export function workflowStatePath(ref: SessionRef): string {
  assertSessionDirConfined(ref.projectDir, ref.sessionId);
  return join(realpathSync(sessionDir(ref.projectDir, ref.sessionId)), STATE_FILE);
}

export function readStateHead(ref: SessionRef): StateHead | null {
  const path = workflowStatePath(ref);
  if (!existsSync(path)) return null;

  const loaded = loadStateWithRevision(ref);
  if (loaded.kind !== 'loaded') {
    const cause = loaded.kind === 'invalid' ? loaded.cause : undefined;
    throw stateOpsError.notRead(
      ref.sessionId,
      cause ?? 'it could not be read, or its content is not valid',
    );
  }

  const { state, revision } = loaded;
  return { state, revision, digest: revision.rawSha256 };
}

export type WorkflowStateHead = StateHead;

export function readWorkflowStateHead(ref: SessionRef): WorkflowStateHead | null {
  return readStateHead(ref);
}

function mergeNativeDeliveryState(
  persisted: WorkflowState['messageQueue'][number],
  current: WorkflowState['messageQueue'][number],
): WorkflowState['messageQueue'][number]['nativeDeliveryState'] {
  if (persisted.deliveredViaNative || current.deliveredViaNative) return 'delivered';
  if (persisted.nativeDeliveryState === 'delivered' || current.nativeDeliveryState === 'delivered')
    return 'delivered';
  if (persisted.nativeDeliveryState === 'injecting' || current.nativeDeliveryState === 'injecting')
    return 'injecting';
  return 'pending';
}

export function mergeQueues(
  persisted: WorkflowState,
  current: WorkflowState,
): WorkflowState['messageQueue'] {
  // Only a shared revision proves an absent message is unsaved. An older queue
  // can contain messages a later writer cleared or delivered.
  if (persisted.stateRevision !== current.stateRevision) return persisted.messageQueue;
  const byId = new Map(persisted.messageQueue.map((message) => [message.id, message]));
  for (const message of current.messageQueue) {
    const persistedMessage = byId.get(message.id);
    byId.set(
      message.id,
      persistedMessage
        ? {
            ...persistedMessage,
            ...message,
            deliveredViaNative: persistedMessage.deliveredViaNative || message.deliveredViaNative,
            nativeDeliveryState: mergeNativeDeliveryState(persistedMessage, message),
            drainedAt: message.drainedAt ?? persistedMessage.drainedAt,
            reviewed:
              persistedMessage.reviewed === true
                ? true
                : (message.reviewed ?? persistedMessage.reviewed),
            deliveredTo:
              persistedMessage.deliveredTo === undefined && message.deliveredTo === undefined
                ? undefined
                : { ...persistedMessage.deliveredTo, ...message.deliveredTo },
          }
        : message,
    );
  }
  return [...byId.values()];
}

export function rebaseOnPersistedWorkflowState(
  ref: SessionRef,
  state: WorkflowState,
  options?: Readonly<{ keepUnsaved?: boolean | undefined }>,
): WorkflowState {
  return rebaseOnSavedState(readStateHead(ref)?.state, state, options);
}

/** `state` laid over the saved head `persisted`, as `rebaseOnPersistedWorkflowState` lays it. */
export function rebaseOnSavedState(
  persisted: WorkflowState | undefined,
  state: WorkflowState,
  options?: Readonly<{ keepUnsaved?: boolean | undefined }>,
): WorkflowState {
  if (persisted === undefined) return state;
  // Queue reads keep unsaved workflow fields their caller has not saved yet while the
  // caller and disk share a committed revision. Every other caller treats the persisted
  // head as truth: a rewind, recovery, or usage write that landed behind its back at the
  // same revision must not be erased by the caller's older in-memory copy.
  const current =
    options?.keepUnsaved === true &&
    (state.stateRevision ?? 0) > 0 &&
    state.stateRevision === persisted.stateRevision &&
    state.phase === persisted.phase
      ? state
      : persisted;
  return { ...current, messageQueue: mergeQueues(persisted, state) };
}
