import type { WorkflowState } from '../schemas/workflow/state.js';
import {
  eventPhase,
  isProcessWentAwayMark,
  isRunAccountingEvent,
  type EventTypeCarrier,
} from '../phases/of-event.js';
import type { Phase } from '../schemas/enums.js';
import type { ClarificationQuestion } from '../schemas/question.js';
import type { StepRef } from '../schemas/run-step.js';
import type { SeatWait } from '../schemas/workflow/seat.js';
import type { CrewSeatId } from '../crew/identity.js';
import { type MessageReader, sameMessageReader } from '../queue/state.js';
import type { SeatIdentity } from '../providers/seat-identity.js';
import { seatForRunningCall } from '../runners/seat-roles.js';
import { EMPTY_BRIEFS, reduceBriefs, type RunBriefs } from './briefs.js';
import type {
  AttemptStartedEvent,
  BriefKeptEvent,
  PlannerQuestionsAskedEvent,
  QueueReaderEvent,
  RunFailedEvent,
  RunRejectedEvent,
  RunnerCallStartedEvent,
  RunnerModelEvent,
  SeatWaitEndedEvent,
  SeatWaitStartedEvent,
  TurnInterruptedEvent,
  WorkflowConfigEvent,
} from './events.js';
import { reduceHalt, type RunHalt } from './halt.js';

/** A seat waiting for a usage reset, as the run's log last stated it. */
export interface ViewSeatWait {
  /** The tool, in the catalog's words. */
  readonly tool: string;
  /** The wait as `state.json` saved it; `seatWaitMoved` reads its `holds`. */
  readonly wait: SeatWait;
  /** A process waits on it now; false once a stop or a steer cut it and only the saved wait stays. */
  readonly live: boolean;
}

/** An Apply of the run: when it began, and when it ended once it has. */
export interface ViewApply {
  readonly since: number;
  readonly until: number | null;
}

/** When the run first entered each phase: the rail dates a finished stage from the next one's entry. */
export type PhaseFirstSeen = Readonly<Partial<Record<Phase, number>>>;

/** The model a call reported, with the runner and model it was given. */
export type SeatResolvedModel = Readonly<
  Pick<RunnerModelEvent, 'runnerName' | 'model' | 'backendKind'> & { resolvedModel: string }
>;

/** What the run's log says about the run, folded once for every surface that shows it. */
export interface RunView {
  readonly phase: Phase;
  readonly phaseFirstSeen: PhaseFirstSeen;
  readonly seatWait: ViewSeatWait | null;
  readonly halt: RunHalt | null;
  readonly briefs: RunBriefs;
  /** The questions the run waits on the operator to answer. */
  readonly questions: readonly ClarificationQuestion[] | null;
  /** The run waits at the plan card, so a continue opens it again. */
  readonly planCard: boolean;
  /** What the last stop kept of the brief it cut mid-step: the files it wrote that are still changed, its declared files first. */
  readonly stopKept: readonly string[];
  /** The step the last stop landed on, until the run goes on. */
  readonly stopStep: StepRef | null;
  /** A stop cut the running brief mid-step, and no call has started since: BUILD takes it up again. */
  readonly briefCut: boolean;
  /** The current brief started a consult and still waits for PLAN's answer. */
  readonly awaitsConsult: boolean;
  /** The error that stopped the run, until the run takes its step again. */
  readonly failure: string | null;
  /**
   * The running brief's files that stay when nothing is put back, as its start, the end of its last
   * step that recorded its writes, its consult, or its last revert, restore or denied write, counted
   * them, until its next BUILD call starts, a retry or a resume; null while no such row was read.
   */
  readonly briefKept: number | null;
  /**
   * The attempt of the running brief that a stop the run cannot resume takes back, from the moment
   * it took the workspace until its BUILD call ends, with `kept`, the brief files that a put-back of
   * the attempt leaves. Null while no attempt is held; `kept` is null when the engine could not
   * count them, and on a log written before the count.
   */
  readonly attempt: { readonly kept: number | null } | null;
  readonly apply: ViewApply | null;
  /** The latest run pass has REVIEW None, so no seat reviews what it runs. */
  readonly reviewNone: boolean;
  readonly passSeats: SeatIdentity | null;
  readonly seatCallIds: Readonly<Partial<Record<CrewSeatId, string>>>;
  readonly resolvedModels: Readonly<Partial<Record<CrewSeatId, SeatResolvedModel>>>;
  /**
   * The step after the last brief, as the saved state names it: only the state knows the
   * workspace, so a run the state has not settled yet reads the review.
   */
  readonly afterLastBrief: StepRef;
  readonly workspaceKind: NonNullable<WorkflowState['workspace']>['kind'] | undefined;
  /** Who reads a message typed now, as the engine last published it, or as the saved state names it at rest. */
  readonly messageReader: MessageReader;
}

