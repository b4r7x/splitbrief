import type { Attachment } from '../../../core/schemas/attachment.js';
import type { TaskId } from '../../../core/schemas/task.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import {
  lineageKeyFor,
  briefCorrections,
  legacyCorrectionDisplayText,
  withLineage,
} from '../../../core/state/lineage.js';
import { transition } from '../../../core/state/machine.js';
import type { SessionRef } from '../../../core/types/session-ref.js';
import type { UserMessageInput } from '../../../core/types/user-input.js';
import { imagesFromMessages, savedQueueBatchDisplayText } from '../queue/prompt.js';
import { mutateState } from './commit.js';
import { stateOpsError } from './errors.js';
import { rebaseOnPersistedWorkflowState, readStateHead } from './head.js';

type BriefCorrectionInput = string | Pick<UserMessageInput, 'text' | 'displayText'>;
type CorrectionDelivery = 'queued' | 'mid-call';

export function briefCorrectionDisplayTexts(state: WorkflowState, taskId: TaskId): string[] {
  const lineage = state.lineages?.[lineageKeyFor(state, taskId)];
  if (lineage?.corrections === undefined) return [];
  return lineage.corrections.map(
    (text, index) =>
      lineage.correctionDisplayTexts?.[index] ??
      savedQueueBatchDisplayText(text, state.messageQueue) ??
      legacyCorrectionDisplayText(text),
  );
}

export function recordBriefCorrection(
  ref: SessionRef,
  state: WorkflowState,
  taskId: TaskId,
  correction: BriefCorrectionInput,
  images: readonly Attachment[] = [],
  delivery?: CorrectionDelivery,
): WorkflowState {
  const current = rebaseOnPersistedWorkflowState(ref, state);
  const lineage = current.lineages?.[lineageKeyFor(current, taskId)];
  const text = typeof correction === 'string' ? correction : correction.text;
  const index = briefCorrections(current, taskId).indexOf(text);
  if (
    index !== -1 &&
    (delivery !== 'queued' || images.length === 0) &&
    images.every((image) => lineage?.correctionImageIds?.[index]?.includes(image.id))
  )
    return current;
  return mutateState({
    ref,
    state: current,
    operation: 'transition',
    options: undefined,
    rederivable: false,
    mergeQueue: false,
    derive: briefCorrectionStep(taskId, correction, images, delivery),
  });
}

/** Records a correction and its images on the brief's lineage once; the retried brief reads them. */
export function briefCorrectionStep(
  taskId: TaskId,
  correction: BriefCorrectionInput,
  images: readonly Attachment[],
  delivery?: CorrectionDelivery,
): (state: WorkflowState) => WorkflowState {
  const { text, displayText } =
    typeof correction === 'string' ? { text: correction, displayText: correction } : correction;
  return (base) => {
    const corrections = briefCorrections(base, taskId);
    const index = corrections.indexOf(text);
    const corrected =
      index === -1
        ? transition(base, { type: 'RECORD_CORRECTION', taskId, text, displayText })
        : base;
    if (images.length === 0) return corrected;
    const position = index === -1 ? corrections.length : index;
    return withLineage(corrected, lineageKeyFor(base, taskId), (lineage) => {
      const previous = lineage.correctionImageIds?.[position] ?? [];
      const ids = images.map(({ id }) => id);
      const pending =
        delivery === 'mid-call'
          ? []
          : ids.filter((id) => delivery === 'queued' || !previous.includes(id));
      return {
        ...lineage,
        correctionImages: imagesFromMessages([
          { images: lineage.correctionImages ?? [] },
          { images },
        ]),
        correctionImageIds: {
          ...lineage.correctionImageIds,
          [position]: [...new Set([...previous, ...ids])],
        },
        ...(pending.length > 0 && {
          pendingBuildImageIds: [...new Set([...(lineage.pendingBuildImageIds ?? []), ...pending])],
        }),
      };
    });
  };
}

export function acknowledgeBuildImages(
  ref: SessionRef,
  state: WorkflowState,
  lineageId: TaskId,
  delivered: ReadonlySet<string>,
): { state: WorkflowState; count: number } {
  const current = rebaseOnPersistedWorkflowState(ref, state, { keepUnsaved: true });
  const pending = current.lineages?.[lineageId]?.pendingBuildImageIds ?? [];
  const remaining = pending.filter((id) => !delivered.has(id));
  const count = pending.length - remaining.length;
  if (count === 0) return { state: current, count };
  return {
    state: mutateState({
      ref,
      state: current,
      operation: 'transition',
      options: { expectedRevision: current.stateRevision },
      rederivable: false,
      mergeQueue: false,
      derive: (base) =>
        withLineage(base, lineageId, ({ pendingBuildImageIds: _pending, ...lineage }) =>
          remaining.length === 0 ? lineage : { ...lineage, pendingBuildImageIds: remaining },
        ),
    }),
    count,
  };
}

export function recordResumeUserMessage(
  ref: SessionRef,
  message: Pick<
    NonNullable<WorkflowState['resumeUserMessages']>[number],
    'ts' | 'phase' | 'displayText'
  > & {
    text: string;
    answerIndex?: number;
  },
): void {
  if (message.text === message.displayText) return;
  const head = readStateHead(ref);
  if (head === null) {
    throw stateOpsError.invalidHead('Attached user text requires saved workflow state.');
  }
  const { text, answerIndex, ...identity } = message;
  const saved = answerIndex === undefined ? { ...identity, text } : { ...identity, answerIndex };
  mutateState({
    ref,
    state: head.state,
    operation: 'transition',
    options: { expectedRevision: head.state.stateRevision },
    rederivable: false,
    mergeQueue: false,
    derive: (state) => ({
      ...state,
      resumeUserMessages: [...(state.resumeUserMessages ?? []), saved],
    }),
  });
}

export function pruneResumeUserMessages(
  ref: SessionRef,
  messages: NonNullable<WorkflowState['resumeUserMessages']>,
): void {
  if (messages.length === 0) return;
  const head = readStateHead(ref);
  if (head === null)
    throw stateOpsError.invalidHead('Compacted user text requires saved workflow state.');
  mutateState({
    ref,
    state: head.state,
    operation: 'transition',
    options: { expectedRevision: head.state.stateRevision },
    rederivable: false,
    mergeQueue: false,
    derive: (state) => {
      const removals = messages.map((message) => JSON.stringify(message));
      return {
        ...state,
        resumeUserMessages: (state.resumeUserMessages ?? []).filter((message) => {
          const index = removals.indexOf(JSON.stringify(message));
          if (index === -1) return true;
          removals.splice(index, 1);
          return false;
        }),
      };
    },
  });
}
