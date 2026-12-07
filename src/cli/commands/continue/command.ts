import { setupWorkflow } from '../../setup.js';
import { initStores } from '../../bootstrap/init.js';
import { renderApp } from '../../render/app.js';
import { cliError } from '../../errors.js';
import type { RunRecord } from '../../../core/sessions/run/record.js';
import { runHeadless } from '../../headless/run.js';
import { withJsonInvocation } from '../../headless/invocation.js';
import { recordWriterFor } from '../../headless/outcome.js';
import { resolveTargetRun } from '../../sessions/resolve.js';
import { deriveRunStatus, type RunStatus } from '../../../core/sessions/run/status.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { installTerminalOutputErrorGuard } from '../../../lib/terminal/control.js';
import {
  assertResumeTerminal,
  ensureHeadlessHooksTrusted,
  openRunViewer,
  resumeSavedSession,
  withRunStop,
} from './resume.js';
import { settleRequestedApply } from './settle.js';
import { prepareExecution } from '../../../engine/runners/prepare-execution/prepare.js';
import { closedChangesSuffix } from '../../../engine/orchestrator/run/close.js';
import {
  acceptAsIsAction,
  applyPendingRecoveryAction,
  endRunAction,
  restoreBackupAction,
  prepareSeatSwitch,
} from './actions.js';
import type { ContinueOpts, Resumed } from './types.js';

export interface ContinueDeps {
  initStores: typeof initStores;
  renderApp: typeof renderApp;
  runHeadless: typeof runHeadless;
  setupWorkflow: typeof setupWorkflow;
  prepareExecution: typeof prepareExecution;
}

export const defaultContinueDeps: ContinueDeps = {
  initStores,
  renderApp,
  runHeadless,
  setupWorkflow,
  prepareExecution,
};

function requireContinuableRecord(
  record: RunRecord,
  opts: ContinueOpts,
): { state: WorkflowState; status: RunStatus } {
  const { sessionId } = record.ref;
  const hydrated = record.hydration;

  if (hydrated.kind === 'invalid') {
    throw cliError(
      `session '${sessionId}' has no usable saved state and is not running — invalid saved state: ${hydrated.message}`,
      1,
    );
  }

  if (hydrated.kind === 'missing') {
    throw cliError(
      `session '${sessionId}' has no usable saved state and is not running — cannot continue. Start a new workflow with \`splitbrief start\`.`,
      1,
    );
  }

  if (record.status.kind === 'closed') {
    const message = `Run ${sessionId} is closed (${record.status.as}); nothing to ${opts.action?.action === 'end-run' ? 'end' : 'resume'}.`;
    recordWriterFor(opts.json !== true)({ type: 'error', message });
    throw cliError(message, 1);
  }
  return { state: hydrated.state, status: record.status };
}

async function runAction(
  sessionId: string,
  { state, status }: { state: WorkflowState; status: RunStatus },
  opts: ContinueOpts,
  invocationSignal: AbortSignal | undefined,
  prepare: typeof prepareExecution,
): Promise<Resumed | undefined> {
  const action = opts.action;
  switch (action?.action) {
    case 'end-run':
      return endRunAction({ sessionId, state, opts });
    case 'apply':
    case 'apply-as-is':
    case 'discard':
      return settleRequestedApply({
        sessionId,
        state,
        status,
        action: action.action,
        opts,
        invocationSignal,
      });
    case 'accept-as-is':
      return acceptAsIsAction({ sessionId, state, action: action.action, opts }, invocationSignal);
    case 'restore-backup':
      return restoreBackupAction(
        { sessionId, state, action: action.action, opts },
        invocationSignal,
      );
    default:
      assertResumeTerminal(opts);
      await ensureHeadlessHooksTrusted(opts.projectDir, opts, invocationSignal);
      if (action?.action === 'switch-seat') {
        return {
          state,
          seatSwitch: prepareSeatSwitch({
            sessionId,
            state,
            opts,
            candidate: action.candidate,
            prepare,
          }),
        };
      }
      return action === undefined
        ? { state }
        : applyPendingRecoveryAction({ sessionId, state, action: action.action, opts });
  }
}

export async function continueCommand(
  sessionInput: string | undefined,
  opts: ContinueOpts,
  deps: ContinueDeps = defaultContinueDeps,
): Promise<void> {
  const record = await resolveTargetRun({
    sessionInput,
    projectDir: opts.projectDir,
    defaultSelection: opts.action === undefined ? 'saved-run' : 'active-pointer',
  });
  if (record === null) {
    throw cliError('no session to continue; start one with `splitbrief start`.', 1);
  }
  if (opts.plain === true && opts.json !== true && opts.action?.action === 'switch-seat') {
    installTerminalOutputErrorGuard();
    await withRunStop(record.ref, '--plain', (signal) =>
      continueResolvedRun(record, opts, deps, signal),
    );
    return;
  }
  await withJsonInvocation(
    opts.json === true,
    (invocation) => continueResolvedRun(record, opts, deps, invocation?.signal),
    record.ref,
  );
}

async function continueResolvedRun(
  record: RunRecord,
  opts: ContinueOpts,
  deps: ContinueDeps,
  invocationSignal: AbortSignal | undefined,
): Promise<void> {
  if (await openRunViewer(record, opts, deps.renderApp)) return;
  const { sessionId } = record.ref;
  const continuable = requireContinuableRecord(record, opts);
  const resumed = await runAction(
    sessionId,
    continuable,
    opts,
    invocationSignal,
    deps.prepareExecution,
  );
  if (resumed === undefined) return;

  // A closed run has nothing left to re-enter: `end-run` recorded the close, or `accept-as-is`
  // settled a run with no workspace.
  if (
    deriveRunStatus({ state: resumed.state, liveness: 'not-alive', reviewNone: false }).kind ===
    'closed'
  ) {
    const message = `Run ${sessionId} closed.${closedChangesSuffix(record.ref, resumed.state)}`;
    if (opts.json === true) process.stderr.write(`${message}\n`);
    else console.log(message);
    return;
  }

  await resumeSavedSession({
    projectDir: record.ref.projectDir,
    sessionId,
    ...resumed,
    opts,
    ...(invocationSignal !== undefined && { invocationSignal }),
    deps,
  });
}