const NO_FILES: readonly string[] = [];

export const EMPTY_RUN_VIEW: RunView = {
  phase: 'idle',
  phaseFirstSeen: {},
  seatWait: null,
  halt: null,
  briefs: EMPTY_BRIEFS,
  questions: null,
  planCard: false,
  stopKept: NO_FILES,
  stopStep: null,
  briefCut: false,
  awaitsConsult: false,
  failure: null,
  briefKept: null,
  attempt: null,
  apply: null,
  reviewNone: false,
  passSeats: null,
  seatCallIds: {},
  resolvedModels: {},
  afterLastBrief: { kind: 'review', cycle: 0 },
  workspaceKind: undefined,
  messageReader: { seat: null },
};

type RunViewEvent = EventTypeCarrier & { readonly ts: number };

function isSeatWaitStarted<T extends EventTypeCarrier>(
  event: T,
): event is T & SeatWaitStartedEvent {
  return event.type === 'seat_wait_started';
}

function isSeatWaitEnded<T extends EventTypeCarrier>(event: T): event is T & SeatWaitEndedEvent {
  return event.type === 'seat_wait_ended';
}

function isQuestionsAsked<T extends EventTypeCarrier>(
  event: T,
): event is T & PlannerQuestionsAskedEvent {
  return event.type === 'planner_questions_asked';
}

function isTurnInterrupted<T extends EventTypeCarrier>(
  event: T,
): event is T & TurnInterruptedEvent {
  return event.type === 'turn_interrupted';
}

function isRunRejected<T extends EventTypeCarrier>(event: T): event is T & RunRejectedEvent {
  return event.type === 'run_rejected';
}

function isRunFailed<T extends EventTypeCarrier>(event: T): event is T & RunFailedEvent {
  return event.type === 'run_failed';
}

function isBriefKeptRow<T extends EventTypeCarrier>(event: T): event is T & BriefKeptEvent {
  return (
    event.type === 'task_started' ||
    event.type === 'task_writes_recorded' ||
    event.type === 'consult_started' ||
    event.type === 'info' ||
    event.type === 'warning' ||
    event.type === 'error'
  );
}

function isAttemptStarted<T extends EventTypeCarrier>(event: T): event is T & AttemptStartedEvent {
  return event.type === 'task_attempt_started' || event.type === 'implementer_generate_running';
}

function isWorkflowConfig<T extends EventTypeCarrier>(event: T): event is T & WorkflowConfigEvent {
  return event.type === 'workflow_config';
}

function isRunnerCallStarted<T extends EventTypeCarrier>(
  event: T,
): event is T & RunnerCallStartedEvent {
  return event.type === 'runner_call_started';
}

function isRunnerModel<T extends EventTypeCarrier>(event: T): event is T & RunnerModelEvent {
  return event.type === 'runner_call_session_id';
}

function isQueueReader<T extends EventTypeCarrier>(event: T): event is T & QueueReaderEvent {
  return event.type === 'queue_reader';
}

const CONSULT_ENDS = new Set([
  'consult_answered',
  'turn_interrupted',
  'recovery_prompted',
  'run_failed',
  'workflow_cancelled',
  'workflow_started',
  'task_started',
]);

/**
 * One event folded into the view. An event that changes nothing returns the same view, so a store
 * that holds it does not notify.
 */
