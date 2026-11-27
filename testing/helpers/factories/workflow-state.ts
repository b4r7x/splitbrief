import type { RecoveryIssue } from '../../../src/core/schemas/recovery/schemas.js';
import type { Task } from '../../../src/core/schemas/task.js';
import type { WorkflowState } from '../../../src/core/schemas/workflow/state.js';
import { createInitialState, transition } from '../../../src/core/state/machine.js';

export function makeImplState(tasks: Task[], overrides?: Partial<WorkflowState>): WorkflowState {
  let state = createInitialState('feat');
  state = transition(state, { type: 'START' });
  state = { ...state, tasks };
  state = transition(state, { type: 'BEGIN_IMPLEMENTATION' });
  return { ...state, ...overrides };
}

/**
 * The state the engine saves at a halt, in the phase the halt was raised in. BUILD dispatched the
 * brief in progress that a halt names before the halt, and the halt keeps that dispatch.
 */
export function makeHaltedState(state: WorkflowState, issue: RecoveryIssue): WorkflowState {
  const brief = state.tasks.find((task) => task.id === issue.taskId);
  const saved =
    brief?.status === 'in_progress'
      ? transition(state, { type: 'RECORD_DISPATCH', taskId: brief.id })
      : state;
  return { ...saved, phase: issue.phase, pendingRecovery: issue };
}

export function makeImplStateWithMetadata(
  tasks: Task[],
  overrides?: Partial<WorkflowState>,
): WorkflowState {
  return makeImplState(tasks, {
    implementerTool: 'ollama',
    implementerModel: 'qwen2.5',
    plannerTool: 'claude-code',
    ...overrides,
  });
}

export function makeLegacyV3State(feature = 'legacy-feature'): WorkflowState {
  return {
    ...createInitialState(feature),
    stateVersion: 3,
    phase: 'reviewing-briefs',
    currentTaskIndex: 0,
    tasks: [],
    mode: 'standard',
    messageQueue: [],
  };
}

/** A saved state at one phase; the fields a display test reads and nothing else invented. */
export function makeWorkflowState(overrides: Partial<WorkflowState> = {}): WorkflowState {
  return { ...createInitialState('feat'), ...overrides };
}

/** The seats a started run saves in its state; a run that closes names them. */
export const RUN_CREW = { plannerTool: 'claude-code', implementerTool: 'codex' } as const;
