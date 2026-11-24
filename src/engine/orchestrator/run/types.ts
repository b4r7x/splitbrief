import type { MessageReader } from '../../../core/queue/state.js';
import type { Summary } from '../../../core/schemas/summary.js';
import type { Task } from '../../../core/schemas/task.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { SpecMetadata } from '../../../core/sessions/spec-files.js';
import type { SessionRef } from '../../../core/types/session-ref.js';
import type { ProcessLedger, ProcessScope } from '../../../lib/process/registry.js';
import type { PreparedConfig } from '../../runners/prepare-execution/prepared.js';
import type { RunIsolation } from '../isolation/types.js';
import type { PlanningPhaseResult } from '../planning/types.js';
import type { SummaryBase } from '../summary/build.js';
import type { WorkflowContext } from '../types.js';
import type { RunWorkflowOptions } from './init/options.js';

export type RunTasksAndReviewOptions = {
  wctx: WorkflowContext;
  state: WorkflowState;
  planning: PlanningPhaseResult;
  summaryBase: SummaryBase;
  setTrackedState: (s: WorkflowState) => void;
  setCurrentTask: (t: Pick<Task, 'suggestedFiles' | 'action'> | undefined) => void;
};

/** What the build and the review steps of one run read and never change. */
export type BuildReviewRun = Pick<
  RunTasksAndReviewOptions,
  'wctx' | 'summaryBase' | 'setTrackedState' | 'setCurrentTask'
> & { ref: SessionRef };

/**
 * The workflow state that the build and the review steps of one run pass on. Each step changes it
 * in place, so a stop or a close reads the state that the last step left.
 */
export type BuildReviewState = { state: WorkflowState };

/**
 * What one run reads and never changes: its options, its identity, and what it holds until its
 * teardown.
 */
export type ScopedRun = {
  opts: RunWorkflowOptions;
  processScope: ProcessScope;
  ref: SessionRef;
  config: PreparedConfig;
  feature: string;
  startTime: number;
  summaryBase: SummaryBase;
  metadata: SpecMetadata;
  isolation: RunIsolation;
  processLedger: ProcessLedger;
  releaseLiveness: () => Promise<void>;
};

/**
 * What the steps of one run share, changed in place: the shutdown handlers, the committed-state
 * follower, the queue handler and the isolation notices read or write it while the run awaits.
 */
export type RunTracker = {
  state: WorkflowState | undefined;
  currentTask: Pick<Task, 'suggestedFiles' | 'action'> | undefined;
  result: Summary | undefined;
  bus: WorkflowContext['bus'] | undefined;
  /** The decision `queue_reader` last carried on this run's bus; `null` before the first. */
  messageReader: MessageReader | null;
};
