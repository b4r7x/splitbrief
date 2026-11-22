import type { SessionRef } from '../../src/core/types/session-ref.js';
import {
  WorkflowStateSchema,
  WORKFLOW_STATE_VERSION,
} from '../../src/core/schemas/workflow/state.js';
import { assertSessionDirConfined } from '../../src/core/sessions/confinement.js';
import { sessionRelativePath } from '../../src/core/sessions/ownership-marker.js';
import { readRawState, serializedState, statePath } from '../../src/core/state/file.js';
import {
  LEGACY_STATE_VERSION,
  legacyWorkflowStateSchema,
} from '../../src/core/state/migration/legacy-state.js';
import { confinedAtomicWriteFileSync } from '../../src/lib/fs/atomic-write/write-sync.js';
import { confinedEnsureDir } from '../../src/lib/fs/confined.js';
import { SECURE_FILE_MODE } from '../../src/lib/fs/secure.js';
import type { QueuedMessage } from '../../src/core/schemas/workflow/queue.js';
import type { WorkflowState } from '../../src/core/schemas/workflow/state.js';
import { ensureSessionDir } from '../../src/core/sessions/spec-files.js';
import { createInitialState } from '../../src/core/state/machine.js';
import { plainUserMessage } from '../../src/core/types/user-input.js';
import { createTempDir } from './temp-dir.js';

export function setupProject(): { projectDir: string; sessionId: string } {
  const projectDir = createTempDir('state-ops-test');
  const sessionId = 'sess-state-ops';
  ensureSessionDir(projectDir, sessionId);
  return { projectDir, sessionId };
}

export function makeState(overrides?: Partial<WorkflowState>): WorkflowState {
  return { ...createInitialState('test'), phase: 'implementing', ...overrides };
}

export function makeQueuedMessage(): QueuedMessage {
  return {
    id: 'msg-one',
    ...plainUserMessage('queued while planner was running'),
    queuedAt: '2026-05-27T04:00:00.000Z',
    phase: 'researching',
    deliveredViaNative: false,
    nativeDeliveryState: 'pending',
  };
}

export function saveState(ref: SessionRef, state: WorkflowState): void {
  assertSessionDirConfined(ref.projectDir, ref.sessionId);
  const parsed =
    state.stateVersion === WORKFLOW_STATE_VERSION
      ? WorkflowStateSchema.safeParse(state)
      : state.stateVersion === LEGACY_STATE_VERSION
        ? legacyWorkflowStateSchema.safeParse(state)
        : null;
  if (!parsed?.success) return;

  const current = readRawState(ref);
  if (current.kind === 'malformed' && current.revision === undefined) return;
  const expectedRevision =
    current.kind === 'present'
      ? current.raw.revision
      : current.kind === 'malformed'
        ? (current.revision ?? null)
        : null;

  confinedEnsureDir(ref.projectDir, sessionRelativePath(ref.sessionId));
  const filePath = statePath(ref);
  confinedAtomicWriteFileSync(filePath, serializedState(parsed.data), {
    expectedRevision,
    mode: SECURE_FILE_MODE,
  });
}
