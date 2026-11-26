import type { Task } from '../../../core/schemas/task.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { lineageAttemptsOf } from '../../../core/state/lineage.js';
import type { ChangedFilesSnapshot } from '../../../core/schemas/workflow/changed-files.js';
import type { WorkflowContext } from '../types.js';
import type { EngineEvent } from '../../events/types.js';
import { runPreHooks, type PreHookResult } from '../../hooks/run-pre.js';
import { raisePendingRecovery } from '../state-ops/halts.js';
import { buildSnapshotFailedRecoveryIssue } from '../recovery/builders/approval.js';
import { nowIso } from '../../../utils/format/time.js';
import { publishWarning } from '../publish/notice.js';
import { publishTaskStart } from '../publish/task.js';
import { publishError } from '../publish/notice.js';
import { getRunnerDisplayName } from '../../../core/config/accessors/runner-config.js';
import { seatAxisWords } from '../../../core/runners/effort-channel.js';
import { captureWorkspaceSnapshot } from '../isolation/entry-snapshot.js';
import { attemptBrief } from '../kept-work.js';
import { toErrorMessage } from '../../../utils/format/errors.js';
import { anchorAction } from '../../spec/plan/tasks.js';
import { buildRoutingEventFields } from '../context-routing/event-fields.js';
import { runsOnOwnFiles } from './refresh-code.js';
import { skipBrief } from './skip-brief.js';

export type PreTaskResult =
  | { proceed: true; state: WorkflowState; taskStartSnapshot: ChangedFilesSnapshot }
  | { proceed: false; state: WorkflowState };

export async function runPreTaskHooksAndPublish(opts: {
  wctx: WorkflowContext;
  task: Task;
  state: WorkflowState;
  index: number;
  totalTasks: number;
  setTrackedState: (s: WorkflowState) => void;
}): Promise<PreTaskResult> {
  const { wctx, task, index, totalTasks, setTrackedState } = opts;
  const { projectDir, workspaceDir, sessionId, config } = wctx;
  let state = opts.state;
  // A brief that runs on its own files keeps its first task-start snapshot.
  const activeTaskSnapshot = runsOnOwnFiles(state, task, wctx.continuation)
    ? state.changedFilesBaseline?.activeTaskSnapshot
    : undefined;

  if (wctx.config.hooks) {
    const preTaskPayload: EngineEvent = {
      type: 'task_started',
      ts: Date.now(),
      phase: state.phase,
      taskId: task.id,
      title: task.title,
      index,
      total: totalTasks,
      file: task.suggestedFiles[0],
      files: [...task.suggestedFiles],
      action: task.action,
      tool: getRunnerDisplayName(config.implementer),
      model: config.implementer.model,
      axes: seatAxisWords(config.implementer),
      backendKind: config.implementer.kind,
      ...(wctx.implementerProfile !== undefined && { implementerProfile: wctx.implementerProfile }),
      ...buildRoutingEventFields(wctx.routingDecision),
    };
    let pre: PreHookResult;
    try {
      pre = await runPreHooks(wctx.config.hooks, 'pre_task', preTaskPayload, {
        projectDir,
        workspaceDir,
        sessionId,
        signal: wctx.signal,
      });
    } catch (err) {
      // A stop during the hook ends the brief here, as a stop before its dispatch does.
      if (wctx.signal?.aborted) return { proceed: false, state };
      throw err;
    }
    if (!pre.allow) {
      state = await skipBrief({
        wctx,
        state,
        task,
        reason: pre.reason ?? 'pre_task hook denied',
        skippedBy: 'pre_task',
        taskStartSnapshot: activeTaskSnapshot,
      });
      setTrackedState(state);
      return { proceed: false, state };
    }
  }

  // `task_started` follows the task-start snapshot, right before `RECORD_DISPATCH`: the run shows
  // the brief as running when it dispatches the brief's call.
  const embeddedRepos: string[] = [];
  let taskStartSnapshot: ChangedFilesSnapshot | undefined;
  let captureError: unknown;
  if (activeTaskSnapshot === undefined) {
    try {
      taskStartSnapshot = await captureWorkspaceSnapshot(wctx.workspaceDir, wctx, (dir) =>
        embeddedRepos.push(dir),
      );
    } catch (err) {
      captureError = err;
    }
  }

  const startSnapshot = activeTaskSnapshot ?? taskStartSnapshot;
  const briefKept =
    startSnapshot === undefined
      ? undefined
      : await wctx.isolation.keptAtBriefStart(attemptBrief(state, task, startSnapshot));
  publishTaskStart(
    { bus: wctx.bus, phase: state.phase },
    {
      taskId: task.id,
      title: task.title,
      index,
      total: totalTasks,
      lineageAttempt: lineageAttemptsOf(state, task) + 1,
      ...(briefKept !== undefined && { briefKept }),
      file: task.suggestedFiles[0],
      files: [...task.suggestedFiles],
      action: task.action,
      tool: getRunnerDisplayName(config.implementer),
      axes: seatAxisWords(config.implementer),
      backendKind: config.implementer.kind,
      ...(config.implementer.model !== undefined && { model: config.implementer.model }),
      ...(wctx.implementerProfile !== undefined && { implementerProfile: wctx.implementerProfile }),
      ...buildRoutingEventFields(wctx.routingDecision),
    },
  );
  for (const dir of embeddedRepos) {
    publishWarning({
      bus: wctx.bus,
      phase: state.phase,
      message: `embedded repository ${dir} ignored`,
    });
  }

  if (activeTaskSnapshot !== undefined) {
    return {
      proceed: true,
      state,
      taskStartSnapshot: {
        ...activeTaskSnapshot,
        restoreFiles: activeTaskSnapshot.restoreFiles ?? [],
      },
    };
  }

  if (taskStartSnapshot === undefined) {
    const detail = `Failed to capture task baseline snapshot: ${toErrorMessage(captureError)}`;
    publishError({ bus: wctx.bus, phase: state.phase, message: detail });
    state = raisePendingRecovery(
      wctx,
      state,
      buildSnapshotFailedRecoveryIssue({ task, phase: state.phase, detail, createdAt: nowIso() }),
      setTrackedState,
    );
    return { proceed: false, state };
  }

  if (!taskStartSnapshot.unfilteredEntries) {
    taskStartSnapshot.taskFileExists = Object.fromEntries(
      task.suggestedFiles.map((file) => [file, anchorAction(file, workspaceDir) === 'modify']),
    );
  }
  return { proceed: true, state, taskStartSnapshot: { ...taskStartSnapshot, restoreFiles: [] } };
}
