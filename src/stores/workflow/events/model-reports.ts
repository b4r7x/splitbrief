import { isProcessWentAwayMark } from '../../../core/phases/of-event.js';
import type { EngineEvent, EngineEventOf } from '../../../engine/events/types.js';
import { projectEventForTuiEventLog } from './project.js';

type BriefStart = EngineEventOf<'task_started'>;
type Activity = EngineEventOf<'runner_call_activity'>;
type ModelReport = EngineEventOf<'runner_call_session_id'>;
type CallStarted = EngineEventOf<'runner_call_started'>;

export interface BriefCall {
  readonly callId: string;
  readonly report?: ModelReport | undefined;
}

const briefCall = Symbol('briefCall');
const activityModel = Symbol('activityModel');

export function retainedBriefCall(event: BriefStart): BriefCall | undefined {
  const row: BriefStart & { [briefCall]?: BriefCall } = event;
  return row[briefCall];
}

export function retainedActivityModel(event: Activity): ModelReport | undefined {
  const row: Activity & { [activityModel]?: ModelReport } = event;
  return row[activityModel];
}

function withActivityModel(
  event: Activity,
  report: ModelReport,
): Activity & {
  [activityModel]: ModelReport;
} {
  return { ...event, [activityModel]: report };
}

export function briefCallAfter(
  previous: BriefCall | undefined,
  event: CallStarted | ModelReport,
): BriefCall | undefined {
  if (event.type === 'runner_call_started') return { callId: event.callId };
  if (
    event.resolvedModel === undefined ||
    (previous !== undefined && previous.callId !== event.callId)
  )
    return previous;
  return { callId: event.callId, report: event };
}

// A restart on another worker names a new header. The same worker restates the existing one.
export function sameHeader(open: BriefStart, next: BriefStart): boolean {
  return (
    open.taskId === next.taskId &&
    open.tool === next.tool &&
    open.model === next.model &&
    open.implementerProfile === next.implementerProfile
  );
}

interface OpenCall {
  readonly start: CallStarted;
  readonly report?: ModelReport;
}

export type OpenCallModels = ReadonlyMap<string, OpenCall>;

interface TranscriptRows {
  readonly log: readonly EngineEvent[];
  readonly replace: (index: number, row: EngineEvent) => void;
  readonly dropped?: readonly boolean[];
}

export function isTerminalCallActivity(activity: Activity): boolean {
  return activity.kind === 'error' && activity.stage !== 'warning';
}

function closesOpenCalls(event: EngineEvent): boolean {
  return (
    event.type === 'workflow_started' ||
    event.type === 'workflow_cancelled' ||
    event.type === 'workflow_complete' ||
    event.type === 'turn_interrupted' ||
    event.type === 'workflow_resumed' ||
    isProcessWentAwayMark(event)
  );
}

function updateBriefCall(
  { log, replace, dropped }: TranscriptRows,
  event: CallStarted | ModelReport,
): void {
  if (event.role !== 'implementer' || event.taskId === undefined) return;
  let header: BriefStart | undefined;
  let headerIndex = -1;
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const row = log[index];
    if (dropped?.[index] || row?.type !== 'task_started' || row.taskId !== event.taskId) continue;
    if (header !== undefined && !sameHeader(header, row)) break;
    header = row;
    headerIndex = index;
  }
  if (header === undefined) return;
  const previous = retainedBriefCall(header);
  const next = briefCallAfter(previous, event);
  if (next !== previous) {
    const row = { ...header, [briefCall]: next };
    replace(headerIndex, row);
  }
}

function updateActivityReports({ log, replace, dropped }: TranscriptRows, report: ModelReport) {
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const row = log[index];
    if (row === undefined || dropped?.[index]) continue;
    if (closesOpenCalls(row)) break;
    if (row.type === 'runner_call_completed' && row.callId === report.callId) break;
    if (row.type !== 'runner_call_activity' || row.callId !== report.callId) continue;
    if (isTerminalCallActivity(row)) break;
    if (row.role === report.role) replace(index, withActivityModel(row, report));
  }
}

// Report and start events are folded into their rows. An open call keeps its own report even
// when the transcript has no row for it. A finished call keeps only the copies on surviving rows.
export function foldModelEvidence(
  rows: TranscriptRows,
  openCalls: OpenCallModels,
  source: EngineEvent,
): { openCalls: OpenCallModels; event: EngineEvent | null } {
  if (source.type === 'runner_call_started') {
    updateBriefCall(rows, source);
    return { openCalls: new Map(openCalls).set(source.callId, { start: source }), event: null };
  }
  const projected = projectEventForTuiEventLog(source);
  if (source.type === 'runner_call_session_id' && projected?.type === 'runner_call_session_id') {
    const call = openCalls.get(source.callId);
    if (call !== undefined) {
      const start = call.start;
      if (
        start.role !== source.role ||
        start.backendKind !== source.backendKind ||
        start.runnerName !== source.runnerName ||
        start.model !== source.model
      )
        return { openCalls, event: null };
      openCalls = new Map(openCalls).set(source.callId, { ...call, report: projected });
    }
    updateBriefCall(rows, projected);
    updateActivityReports(rows, projected);
    return { openCalls, event: null };
  }
  if (source.type === 'runner_call_activity') {
    const call = openCalls.get(source.callId);
    const report = call?.report;
    if (call !== undefined && isTerminalCallActivity(source)) {
      const remaining = new Map(openCalls);
      remaining.delete(source.callId);
      openCalls = remaining;
    }
    return {
      openCalls,
      event:
        projected?.type === 'runner_call_activity' && report?.role === projected.role
          ? withActivityModel(projected, report)
          : projected,
    };
  }
  if (source.type === 'runner_call_completed' && openCalls.has(source.callId)) {
    const remaining = new Map(openCalls);
    remaining.delete(source.callId);
    openCalls = remaining;
  } else if (openCalls.size > 0 && closesOpenCalls(source)) {
    openCalls = new Map();
  }
  return { openCalls, event: projected };
}
