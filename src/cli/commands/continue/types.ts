import type { CrewSeatId } from '../../../core/crew/identity.js';
import type { SeatRunnerValue } from '../../../core/config/load/record-seat.js';
import type { SeatSwapCandidate } from '../../../core/schemas/recovery/schemas.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { WorkflowOpts } from '../../../core/types/config-options.js';
import type { ContinueActionOption } from '../../options/continue-action.js';

export type ContinueOpts = { projectDir: string } & WorkflowOpts & {
    action?: ContinueActionOption | undefined;
  };

export type SwitchedSeat = Readonly<{
  seat: CrewSeatId;
  profile?: string | undefined;
  candidate: SeatSwapCandidate;
  runner: SeatRunnerValue;
}>;

/** What a continue step hands to the re-entry; a step that ended the command returns `undefined`. */
export type Resumed = { state: WorkflowState; seatSwitch?: SwitchedSeat };