export function reduceRunView(view: RunView, event: RunViewEvent): RunView {
  const withSeats = reduceSeatIdentity(view, event);
  const next = reduceMessageReader(
    reduceAttempt(
      reduceBriefKept(
        reduceBriefCut(
          reduceStop(reduceAsk(reduceSeatWait(reducePhase(withSeats, event), event), event), event),
          event,
        ),
        event,
      ),
      event,
    ),
    event,
  );
  const halt = reduceHalt(next.halt, event);
  const briefs = reduceBriefs(next.briefs, event);
  const apply = reduceApply(next.apply, event);
  const awaitsConsult =
    event.type === 'consult_started' ||
    (next.awaitsConsult && !CONSULT_ENDS.has(event.type) && !isProcessWentAwayMark(event));
  if (
    halt === next.halt &&
    briefs === next.briefs &&
    apply === next.apply &&
    awaitsConsult === next.awaitsConsult
  )
    return next;
  return { ...next, halt, briefs, apply, awaitsConsult };
}

function reduceSeatIdentity(view: RunView, event: RunViewEvent): RunView {
  if (isWorkflowConfig(event)) {
    const {
      plannerTool,
      plannerModel,
      plannerKind,
      plannerAxes,
      implementerTool,
      implementerModel,
      implementerKind,
      implementerAxes,
      reviewerTool,
      reviewerModel,
      reviewerKind,
      reviewerAxes,
      reviewerSeat,
    } = event;
    return {
      ...view,
      reviewNone: reviewerSeat === 'none',
      passSeats: {
        plannerTool,
        plannerModel,
        plannerKind,
        plannerAxes,
        implementerTool,
        implementerModel,
        implementerKind,
        implementerAxes,
        reviewerTool,
        reviewerModel,
        reviewerKind,
        reviewerAxes,
        reviewerSeat,
      },
    };
  }
  if (isRunnerCallStarted(event)) {
    const seat = seatForRunningCall(event);
    if (seat === null || view.seatCallIds[seat] === event.callId) return view;
    const resolvedModels = { ...view.resolvedModels };
    delete resolvedModels[seat];
    return {
      ...view,
      seatCallIds: { ...view.seatCallIds, [seat]: event.callId },
      resolvedModels,
    };
  }
  if (!isRunnerModel(event) || event.resolvedModel === undefined) return view;
  const seat = seatForRunningCall(event);
  if (seat === null) return view;
  const currentCallId = view.seatCallIds[seat];
  if (currentCallId !== undefined && currentCallId !== event.callId) return view;
  const { runnerName, model, resolvedModel, backendKind } = event;
  return {
    ...view,
    resolvedModels: {
      ...view.resolvedModels,
      [seat]: { runnerName, model, resolvedModel, backendKind },
    },
  };
}

/**
 * Phase evidence from the run's events. A run start resets the first-seen times.
 */
function reducePhase(view: RunView, event: RunViewEvent): RunView {
  if (!isRunAccountingEvent(event)) return view;
  const phase = eventPhase(event);
  if (event.type === 'workflow_started') {
    return {
      ...view,
      phase: phase ?? view.phase,
      phaseFirstSeen: phase === undefined ? {} : { [phase]: event.ts },
    };
  }
  if (phase === undefined || phase === 'idle') return view;
  const phaseFirstSeen =
    view.phaseFirstSeen[phase] === undefined
      ? { ...view.phaseFirstSeen, [phase]: event.ts }
      : view.phaseFirstSeen;
  if (phase === view.phase && phaseFirstSeen === view.phaseFirstSeen) return view;
  return { ...view, phase, phaseFirstSeen };
}

/** A start written before the log named its tool shows no wait. */
function reduceSeatWait(view: RunView, event: RunViewEvent): RunView {
  if (isSeatWaitStarted(event)) {
    if (event.tool === undefined || event.tool.trim() === '') return view;
    return {
      ...view,
      seatWait: {
        tool: event.tool,
        wait: event.wait ?? { seat: event.seat, resetAt: event.resetAt },
        live: true,
      },
    };
  }
  if (isSeatWaitEnded(event)) {
    if (view.seatWait === null) return view;
    return {
      ...view,
      seatWait: event.kept === true ? { ...view.seatWait, live: false } : null,
    };
  }
  return view;
}

/**
 * What the run asks the operator: the questions of a round until a reply answers them, and the
 * plan card until it is approved, ended or answered with a new plan. A run start asks nothing.
 */
