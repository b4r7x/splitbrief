import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { messageReader, type MessageReader } from '../../../core/queue/state.js';
import { EMPTY_RUN_VIEW, reduceRunView } from '../../../core/run-view/reduce.js';
import { settleRunView } from '../../../core/run-view/settle.js';
import { RECOVERY_ACTIONS, type Phase, type TaskStatus } from '../../../core/schemas/enums.js';
import { STEP_CUTS } from '../../../core/schemas/run-step.js';
import { taskId as brand, type Task, type TaskId } from '../../../core/schemas/task.js';
import type { QueuedMessage } from '../../../core/schemas/workflow/queue.js';
import { WorkflowStateSchema, type WorkflowState } from '../../../core/schemas/workflow/state.js';
import { createInitialState, transition } from '../../../core/state/machine.js';
import { canApplyAction } from '../../../core/state/phase-actions.js';
import type { StateAction } from '../../../core/state/types.js';
import type { SessionRef } from '../../../core/types/session-ref.js';
import { plainUserMessage } from '../../../core/types/user-input.js';
import { matches } from '../../../utils/error.js';
import { sha256Hex } from '../../../utils/sha256.js';
import { createEventBus } from '../../events/bus.js';
import { commitWorkflowState } from '../state-ops/commit.js';
import { workflowStatePath, type StateHead } from '../state-ops/head.js';
import type { RunTracker } from './types.js';
import { followRunState } from './workflow.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { makeTask } from '#testing/helpers/factories/task.js';

// The property checks commits and their events. Keep the heads the commits saved in memory,
// so the generated writes do not contend for disk with the rest of the suite.
const stateFiles = vi.hoisted(() => new Map<string, StateHead>());

vi.mock('../state-ops/head.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../state-ops/head.js')>();
  const workflowStatePath = ({ projectDir, sessionId }: SessionRef) =>
    join(projectDir, sessionId, 'state.json');
  return {
    ...actual,
    workflowStatePath,
    readStateHead: (ref: SessionRef) => stateFiles.get(workflowStatePath(ref)) ?? null,
  };
});

vi.mock('../../../lib/fs/atomic-write/write-sync.js', () => {
  const confinedAtomicWriteFileSync: typeof import('../../../lib/fs/atomic-write/write-sync.js').confinedAtomicWriteFileSync =
    (_path, bytes) => ({
      kind: 'written',
      revision: {
        rawSha256: sha256Hex(bytes),
        fileIdentity: { dev: 0n, ino: 0n, size: BigInt(bytes.length), mtimeNs: 0n },
      },
    });
  return { confinedAtomicWriteFileSync };
});

const END_CONFIG = makeConfig();
const NONE_CONFIG = makeConfig({ reviewer: 'none' });

const SEED = Number(process.env.MESSAGE_READER_SEED ?? '20261124');
const SEQUENCES = 2000;
const STEPS = 30;
const NOW = new Date('2026-11-24T10:00:00.000Z');
const AT = NOW.toISOString();

const PHASES = [
  'idle',
  'researching',
  'specifying',
  'reviewing-spec',
  'planning',
  'reviewing-plan',
  'reviewing-briefs',
  'implementing',
  'validating-task',
  'escalating',
  'final-review',
  'complete',
] as const satisfies readonly Phase[];
const STATUSES = [
  'pending',
  'pending',
  'in_progress',
  'in_progress',
  'done',
  'skipped',
] as const satisfies readonly TaskStatus[];
const WORKSPACE: NonNullable<WorkflowState['workspace']> = {
  kind: 'worktree',
  path: '/tmp/project/.splitbrief/worktrees/run',
  base: { snapshotId: 'workspace-base', head: null },
};
const PLAN = { summary: 's', decisions: [], criteria: [], checks: [], validation: null };

type Rng = () => number;

