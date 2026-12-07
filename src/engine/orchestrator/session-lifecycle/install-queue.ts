import type { Config } from '../../../core/schemas/config.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { EventBus } from '../../events/types.js';
import { createQueueHandler } from '../queue/submit.js';
import { createClearQueueHandler } from '../queue/clear.js';
import { createWriteSequencer } from '../../../utils/serial-executor.js';
import type { Planner } from '../../planners/types.js';
import type { WorkflowContext, WorkflowSinks } from '../types.js';
import type { SteeringPort } from '../../calls/steering.js';
import { runInProcessScope, type ProcessScope } from '../../../lib/process/registry.js';

export type InstallQueueHandlerOpts = Pick<WorkflowContext, 'modelCache' | 'continueMode'> & {
  processScope: ProcessScope;
  projectDir: string;
  workspaceDir?: string | undefined;
  sessionId: string;
  sinks: WorkflowSinks;
  getTrackedState: () => WorkflowState | undefined;
  setTrackedState: (s: WorkflowState) => void;
  bus: EventBus;
  config: Config;
  planner: Planner;
  steering: SteeringPort;
  signal?: AbortSignal | undefined;
  onPlanningHalted: (err: Error) => void;
};

export function installQueueHandler(opts: InstallQueueHandlerOpts): void {
  const serialize = createWriteSequencer();
  const submit = createQueueHandler({
    continueMode: opts.continueMode,
    projectDir: opts.projectDir,
    workspaceDir: opts.workspaceDir,
    sessionId: opts.sessionId,
    getState: opts.getTrackedState,
    setState: opts.setTrackedState,
    bus: opts.bus,
    config: opts.config,
    modelCache: opts.modelCache,
    planner: opts.planner,
    serialize,
    steering: opts.steering,
    onPlanningHalted: opts.onPlanningHalted,
    ...(opts.signal !== undefined && { signal: opts.signal }),
  });
  // The composer calls this outside the run, so a planner turn the message starts is put in the
  // run's scope here; a stop then ends it with the run.
  opts.sinks.setQueueHandler((message, phase) =>
    runInProcessScope(opts.processScope, () => submit(message, phase)),
  );
  opts.sinks.setClearQueueHandler?.(
    createClearQueueHandler({
      projectDir: opts.projectDir,
      sessionId: opts.sessionId,
      getState: opts.getTrackedState,
      setState: opts.setTrackedState,
      bus: opts.bus,
      serialize,
    }),
  );
}