function reduceAsk(view: RunView, event: RunViewEvent): RunView {
  if (isQuestionsAsked(event)) return { ...view, questions: event.questions };
  // Whatever the user sends next answers the round: the reply, or a correction that continues it.
  const questions =
    event.type === 'user_message' || event.type === 'workflow_started' ? null : view.questions;
  const planCard =
    event.type === 'plan_card_opened'
      ? true
      : event.type === 'plan_approved' ||
          event.type === 'plan_rejected' ||
          event.type === 'plan_regenerated' ||
          event.type === 'workflow_started'
        ? false
        : view.planCard;
  if (questions === view.questions && planCard === view.planCard) return view;
  return { ...view, questions, planCard };
}

/** Why the run stopped: the files a stop kept, the step it landed on, the error that stopped it. Taking the step again clears them. */
function reduceStop(view: RunView, event: RunViewEvent): RunView {
  if (isTurnInterrupted(event)) {
    return { ...view, stopKept: event.kept ?? NO_FILES, stopStep: event.step ?? null };
  }
  if (isRunFailed(event)) return { ...view, failure: event.message };
  // A reject that put a kept file back leaves it unchanged in the checkout.
  if (isRunRejected(event)) {
    const stopKept = view.stopKept.filter((file) => !event.restored.includes(file));
    return stopKept.length === view.stopKept.length ? view : { ...view, stopKept };
  }
  if (event.type !== 'workflow_resumed' && event.type !== 'workflow_started') return view;
  if (view.stopKept === NO_FILES && view.failure === null && view.stopStep === null) return view;
  return { ...view, stopKept: NO_FILES, stopStep: null, failure: null };
}

const BRIEF_CUT_ENDS = new Set(['runner_call_started', 'task_started', 'workflow_started']);

/** A brief a stop cut mid-step stays cut through a resume, until the run starts a call or a brief. */
function reduceBriefCut(view: RunView, event: RunViewEvent): RunView {
  const briefCut = isTurnInterrupted(event)
    ? event.at === 'mid-step' && event.step?.kind === 'brief'
    : !BRIEF_CUT_ENDS.has(event.type) && view.briefCut;
  return briefCut === view.briefCut ? view : { ...view, briefCut };
}

const ATTEMPT_STARTS = new Set([
  'implementer_generate_running',
  'task_started',
  'task_retry',
  'workflow_resumed',
]);

/**
 * The count a brief start, a step that recorded the brief's writes, a consult start, a revert, a
 * restore or a denial row carries holds until the next attempt starts. A brief start without a
 * count, as on a log written before it, knows none.
 */
function reduceBriefKept(view: RunView, event: RunViewEvent): RunView {
  if (isBriefKeptRow(event) && event.briefKept !== undefined)
    return event.briefKept === view.briefKept ? view : { ...view, briefKept: event.briefKept };
  if (!ATTEMPT_STARTS.has(event.type) || view.briefKept === null) return view;
  return { ...view, briefKept: null };
}

const ATTEMPT_ENDS = new Set([
  'implementer_generate_done',
  'implementer_generate_failed',
  'task_started',
  'task_retry',
  'workflow_started',
  'workflow_resumed',
  'turn_interrupted',
  'recovery_prompted',
]);

/**
 * An attempt is held from the moment it takes the workspace, and its BUILD call start counts again,
 * until the call is done or failed, or another brief, a stop or a halt ends it. Taking the
 * workspace changes nothing on disk, so the brief start's count holds.
 */
function reduceAttempt(view: RunView, event: RunViewEvent): RunView {
  if (isAttemptStarted(event)) return { ...view, attempt: { kept: event.keptAtStart ?? null } };
  if (!ATTEMPT_ENDS.has(event.type) || view.attempt === null) return view;
  return { ...view, attempt: null };
}

function reduceMessageReader(view: RunView, event: RunViewEvent): RunView {
  if (!isQueueReader(event)) return view;
  const reader: MessageReader = {
    seat: event.seat ?? null,
    ...(event.taskId !== undefined && { taskId: event.taskId }),
    ...(event.timing !== undefined && { timing: event.timing }),
  };
  return sameMessageReader(view.messageReader, reader) ? view : { ...view, messageReader: reader };
}

/** An Apply's clock: it starts with the Apply and stops when the Apply ends. */
function reduceApply(apply: ViewApply | null, event: RunViewEvent): ViewApply | null {
  if (event.type === 'apply_started') return { since: event.ts, until: null };
  if (event.type === 'apply_finished') return apply === null ? null : { ...apply, until: event.ts };
  return event.type === 'workflow_started' ? null : apply;
}
