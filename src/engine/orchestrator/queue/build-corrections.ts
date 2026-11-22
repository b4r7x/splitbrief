import { seatSupportsImages } from '../../../core/runners/capabilities.js';
import type { Task, TaskId } from '../../../core/schemas/task.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { lineageIdOf } from '../../../core/state/task-insert.js';
import type { SessionRef } from '../../../core/types/session-ref.js';
import type { UserMessageInput } from '../../../core/types/user-input.js';
import type { EventBus } from '../../events/types.js';
import type { BundleApplyResult } from '../../implementers/file-bundle/contract.js';
import type { ImplementerOptions } from '../../implementers/types.js';
import { resolveSeatImageFact } from '../../providers/model/resolution.js';
import { resolveCallImages } from '../call-images.js';
import { persistApiApplyEvidence } from '../evidence/api-apply.js';
import { acknowledgeBuildImages, recordBriefCorrection } from '../state-ops/corrections.js';
import type { WorkflowContext, WorkflowPersistenceContext } from '../types.js';
import { commitQueueMessagesDrained, readQueueForPrompt } from './drain.js';
import { settleMidCallDeliveries } from './mid-call.js';
import { formatCallMessageInput, formatDrainedMessages, imagesFromMessages } from './prompt.js';

type BuildImageContext = Pick<WorkflowContext, 'config' | 'modelCache'>;
type BuildCorrectionContext = BuildImageContext & SessionRef & { bus: EventBus };

export function buildSeatSupportsImages(wctx: BuildImageContext): boolean {
  const runner = wctx.config.implementer;
  return seatSupportsImages({
    runner,
    detected: resolveSeatImageFact({ runner, role: 'implementer', cache: wctx.modelCache }),
  });
}

export function publishBuildImagesAsPaths(opts: {
  bus: EventBus;
  state: WorkflowState;
  taskId: TaskId;
  count: number;
}): void {
  if (opts.count === 0) return;
  opts.bus.publish({
    type: 'build_images_as_paths',
    ts: Date.now(),
    phase: opts.state.phase,
    taskId: opts.taskId,
    count: opts.count,
  });
}

type BuildCorrectionOptions = BuildCorrectionContext & {
  state: WorkflowState;
  taskId: TaskId;
};

/** The words sent into a cut brief attempt are a correction of that brief, read by its next call. */
export function recordSteerCorrection(
  opts: BuildCorrectionOptions & { message: UserMessageInput },
): WorkflowState {
  const { message } = opts;
  if (!message.text.trim() && message.images.length === 0) return opts.state;
  return recordBriefCorrection(opts, opts.state, opts.taskId, message, message.images);
}

export async function buildCorrectionInput(
  state: WorkflowState,
  task: Task,
  wctx: BuildCorrectionContext,
  onStateChange?: (state: WorkflowState) => void,
): Promise<Pick<ImplementerOptions, 'images' | 'continuation'>> {
  const lineageId = lineageIdOf(task);
  const lineage = state.lineages?.[lineageId];
  const corrections = lineage?.corrections ?? [];
  const carried = lineage?.correctionImages ?? [];
  const readsImages = carried.length > 0 && buildSeatSupportsImages(wctx);
  const { images, readable, notice } = await resolveCallImages({
    carried: [{ images: carried }],
    readsImages,
    projectDir: wctx.projectDir,
  });
  const entries = await Promise.all(
    corrections.map((text, index) => {
      const ids = lineage?.correctionImageIds?.[index];
      if (ids === undefined) return text;
      return formatCallMessageInput({
        text,
        images: readable.filter((image) => ids.includes(image.id)),
      });
    }),
  );
  if (notice !== undefined) entries.push(notice);
  if (lineage?.pendingBuildImageIds !== undefined && readable.length > 0) {
    const pending = new Set(lineage.pendingBuildImageIds);
    const delivered = new Set(readable.map(({ id }) => id).filter((id) => pending.has(id)));
    const receipt = acknowledgeBuildImages(wctx, state, lineageId, delivered);
    onStateChange?.(receipt.state);
    if (!readsImages) {
      publishBuildImagesAsPaths({
        bus: wctx.bus,
        state: receipt.state,
        taskId: task.id,
        count: receipt.count,
      });
    }
  }
  return {
    ...(images.length > 0 && { images }),
    ...(entries.length > 0 && { continuation: { steer: entries.join('\n\n') } }),
  };
}

export function absorbBuildCorrections(opts: BuildCorrectionOptions): {
  state: WorkflowState;
  count: number;
} {
  return absorbBuildCorrectionsById(opts);
}

export function absorbBuildCorrectionsById(
  opts: BuildCorrectionOptions & {
    ids?: readonly string[];
    via?: 'mid-call' | undefined;
  },
): { state: WorkflowState; count: number } {
  const read = readQueueForPrompt(opts);
  const drained = commitQueueMessagesDrained({
    ...opts,
    state: read.state,
    messages: read.messages,
    seat: 'build',
    taskId: opts.taskId,
  });
  if (drained.count === 0) return drained;

  const delivered = read.messages.filter((message) =>
    drained.state.messageQueue.some(
      (current) => current.id === message.id && current.deliveredTo?.implementer !== undefined,
    ),
  );
  const text = formatDrainedMessages(delivered, 'references').trim();
  const displayText = formatDrainedMessages(delivered, 'displayText').trim();
  const images = imagesFromMessages(delivered);
  const state = recordBriefCorrection(
    opts,
    drained.state,
    opts.taskId,
    { text, displayText },
    images,
    opts.via ?? 'queued',
  );
  return {
    state,
    count: drained.count,
  };
}

export async function runWithCorrectionPasses<
  T extends {
    success: boolean;
    applyResult?: BundleApplyResult | undefined;
  },
>(opts: {
  ref: SessionRef;
  first: () => Promise<T>;
  pass: () => Promise<T>;
  absorb: () => number;
  signal?: AbortSignal | undefined;
  application: {
    wctx: WorkflowPersistenceContext;
    state: () => WorkflowState;
    task: Task;
    workspacePath: string;
  };
}): Promise<T> {
  const execute = async (call: () => Promise<T>): Promise<T> => {
    const result = await call();
    if (result.applyResult !== undefined) {
      persistApiApplyEvidence({
        ...opts.application,
        state: opts.application.state(),
        result: result.applyResult,
      });
    }
    return result;
  };
  let result = await execute(opts.first);
  while (result.success && !opts.signal?.aborted) {
    await settleMidCallDeliveries(opts.ref);
    if (opts.signal?.aborted || opts.absorb() === 0) break;
    result = await execute(opts.pass);
  }
  return result;
}