/** mulberry32: a small seeded source, so a seed replays the same sequences. */
function seeded(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function int(rng: Rng, n: number): number {
  return Math.floor(rng() * n);
}

function pick<T>(rng: Rng, items: readonly T[]): T {
  const item = items[int(rng, items.length)];
  if (item === undefined) throw new Error('pick from an empty list');
  return item;
}

function idNumber(id: string): number {
  return Number(id.slice(1));
}

function freshIds(state: WorkflowState, count: number): TaskId[] {
  const used = [
    ...state.tasks.map((task) => task.id),
    ...Object.values(state.lineages ?? {}).flatMap((lineage) =>
      lineage.replacedParents.map((parent) => parent.id),
    ),
    ...Object.keys(state.lineages ?? {}),
  ];
  const from = Math.max(0, ...used.map(idNumber)) + 1;
  return Array.from({ length: count }, (_, i) => brand(`T${String(from + i).padStart(3, '0')}`));
}

function anyTaskId(rng: Rng, state: WorkflowState): TaskId {
  const current = state.tasks[state.currentTaskIndex];
  if (current !== undefined && rng() < 0.6) return current.id;
  return state.tasks.length === 0 || rng() < 0.05
    ? brand('T099')
    : pick(
        rng,
        state.tasks.map((task) => task.id),
      );
}

function briefs(rng: Rng, ids: readonly TaskId[]): Task[] {
  return ids.map((id) =>
    makeTask({
      id,
      status: rng() < 0.8 ? 'pending' : pick(rng, STATUSES),
      ...(rng() < 0.2 && { revision: 2 }),
    }),
  );
}

function message(rng: Rng, state: WorkflowState): QueuedMessage {
  return {
    id: `m${state.messageQueue.length + 1}-${int(rng, 1000)}`,
    ...plainUserMessage('use the helper'),
    queuedAt: AT,
    phase: state.phase,
    deliveredViaNative: false,
    nativeDeliveryState: 'pending',
    origin: 'user-input',
  };
}

function messageId(rng: Rng, state: WorkflowState): string {
  return state.messageQueue.length === 0 || rng() < 0.1
    ? 'm-none'
    : pick(
        rng,
        state.messageQueue.map((queued) => queued.id),
      );
}

type Builders = {
  [K in StateAction['type']]: (rng: Rng, state: WorkflowState) => Extract<StateAction, { type: K }>;
};

/** One builder per action the reducer has: the compiler names a missing one. */
const BUILDERS: Builders = {
  START: () => ({ type: 'START' }),
  BEGIN_PLANNING: () => ({ type: 'BEGIN_PLANNING' }),
  PLAN_DONE: (rng) => ({ type: 'PLAN_DONE', tasks: briefs(rng, ['T001', 'T002'].map(brand)) }),
  PLAN_COMPILED: (rng) => ({
    type: 'PLAN_COMPILED',
    plan: PLAN,
    tasks: briefs(rng, ['T001', 'T002', 'T003'].map(brand)),
  }),
  BEGIN_IMPLEMENTATION: () => ({ type: 'BEGIN_IMPLEMENTATION' }),
  START_TASK: (rng, s) => ({ type: 'START_TASK', taskId: anyTaskId(rng, s) }),
  TASK_SENT: () => ({ type: 'TASK_SENT' }),
  RECORD_DISPATCH: (rng, s) => ({ type: 'RECORD_DISPATCH', taskId: anyTaskId(rng, s) }),
  RESUME_TASK: () => ({ type: 'RESUME_TASK' }),
  VALIDATION_PASS: () => ({ type: 'VALIDATION_PASS' }),
  VALIDATION_FAIL: () => ({ type: 'VALIDATION_FAIL' }),
  SKIP_TASK: (rng, s) => ({ type: 'SKIP_TASK', taskId: anyTaskId(rng, s) }),
  UPDATE_TASK_CODE: (rng, s) => ({
    type: 'UPDATE_TASK_CODE',
    taskId: anyTaskId(rng, s),
    action: 'modify',
    code: 'export {};',
  }),
  ALL_DONE: () => ({ type: 'ALL_DONE' }),
  REVIEW_DONE: (rng) => ({ type: 'REVIEW_DONE', reviewStatus: pick(rng, ['passed', 'failed']) }),
  RECORD_REVIEW: (rng) => ({
    type: 'RECORD_REVIEW',
    review: {
      cycle: 0,
      ...(rng() < 0.5 && { scope: 'task' as const }),
      verdict: { tasks: [], criteria: [], findings: [] },
      outcome: pick(rng, ['pass', 'fail'] as const),
      verification: [],
      at: AT,
    },
  }),
  RECORD_TRIAGE: () => ({
    type: 'RECORD_TRIAGE',
    record: { cycle: 1, at: AT, inputIds: [], result: { fixTasks: [], rejected: [], ask: null } },
  }),
  START_FIX_CYCLE: (rng, s) => ({
    type: 'START_FIX_CYCLE',
    ...(rng() < 0.5 && { lastFixTaskId: anyTaskId(rng, s) }),
  }),
  REVIEW_CORRECTION: (rng) => ({ type: 'REVIEW_CORRECTION', text: pick(rng, ['', 'fix it']) }),
  QUEUE_TRIAGE: (rng, s) => ({
    type: 'QUEUE_TRIAGE',
    inputs: [{ id: 'A1', kind: 'answer', source: 'user', text: 'keep it', file: null }],
    ...(rng() < 0.3 && { reviewAfterTaskId: anyTaskId(rng, s) }),
  }),
  RECORD_WORKSPACE: () => ({ type: 'RECORD_WORKSPACE', workspace: WORKSPACE }),
  ACCEPT_AS_IS: () => ({ type: 'ACCEPT_AS_IS', findings: ['F1'] }),
  APPLY_REVIEW_START: () => ({ type: 'APPLY_REVIEW_START', merged: [] }),
  APPLY_RECHECK_START: () => ({ type: 'APPLY_RECHECK_START', merged: [] }),
  RECORD_APPLY_INTEGRATED: () => ({ type: 'RECORD_APPLY_INTEGRATED', integrated: [] }),
  BIND_APPLY_INTEGRATED: () => ({ type: 'BIND_APPLY_INTEGRATED', candidate: {} }),
  RECORD_APPLY_RECHECK: () => ({ type: 'RECORD_APPLY_RECHECK', failures: [], notRun: [] }),
  APPLY_START: () => ({ type: 'APPLY_START', backupId: 'backup-1' }),
  APPLY_DONE: () => ({ type: 'APPLY_DONE', files: [] }),
  APPLY_RESTORED: () => ({ type: 'APPLY_RESTORED' }),
  APPLY_UNDONE: () => ({ type: 'APPLY_UNDONE', conflicts: [] }),
  CLOSE_RUN: () => ({ type: 'CLOSE_RUN', at: AT }),
  INTERRUPT_STEP: (rng, s) => ({
    type: 'INTERRUPT_STEP',
    step:
      rng() < 0.8
        ? { kind: 'brief', taskId: anyTaskId(rng, s), attempt: s.attempt }
        : { kind: 'review', cycle: 0 },
    source: pick(rng, ['user', 'watchdog', 'seat'] as const),
    cut: pick(rng, STEP_CUTS),
  }),
  RESUME_STEP: () => ({ type: 'RESUME_STEP' }),
  CONTINUE_STEP: () => ({ type: 'CONTINUE_STEP' }),
  RECORD_REJECT: (rng, s) => ({
    type: 'RECORD_REJECT',
    removed: ['src/hello.ts'],
    booked: s.tasks.filter(() => rng() < 0.5).map((task) => task.id),
  }),
  RESTORE_BRIEF_PARK: (rng, s) => ({
    type: 'RESTORE_BRIEF_PARK',
    step: { kind: 'brief', taskId: anyTaskId(rng, s), attempt: 0 },
    source: 'user',
    at: AT,
  }),
  SET_PLANNER_CONVERSATION: (rng) => ({
    type: 'SET_PLANNER_CONVERSATION',
    conversation: {
      call: pick(rng, ['research', 'spec', 'plan', 'tasks'] as const),
      text: 'Which approach?',
      questions: [],
      answers: [],
      answered: false,
    },
  }),
  CLEAR_PLANNER_CONVERSATION: () => ({ type: 'CLEAR_PLANNER_CONVERSATION' }),
  SET_PLANNER_SESSION_ID: () => ({ type: 'SET_PLANNER_SESSION_ID', sessionId: 'planner-1' }),
  RESET_TASK: (rng, s) => ({ type: 'RESET_TASK', taskId: anyTaskId(rng, s) }),
  REPLACE_TASK: (rng, s) => ({
    type: 'REPLACE_TASK',
    taskId: anyTaskId(rng, s),
    task: makeTask({ title: 'Rewritten brief' }),
  }),
  INSERT_TASKS: (rng, s) => {
    const split = rng() < 0.6 && s.tasks.length > 0;
    const tasks = briefs(rng, freshIds(s, split ? 2 : 1));
    if (split) return { type: 'INSERT_TASKS', parentId: anyTaskId(rng, s), tasks };
    return {
      type: 'INSERT_TASKS',
      parentId: null,
      ...(rng() < 0.5 && { afterTaskId: anyTaskId(rng, s) }),
      tasks,
    };
  },
  RECORD_CONSULT: (rng, s) => ({
    type: 'RECORD_CONSULT',
    taskId: anyTaskId(rng, s),
    revision: 1,
    reason: 'failed',
    answer: {
      answer: { action: 'guidance', diagnosis: 'd', instructions: 'i', context: null },
    },
  }),
  RECORD_DECISIONS: (rng, s) => ({
    type: 'RECORD_DECISIONS',
    taskId: anyTaskId(rng, s),
    decisions: [{ what: 'use the helper', why: null }],
  }),
  RECORD_CORRECTION: (rng, s) => ({
    type: 'RECORD_CORRECTION',
    taskId: anyTaskId(rng, s),
    text: 'keep the names',
  }),
  COUNT_ATTEMPT: (rng, s) => ({ type: 'COUNT_ATTEMPT', taskId: anyTaskId(rng, s) }),
  START_SCHEDULED_REVIEW: (rng, s) => ({
    type: 'START_SCHEDULED_REVIEW',
    afterTaskId: anyTaskId(rng, s),
  }),
  CLEAR_SCHEDULED_REVIEW: () => ({ type: 'CLEAR_SCHEDULED_REVIEW' }),
  RECORD_CHECK_RESULTS: (rng, s) => ({
    type: 'RECORD_CHECK_RESULTS',
    taskId: anyTaskId(rng, s),
    results: [{ id: 'K1', status: 'pass' }],
  }),
  SET_SEAT_WAIT: () => ({
    type: 'SET_SEAT_WAIT',
    wait: { seat: 'build', resetAt: AT, tool: 'codex', kind: 'cli' },
  }),
  CLEAR_SEAT_WAIT: () => ({ type: 'CLEAR_SEAT_WAIT' }),
  DECIDE_FOR_ME: () => ({ type: 'DECIDE_FOR_ME' }),
  CORRECT_PLAN: () => ({ type: 'CORRECT_PLAN', comment: 'smaller steps' }),
  ENQUEUE_USER_MSG: (rng, s) => ({ type: 'ENQUEUE_USER_MSG', message: message(rng, s) }),
  MARK_INJECTING_NATIVE: (rng, s) => ({ type: 'MARK_INJECTING_NATIVE', id: messageId(rng, s) }),
  MARK_DELIVERED_NATIVE: (rng, s) => ({ type: 'MARK_DELIVERED_NATIVE', id: messageId(rng, s) }),
  MARK_NATIVE_DELIVERY_FAILED: (rng, s) => ({
    type: 'MARK_NATIVE_DELIVERY_FAILED',
    id: messageId(rng, s),
  }),
  MARK_POSSIBLE_DUPLICATE: (rng, s) => ({ type: 'MARK_POSSIBLE_DUPLICATE', id: messageId(rng, s) }),
  DRAIN_QUEUE: (rng) => ({
    type: 'DRAIN_QUEUE',
    ...(rng() < 0.5 && { destination: pick(rng, ['implementer', 'reviewer'] as const) }),
  }),
  CLEAR_QUEUE: () => ({ type: 'CLEAR_QUEUE' }),
  SET_PENDING_RECOVERY: (rng, s) => ({
    type: 'SET_PENDING_RECOVERY',
    issue: makeRecoveryIssue({ taskId: anyTaskId(rng, s) }),
  }),
  MARK_RECOVERY_APPLYING: (rng) => ({
    type: 'MARK_RECOVERY_APPLYING',
    action: pick(rng, RECOVERY_ACTIONS),
  }),
  RESOLVE_PENDING_RECOVERY: () => ({ type: 'RESOLVE_PENDING_RECOVERY' }),
  RESTART_ATTEMPT_ON_SEAT: (rng, s) => ({
    type: 'RESTART_ATTEMPT_ON_SEAT',
    taskId: anyTaskId(rng, s),
  }),
  RECORD_SEAT_SWITCH: () => ({
    type: 'RECORD_SEAT_SWITCH',
    seat: 'build',
    from: 'Codex CLI · gpt-5',
    to: 'OpenCode CLI · qwen',
    cause: 'runner-usage-limit',
    auto: true,
    configRevision: 'r1',
  }),
};

const ACTION_TYPES = Object.keys(BUILDERS).filter((type): type is StateAction['type'] =>
  Object.hasOwn(BUILDERS, type),
);

/** The steps of a brief's build come up more often, so sequences reach their corners. */
const WEIGHT: Partial<Record<StateAction['type'], number>> = {
  START_TASK: 4,
  RECORD_DISPATCH: 4,
  TASK_SENT: 3,
  VALIDATION_FAIL: 2,
  VALIDATION_PASS: 2,
  RESUME_TASK: 2,
  RESET_TASK: 3,
  REPLACE_TASK: 2,
  INSERT_TASKS: 2,
  SKIP_TASK: 2,
  INTERRUPT_STEP: 3,
  RESUME_STEP: 3,
  CONTINUE_STEP: 2,
  RESTART_ATTEMPT_ON_SEAT: 3,
  RESTORE_BRIEF_PARK: 2,
  RECORD_REJECT: 2,
  START_SCHEDULED_REVIEW: 2,
  CLEAR_SCHEDULED_REVIEW: 2,
  START_FIX_CYCLE: 2,
  BEGIN_IMPLEMENTATION: 2,
  CLOSE_RUN: 0.2,
};

function nextAction(rng: Rng, state: WorkflowState): StateAction {
  const open = ACTION_TYPES.filter(
    (type) =>
      canApplyAction(state.phase, type) &&
      (state.closed === undefined || type === 'CLOSE_RUN' || type === 'APPLY_UNDONE'),
  );
  const total = open.reduce((sum, type) => sum + (WEIGHT[type] ?? 1), 0);
  let left = rng() * total;
  const type =
    open.find((candidate) => {
      left -= WEIGHT[candidate] ?? 1;
      return left < 0;
    }) ?? pick(rng, open);
  return BUILDERS[type](rng, state);
}

function initialState(rng: Rng): WorkflowState {
  const tasks = briefs(
    rng,
    Array.from({ length: 1 + int(rng, 4) }, (_, i) => brand(`T00${i + 1}`)),
  ).map((task) => (rng() < 0.5 ? { ...task, status: pick(rng, STATUSES) } : task));
  const phase = pick(rng, PHASES);
  const first = tasks[0];
  return {
    ...createInitialState('feat', NOW),
    phase,
    tasks,
    currentTaskIndex: int(
      rng,
      phase === 'validating-task' || phase === 'escalating' ? tasks.length : tasks.length + 1,
    ),
    ...(first !== undefined &&
      rng() < 0.2 && { pendingScheduledReview: { afterTaskId: first.id } }),
    ...(phase === 'complete' && {
      reviewStatus: pick(rng, ['passed', 'failed'] as const),
      workspace: WORKSPACE,
    }),
  };
}

type Step =
  | { readonly kind: 'act'; readonly action: StateAction }
  | { readonly kind: 'end-pass' }
  | { readonly kind: 'start-pass'; readonly reviewNone: boolean };

interface Sequence {
  readonly initial: WorkflowState;
  readonly reviewNone: boolean;
  readonly steps: readonly Step[];
}

interface Failure {
  /** (a) the view's decision, (rest) the at-rest decision, (b) the saved dispatch, (stopped) the timing after a stop. */
  readonly property: 'a' | 'rest' | 'b' | 'stopped';
  readonly step: number;
  readonly after: string;
  readonly detail: string;
}

function isRefusal(err: unknown): boolean {
  return matches('state-invalid-action-for-phase')(err) || matches('state-run-closed')(err);
}

function advance(state: WorkflowState, action: StateAction): WorkflowState | null {
  try {
    return transition(state, action, { now: NOW });
  } catch (err) {
    if (isRefusal(err)) return null;
    throw err;
  }
}

function coverageSequence(
  initial: WorkflowState,
  actions: readonly (StateAction['type'] | StateAction)[],
): Sequence {
  const rng = () => 0.25;
  let state = initial;
  const steps = actions.map((entry): Step => {
    const action = typeof entry === 'string' ? BUILDERS[entry](rng, state) : entry;
    const next = advance(state, action);
    // The run skips a head the commit refuses: build the next action from the head before it.
    if (next !== null && WorkflowStateSchema.safeParse(next).success) state = next;
    return { kind: 'act', action };
  });
  return { initial, reviewNone: false, steps };
}

function coverageSequences(): Sequence[] {
  const idle = createInitialState('feat', NOW);
  const build: WorkflowState = {
    ...idle,
    phase: 'implementing',
    tasks: [makeTask(), makeTask({ id: 'T002' })],
  };
  const complete: WorkflowState = {
    ...idle,
    phase: 'complete',
    tasks: [makeTask({ status: 'done' })],
    currentTaskIndex: 1,
    reviewStatus: 'passed',
    completedAt: AT,
    workspace: WORKSPACE,
  };
  return [
    coverageSequence(idle, [
      'START',
      'SET_PLANNER_SESSION_ID',
      'SET_PLANNER_CONVERSATION',
      'DECIDE_FOR_ME',
      'CLEAR_PLANNER_CONVERSATION',
      'BEGIN_PLANNING',
      'ENQUEUE_USER_MSG',
      'MARK_INJECTING_NATIVE',
      'MARK_NATIVE_DELIVERY_FAILED',
      'MARK_INJECTING_NATIVE',
      'MARK_POSSIBLE_DUPLICATE',
      'MARK_DELIVERED_NATIVE',
      'PLAN_COMPILED',
      'PLAN_DONE',
      'CORRECT_PLAN',
      'RECORD_WORKSPACE',
      'BEGIN_IMPLEMENTATION',
    ]),
    coverageSequence(build, [
      'START_TASK',
      'COUNT_ATTEMPT',
      'RECORD_DISPATCH',
      'UPDATE_TASK_CODE',
      'INTERRUPT_STEP',
      'CONTINUE_STEP',
      'RESTORE_BRIEF_PARK',
      'RESUME_STEP',
      'START_TASK',
      'RECORD_DISPATCH',
      'ENQUEUE_USER_MSG',
      'DRAIN_QUEUE',
      'ENQUEUE_USER_MSG',
      'CLEAR_QUEUE',
      'TASK_SENT',
      'RESUME_TASK',
      'TASK_SENT',
      'RECORD_CHECK_RESULTS',
      'VALIDATION_FAIL',
      'RECORD_CONSULT',
      'RECORD_DECISIONS',
      'RECORD_CORRECTION',
      'SET_PENDING_RECOVERY',
      { type: 'MARK_RECOVERY_APPLYING', action: 'retry-same-worker' },
      'RESOLVE_PENDING_RECOVERY',
      'RESTART_ATTEMPT_ON_SEAT',
      'SET_SEAT_WAIT',
      'CLEAR_SEAT_WAIT',
      'RECORD_SEAT_SWITCH',
      'RESET_TASK',
      'REPLACE_TASK',
      'START_TASK',
      'TASK_SENT',
      'VALIDATION_PASS',
      { type: 'START_SCHEDULED_REVIEW', afterTaskId: brand('T001') },
      'RECORD_REVIEW',
      'CLEAR_SCHEDULED_REVIEW',
      'RECORD_REJECT',
      'RESUME_STEP',
      'SKIP_TASK',
      'INSERT_TASKS',
    ]),
    coverageSequence({ ...complete, reviewStatus: 'failed' }, [
      'REVIEW_CORRECTION',
      'RECORD_TRIAGE',
      'QUEUE_TRIAGE',
      'START_FIX_CYCLE',
      'ALL_DONE',
      { type: 'REVIEW_DONE', reviewStatus: 'failed' },
      'ACCEPT_AS_IS',
      'CLOSE_RUN',
    ]),
    coverageSequence(complete, [
      {
        type: 'RECORD_APPLY_INTEGRATED',
        integrated: [{ path: 'src/hello.ts', checkout: 'absent', workspace: null }],
      },
      { type: 'BIND_APPLY_INTEGRATED', candidate: { 'src/hello.ts': 'file:hello' } },
      'APPLY_REVIEW_START',
      'REVIEW_DONE',
      'APPLY_RECHECK_START',
      'RECORD_APPLY_RECHECK',
      'REVIEW_DONE',
      'APPLY_START',
      'APPLY_RESTORED',
      'APPLY_START',
      'APPLY_DONE',
      'APPLY_UNDONE',
    ]),
  ];
}

/** The start of a generated sequence: `run` draws its STEPS steps from the state it holds. */
function generate(
  rng: Rng,
  initial = initialState(rng),
  actions: readonly StateAction[] = [],
): Sequence {
  return {
    initial,
    reviewNone: rng() < 0.3,
    steps: actions.map((action): Step => ({ kind: 'act', action })),
  };
}

function drawStep(rng: Rng, state: WorkflowState, live: boolean): Step {
  if (live && rng() < 0.06) return { kind: 'end-pass' };
  if (!live && rng() < 0.35) return { kind: 'start-pass', reviewNone: rng() < 0.3 };
  return { kind: 'act', action: nextAction(rng, state) };
}

function generateStopped(rng: Rng): Sequence {
  const task = makeTask();
  const initial: WorkflowState = {
    ...createInitialState('feat', NOW),
    phase: 'implementing',
    tasks: [task],
  };
  return generate(rng, initial, [
    { type: 'START_TASK', taskId: task.id },
    { type: 'RECORD_DISPATCH', taskId: task.id },
    {
      type: 'INTERRUPT_STEP',
      step: { kind: 'brief', taskId: task.id, attempt: 0 },
      source: 'user',
      cut: 'mid-step',
    },
  ]);
}

function text(decision: MessageReader): string {
  return [
    decision.seat ?? 'no seat',
    ...(decision.taskId === undefined ? [] : [`on ${decision.taskId}`]),
    ...(decision.timing === undefined ? [] : [`· ${decision.timing}`]),
  ].join(' ');
}

/** `dispatchedTaskId` names the current brief, in progress, whose current revision was dispatched. */
function dispatchBroken(state: WorkflowState): string | null {
  const id = state.dispatchedTaskId;
  if (id === undefined) return null;
  const current = state.tasks[state.currentTaskIndex];
  if (current?.id !== id) {
    return `dispatchedTaskId ${id}, but the current brief is ${current?.id ?? 'none'}`;
  }
  if (current.status !== 'in_progress') {
    return `dispatchedTaskId ${id}, but ${id} is ${current.status}`;
  }
  const revision = current.revision ?? 1;
  if (state.lineages?.[current.parentId ?? current.id]?.dispatchedRevision[id] !== revision) {
    return `dispatchedTaskId ${id}, but revision ${revision} of ${id} has no dispatch`;
  }
  return null;
}

interface RunOptions {
  /** Draws STEPS steps after the sequence's own, each from the state the run holds. */
  readonly rng?: Rng;
  /** Collects the action types the run applied. */
  readonly applied?: Set<StateAction['type']>;
}

/** Runs the sequence: the first broken property, and the steps it took (no refused draw). */
function run(
  sequence: Sequence,
  ref: SessionRef,
  save: (next: WorkflowState) => WorkflowState,
  { rng, applied }: RunOptions = {},
): { readonly failure: Failure | null; readonly steps: readonly Step[] } {
  let reviewNone = sequence.reviewNone;
  const bus = createEventBus();
  // The run screen lays the saved state over the view when it opens the run.
  let view = settleRunView(EMPTY_RUN_VIEW, sequence.initial, reviewNone);
  bus.subscribe((event) => {
    view = reduceRunView(view, event);
  });
  const follow = () => {
    const tracker: RunTracker = {
      state: undefined,
      currentTask: undefined,
      result: undefined,
      bus,
      messageReader: null,
    };
    return followRunState({ ref, config: reviewNone ? NONE_CONFIG : END_CONFIG }, tracker);
  };
  let stopFollowing: (() => void) | undefined = follow();
  let state: WorkflowState;
  const compare = (property: 'a' | 'rest', step: number, after: string, held: MessageReader) => {
    if (
      held.timing === 'ends' &&
      (state.interruptedStep !== undefined ||
        state.awaitingContinue ||
        state.lastFailure !== undefined)
    ) {
      return { property: 'stopped' as const, step, after, detail: text(held) };
    }
    const expected = text(messageReader(state, reviewNone));
    return text(held) === expected
      ? null
      : { property, step, after, detail: `saved state: ${expected} | held: ${text(held)}` };
  };
  const take = (step: Step, index: number): Failure | 'refused' | null => {
    if (step.kind === 'end-pass') {
      stopFollowing?.();
      stopFollowing = undefined;
      return null;
    }
    if (step.kind === 'start-pass') {
      stopFollowing?.();
      reviewNone = step.reviewNone;
      stopFollowing = follow();
      state = save(state);
      return compare('a', index, 'pass start', view.messageReader);
    }
    const { action } = step;
    const before = state;
    const next = advance(state, action);
    if (next === null) return 'refused';
    try {
      state = save(next);
    } catch (err) {
      // Draws also try actions whose result cannot be saved, such as TASK_SENT after the last
      // brief. The commit parses the head: skip an action whose head it refuses.
      if (err instanceof z.ZodError) return 'refused';
      throw err;
    }
    applied?.add(action.type);
    const broken = dispatchBroken(state);
    if (broken !== null) {
      return { property: 'b', step: index, after: action.type, detail: broken };
    }
    const current = before.tasks[before.currentTaskIndex];
    if (
      action.type === 'RECORD_DISPATCH' &&
      current?.id === action.taskId &&
      current.status === 'in_progress' &&
      state.dispatchedTaskId !== action.taskId
    ) {
      return {
        property: 'b',
        step: index,
        after: action.type,
        detail: `the dispatch of the current brief ${action.taskId} is not recorded`,
      };
    }
    return stopFollowing === undefined
      ? compare('rest', index, action.type, settleRunView(view, state, reviewNone).messageReader)
      : compare('a', index, action.type, view.messageReader);
  };
  const steps = [...sequence.steps];
  try {
    state = save(sequence.initial);
    const start = compare('a', -1, 'run start', view.messageReader);
    if (start !== null) return { failure: start, steps };

    for (const [index, step] of sequence.steps.entries()) {
      const failure = take(step, index);
      if (failure !== null && failure !== 'refused') return { failure, steps };
    }
    for (let i = 0; rng !== undefined && i < STEPS; i++) {
      const step = drawStep(rng, state, stopFollowing !== undefined);
      const failure = take(step, steps.length);
      if (failure === 'refused') continue;
      steps.push(step);
      if (failure !== null) return { failure, steps };
    }
    return { failure: null, steps };
  } finally {
    stopFollowing?.();
  }
}

function sameFailure(a: Failure, b: Failure): boolean {
  return a.property === b.property && a.after === b.after;
}

/** Drops every step the failure does not need, one at a time, until none can go. */
function shrink(
  sequence: Sequence,
  failure: Failure,
  replay: (sequence: Sequence) => Failure | null,
): { sequence: Sequence; failure: Failure } {
  let best = { ...sequence, steps: sequence.steps.slice(0, failure.step + 1) };
  let bestFailure = replay(best) ?? failure;
  let progress = true;
  while (progress) {
    progress = false;
    for (let i = best.steps.length - 1; i >= 0; i--) {
      const candidate = { ...best, steps: best.steps.filter((_, j) => j !== i) };
      const found = replay(candidate);
      if (found !== null && sameFailure(found, bestFailure)) {
        best = { ...candidate, steps: candidate.steps.slice(0, found.step + 1) };
        bestFailure = found;
        progress = true;
      }
    }
  }
  return { sequence: best, failure: bestFailure };
}

function describeState(state: WorkflowState): string {
  const tasks = state.tasks
    .map(
      (task) =>
        `${task.id}:${task.status}${task.revision === undefined ? '' : `@r${task.revision}`}`,
    )
    .join(' ');
  return [
    `phase ${state.phase}`,
    `tasks [${tasks}]`,
    `currentTaskIndex ${state.currentTaskIndex}`,
    ...(state.pendingScheduledReview === undefined
      ? []
      : [`review due after ${state.pendingScheduledReview.afterTaskId}`]),
  ].join(', ');
}

/** A brief in an action's arguments reads as `id:status@revision`. */
function compactBrief(_key: string, value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (!('id' in value && 'status' in value && 'suggestedFiles' in value)) return value;
  const revision = 'revision' in value ? `@r${String(value.revision)}` : '';
  return `${String(value.id)}:${String(value.status)}${revision}`;
}

function describeStep(step: Step): string {
  if (step.kind === 'end-pass') return 'the pass ends (no run follows the state)';
  if (step.kind === 'start-pass') return `a pass starts (REVIEW None ${step.reviewNone})`;
  const { type, ...args } = step.action;
  return `${type} ${JSON.stringify(args, compactBrief)}`;
}

function counterexample(sequence: Sequence, failure: Failure): string {
  return [
    `property (${failure.property}) after ${failure.after}: ${failure.detail}`,
    `  start: ${describeState(sequence.initial)}, REVIEW None ${sequence.reviewNone}`,
    ...sequence.steps.map((step, i) => `  ${i + 1}. ${describeStep(step)}`),
  ].join('\n');
}

describe('who reads a message typed now', () => {
  it(`holds one decision in the saved state, the run view and at rest (seed ${SEED})`, () => {
    const ref = { projectDir: '/property', sessionId: 'message-reader' };
    let head: WorkflowState | null = null;
    const save = (next: WorkflowState) => {
      const result = commitWorkflowState({ ref, expected: head, next });
      if (result.kind !== 'committed') throw new Error(`Could not commit state: ${result.kind}`);
      head = result.state;
      stateFiles.set(workflowStatePath(ref), {
        state: result.state,
        revision: result.revision,
        digest: result.revision.rawSha256,
      });
      return result.state;
    };
    const rng = seeded(SEED);
    const applied = new Set<StateAction['type']>();
    const found = new Map<string, string>();
    const check = (sequence: Sequence, options?: RunOptions) => {
      const { failure, steps } = run(sequence, ref, save, options);
      if (failure === null) return;
      const key = `${failure.property} ${failure.after}`;
      if (found.has(key)) return;
      const shrunk = shrink(
        { ...sequence, steps },
        failure,
        (candidate) => run(candidate, ref, save).failure,
      );
      found.set(key, counterexample(shrunk.sequence, shrunk.failure));
    };
    try {
      for (const sequence of coverageSequences()) check(sequence, { applied });
      for (let n = 0; n <= SEQUENCES; n++) {
        check(n === SEQUENCES ? generateStopped(rng) : generate(rng), { rng });
      }
      const missing = ACTION_TYPES.filter((type) => !applied.has(type)).map(
        (type) => `Deterministic sequences did not apply ${type}`,
      );
      expect([...found.values(), ...missing]).toEqual([]);
    } finally {
      stateFiles.clear();
    }
  });

  it('reads at the next call after a stop and at the end of a call continued in place', () => {
    const task = makeTask();
    const initial: WorkflowState = {
      ...createInitialState('feat', NOW),
      phase: 'implementing',
      tasks: [task],
    };
    const start = { type: 'START_TASK', taskId: task.id } as const;
    const started = transition(initial, start, { now: NOW });
    const dispatched = transition(
      started,
      { type: 'RECORD_DISPATCH', taskId: task.id },
      { now: NOW },
    );
    const stopped = transition(
      dispatched,
      {
        type: 'INTERRUPT_STEP',
        step: { kind: 'brief', taskId: task.id, attempt: 0 },
        source: 'user',
        cut: 'mid-step',
      },
      { now: NOW },
    );
    expect(messageReader(stopped, false)).toEqual({
      seat: 'build',
      taskId: task.id,
      timing: 'starts',
    });
    const continued = transition(stopped, { type: 'CONTINUE_STEP' }, { now: NOW });
    expect(messageReader(continued, false)).toEqual({
      seat: 'build',
      taskId: task.id,
      timing: 'ends',
    });
    const restarted = transition(continued, start, { now: NOW });
    expect(restarted.dispatchedTaskId).toBeUndefined();
    expect(messageReader(restarted, false)).toEqual({
      seat: 'build',
      taskId: task.id,
      timing: 'starts',
    });
  });
});
