import type { EventBus } from '../../events/types.js';
import type { Phase } from '../../../core/schemas/enums.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { UserMessageInput } from '../../../core/types/user-input.js';
import type { RunningCall, SteeringPort } from '../../calls/steering.js';

export const MAX_QUEUE_SIZE = 50;

export type QueueHandlerContext = {
  projectDir: string;
  sessionId: string;
  getState: () => WorkflowState | undefined;
  setState: (s: WorkflowState) => void;
  bus: EventBus;
  steering?: SteeringPort;
};

export interface EnqueueUserMessageOptions {
  projectDir: string;
  sessionId: string;
  state: WorkflowState;
  message: UserMessageInput;
  phase: Phase;
  bus: EventBus;
  /** The run pass has REVIEW None: its final-review phase only rechecks the merged result. */
  reviewNone: boolean;
  enforcePhasePolicy?: boolean | undefined;
  /** The call running when the user sent the message: it reads the message mid-call when its seat does. */
  attached?: RunningCall | null | undefined;
}

export interface QueueStateMutationOptions {
  projectDir: string;
  sessionId: string;
  state: WorkflowState;
  bus: EventBus;
}
