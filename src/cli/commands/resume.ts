import { registerClipboardProject } from '../../core/attachments/clipboard-retention.js';
import type { Command } from 'commander';
import { addWorkflowOptions } from '../options/workflow.js';
import { canonicalizeProjectDir } from '../setup.js';
import { cliError } from '../errors.js';
import { checkSessionLiveness } from '../../core/sessions/lock/file.js';
import { resolveTargetRun } from '../sessions/resolve.js';
import { resolveRunConfig } from '../build-overrides.js';
import { emitRecoveryAndFailIfPending, recordWriterFor } from '../headless/outcome.js';
import { withJsonInvocation } from '../headless/invocation.js';
import { resolveReviewCadence } from '../../core/config/runtime/resolve.js';
import { openRunViewer, resumeSavedSession } from './continue/resume.js';
import type { WorkflowOpts } from '../../core/types/config-options.js';
import type { RunRecord } from '../../core/sessions/run/record.js';

export interface ResumeDeps {
  checkSessionLiveness: typeof checkSessionLiveness;
  resumeSavedSession: typeof resumeSavedSession;
}

const defaultResumeDeps: ResumeDeps = {
  checkSessionLiveness,
  resumeSavedSession,
};

export async function resumeCommand(
  opts: { projectDir: string } & WorkflowOpts,
  deps: ResumeDeps = defaultResumeDeps,
  sessionInput?: string,
): Promise<void> {
  const { projectDir } = opts;

  const record = await resolveTargetRun({
    projectDir,
    sessionInput,
    checkLiveness: deps.checkSessionLiveness,
  });
  if (record === null) {
    throw cliError('no active session to resume.');
  }
  await withJsonInvocation(
    opts.json === true,
    (invocation) => resumeResolvedRun(record, opts, deps, invocation?.signal),
    record.ref,
  );
}

async function resumeResolvedRun(
  record: RunRecord,
  opts: { projectDir: string } & WorkflowOpts,
  deps: ResumeDeps,
  invocationSignal: AbortSignal | undefined,
): Promise<void> {
  if (await openRunViewer(record, opts)) return;
  const { projectDir, sessionId } = record.ref;
  const hydrated = record.hydration;

  if (hydrated.kind === 'invalid') {
    throw cliError(`session '${sessionId}' has invalid saved state: ${hydrated.message}`, 1);
  }

  if (hydrated.kind === 'missing') {
    throw cliError(
      `session '${sessionId}' has no usable state.json — cannot resume. Start a new workflow with \`splitbrief start\`.`,
    );
  }

  // A halted session has nothing to resume until its recovery is answered. Headless
  // says so — with the `continue --action …` line — instead of walking into preparation.
  if (opts.json === true || opts.plain === true) {
    emitRecoveryAndFailIfPending({
      state: hydrated.state,
      sessionId,
      reviewNone: resolveReviewCadence(resolveRunConfig({ projectDir, opts }).config) === 'none',
      writeRecord: recordWriterFor(opts.plain === true),
    });
  }

  await deps.resumeSavedSession({
    projectDir,
    sessionId,
    state: hydrated.state,
    opts,
    ...(invocationSignal !== undefined && { invocationSignal }),
  });
}

export function registerResumeCommand(
  program: Command,
  deps: ResumeDeps = defaultResumeDeps,
): void {
  addWorkflowOptions(
    program
      .command('resume [session-id]')
      .description('Resume the most recent run or select one by id or alias'),
  ).action(async (sessionInput: string | undefined, opts: WorkflowOpts) => {
    const projectDir = await canonicalizeProjectDir(opts);
    await registerClipboardProject(projectDir);
    await resumeCommand({ ...opts, projectDir }, deps, sessionInput);
  });
}
