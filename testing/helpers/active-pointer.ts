import { validateSessionId } from '../../src/core/paths.js';
import {
  activeMutationConflict,
  mutateActiveLocked,
  withSessionMutationLock,
  type ActiveMutationOptions,
} from '../../src/core/sessions/active-pointer.js';
import type { SessionRef } from '../../src/core/types/session-ref.js';

export function writeActive(ref: SessionRef, options: ActiveMutationOptions = {}): void {
  const { projectDir, sessionId } = ref;
  validateSessionId(sessionId);
  withSessionMutationLock(projectDir, () =>
    mutateActiveLocked(
      projectDir,
      (current) => {
        if (current?.kind === 'v1') throw activeMutationConflict(projectDir);
        return { kind: 'write', bytes: `${sessionId}\n` };
      },
      options,
    ),
  );
}

export function clearActive(ref: SessionRef, options: ActiveMutationOptions = {}): boolean {
  const { projectDir, sessionId } = ref;
  validateSessionId(sessionId);
  return withSessionMutationLock(projectDir, () =>
    mutateActiveLocked(
      projectDir,
      (current) =>
        current?.kind === 'legacy' && current.sessionId === sessionId ? { kind: 'clear' } : null,
      options,
    ),
  );
}
