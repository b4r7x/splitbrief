import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { uniqueSorted } from '../../../utils/collections.js';
import { persistApprovalEvidence, persistRejectionEvidence } from '../evidence/decisions.js';
import { gateAction } from './gate-action.js';
import type { GateDecision, GateActionInput } from './types.js';

export type GateChangedFilesInput = Omit<
  GateActionInput,
  'actionDescription' | 'targetPath' | 'phase'
> & {
  state: WorkflowState;
  changedFiles: string[];
  /** A stopped run asks about no further file. */
  signal?: AbortSignal | undefined;
};

export type GateChangedFilesDenial = Pick<GateDecision, 'reason' | 'actionDescription'> & {
  deniedFiles: string[];
};

export type GateChangedFilesDecision = { changedFiles: string[] } & (
  | { allow: true }
  | { allow: false; cancelled: true; reason?: string; denial?: GateChangedFilesDenial }
  | ({ allow: false; cancelled?: undefined } & GateChangedFilesDenial)
);

/** Each file is gated on its own: a denial removes that file, never the files around it. */
export async function gateChangedFiles(
  input: GateChangedFilesInput,
): Promise<GateChangedFilesDecision> {
  const { state, taskId } = input;
  const changedFiles = uniqueSorted(input.changedFiles);
  let denial: GateChangedFilesDenial | undefined;
  for (const file of changedFiles) {
    if (input.signal?.aborted) break;
    const actionDescription = `write ${file}`;
    const decision = await gateAction({
      ...input,
      phase: state.phase,
      actionDescription,
      targetPath: file,
    });
    if (decision.cancelled) {
      return {
        allow: false,
        cancelled: true,
        changedFiles,
        ...(decision.reason !== undefined && { reason: decision.reason }),
        ...(denial !== undefined && { denial }),
      };
    }
    if (decision.allow) {
      persistApprovalEvidence({ wctx: input, state, decision, taskId });
      continue;
    }
    const { tier, actionClass, reason } = decision;
    if (tier && tier !== 'auto' && actionClass) {
      persistRejectionEvidence({
        wctx: input,
        state,
        tier,
        actionClass,
        actionDescription,
        reason: reason ?? 'denied',
        taskId,
      });
    }
    denial ??= { actionDescription, ...(reason !== undefined && { reason }), deniedFiles: [] };
    denial.deniedFiles.push(file);
  }

  if (denial !== undefined) return { ...denial, allow: false, changedFiles };
  return { allow: true, changedFiles };
}
