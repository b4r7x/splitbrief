import { publication } from '../../utils/display-text/publication.js';
import { existsSync } from 'node:fs';
import { sessionDir } from '../../core/paths.js';
import { deriveRunStatus } from '../../core/sessions/run/status.js';
import type { WorkflowState } from '../../core/schemas/workflow/state.js';
import type { SessionRef } from '../../core/types/session-ref.js';
import { publicSessionReference } from '../../core/sessions/public-reference.js';
import {
  applyCommand,
  continueRunCommand,
  type HeadlessFlag,
} from '../../core/recovery/resume-command.js';
import { cliError } from '../errors.js';
import { readActive } from '../../core/sessions/active-pointer.js';
import { listSessions } from '../../core/sessions/io.js';
import { readRunRecord } from '../../core/sessions/run/record-io.js';
import type { RunRecord } from '../../core/sessions/run/record.js';
import { resolveSessionAlias } from './aliases.js';

function isOpenDefault(record: RunRecord): boolean {
  return record.hydration.kind === 'loaded' && record.status.kind !== 'closed';
}

export async function resolveTargetRun({
  sessionInput,
  projectDir,
  checkLiveness,
  defaultSelection = 'saved-run',
  reviewNone = false,
}: {
  sessionInput?: string | undefined;
  projectDir: string;
  checkLiveness?: Parameters<typeof readRunRecord>[2];
  defaultSelection?: 'saved-run' | 'active-pointer';
  reviewNone?: boolean;
}): Promise<RunRecord | null> {
  const read = (sessionId: string) =>
    readRunRecord({ projectDir, sessionId }, reviewNone, checkLiveness);
  const selected = await resolveSessionAlias(sessionInput, projectDir);
  if (selected !== undefined) {
    assertSessionExists(projectDir, selected);
    return read(selected);
  }

  const active = readActive(projectDir);
  const current = active === null ? null : read(active);
  if (defaultSelection === 'active-pointer' || (current !== null && isOpenDefault(current))) {
    return current;
  }

  for (const run of listSessions(projectDir)) {
    if (run.status !== 'open' || run.id === active) continue;
    const candidate = read(run.id);
    if (isOpenDefault(candidate)) return candidate;
  }
  return current;
}

export function assertSessionExists(projectDir: string, sessionId: string): void {
  if (!existsSync(sessionDir(projectDir, sessionId))) {
    throw cliError(
      `session '${sessionId}' not found. Open \`/sessions\` in the TUI to browse runs, or run \`splitbrief status\` for the active run.`,
      1,
    );
  }
}

export function readyToApplyGuidance(ref: SessionRef, state: WorkflowState, mode: HeadlessFlag) {
  const apply = applyCommand(ref, state, mode);
  const discard = continueRunCommand(ref, 'discard', mode);
  return {
    applyCommand: apply,
    discardCommand: discard,
    message: publication(
      `Run ${publicSessionReference(ref.sessionId)} is ready to apply.\nApply with: `,
      apply,
      '\nDiscard with: ',
      discard,
    ),
  };
}

export function assertResumableState(
  state: WorkflowState,
  ref: SessionRef,
  mode: HeadlessFlag,
): void {
  const status = deriveRunStatus({ state, liveness: 'not-alive', reviewNone: false });
  if (status.kind === 'closed') {
    throw cliError(`Run ${ref.sessionId} is closed (${status.as}); nothing to resume.`, 1);
  }
  if (status.kind === 'ready-to-apply') {
    throw cliError(readyToApplyGuidance(ref, state, mode).message, 1);
  }
}
