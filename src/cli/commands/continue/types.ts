import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { WorkflowOpts } from '../../../core/types/config-options.js';
import type { ContinueActionOption } from '../../options/continue-action.js';
import type { prepareSeatSwitch } from './actions.js';

export type ContinueOpts = { projectDir: string } & WorkflowOpts & {
    action?: ContinueActionOption | undefined;
  };

/** What a continue step hands to the re-entry; a step that ended the command returns `undefined`. */
export type Resumed = {
  state: WorkflowState;
  seatSwitch?: ReturnType<typeof prepareSeatSwitch>;
};
