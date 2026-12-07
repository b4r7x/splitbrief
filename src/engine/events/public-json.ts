import { isRecord } from '../../utils/type-guards.js';
import { carryPublications } from '../../utils/display-text/publication.js';
import { z } from 'zod';
import type { FallbackBlock } from '../../core/crew/fallback.js';
import { formatFallbackRecoveryDetail } from '../../core/recovery/fallback-detail.js';
import {
  SeatSwapOfferCandidateSchema,
  type SeatSwapOfferCandidate,
  type SwitchSeatOffer,
  SwitchSeatOfferSchema,
} from '../../core/schemas/recovery/schemas.js';
import { publicSessionReference } from '../../core/sessions/public-reference.js';
import { TaskIdSchema } from '../../core/schemas/task.js';
import { ClarificationQuestionSchema } from '../../core/schemas/question.js';
import {
  RecoveryActionSchema,
  RecoveryReasonSchema,
  RecoveryStatusSchema,
  REVIEW_STATUSES,
} from '../../core/schemas/enums.js';
import { RedCheckSchema } from '../../core/schemas/workflow/review-record.js';
import { boundConsumerPayload, type CallConsumerContext } from '../../core/payload-bounds.js';
import { EngineEventSchema } from './schema.js';
import { boundEngineEventForConsumer } from './bound.js';

const PublicSeatSwapCandidateSchema = SeatSwapOfferCandidateSchema.omit({ readinessState: true });

export const HeadlessJsonRecordSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('input_required'),
    sessionId: z.string(),
    call: z.enum(['research', 'spec', 'plan', 'tasks']),
    message: z.string(),
    questions: z.array(ClarificationQuestionSchema),
    resumeCommand: z.string(),
  }),
  z.strictObject({
    type: z.literal('event'),
    data: EngineEventSchema,
  }),
  z.strictObject({
    type: z.literal('readiness_report'),
    sessionId: z.string().optional(),
    report: z.unknown(),
  }),
  z.strictObject({
    type: z.literal('session'),
    sessionId: z.string(),
  }),
  z.strictObject({
    type: z.literal('result'),
    sessionId: z.string(),
    outcome: z.enum(['success', 'error', 'stopped']),
    exitCode: z.number().int().nonnegative(),
    status: z
      .discriminatedUnion('kind', [
        z.strictObject({ kind: z.enum(['running', 'open']) }),
        z.strictObject({
          kind: z.literal('ready-to-apply'),
          override: z.boolean(),
          acceptedBy: z.literal('user').optional(),
        }),
        z.strictObject({
          kind: z.literal('closed'),
          as: z.enum(['complete', 'ended', 'applied', 'undone', 'discarded']),
          acceptedBy: z.literal('user').optional(),
        }),
      ])
      .optional(),
    reviewStatus: z.enum(REVIEW_STATUSES).optional(),
  }),
  z.strictObject({
    type: z.literal('recovery_required'),
    sessionId: z.string(),
    halt: z.enum(['needs-you', 'seat-down']),
    reason: RecoveryReasonSchema,
    status: RecoveryStatusSchema.optional(),
    message: z.string(),
    taskId: TaskIdSchema.optional(),
    files: z.array(z.string()).optional(),
    affectedTaskIds: z.array(TaskIdSchema).optional(),
    availableActions: z.array(RecoveryActionSchema),
    recommendedAction: RecoveryActionSchema,
    resumeCommand: z.string(),
    switchSeat: SwitchSeatOfferSchema.pick({ seat: true })
      .extend({ candidates: z.array(PublicSeatSwapCandidateSchema).min(1) })
      .optional(),
    recommendedTool: PublicSeatSwapCandidateSchema.optional(),
    /** A seat-down halt's finer cause, tool words, request id, reset and declared fallback. */
    cause: z.string().optional(),
    providerMessage: z.string().optional(),
    requestId: z.string().optional(),
    resetAt: z.string().optional(),
    fallback: z.string().optional(),
    /** The consulted seat's question that nobody answered. */
    question: z.string().optional(),
    /** The consulted seat's reason why the brief cannot be done. */
    cannot: z.string().optional(),
  }),
  z.strictObject({
    type: z.literal('ready_to_apply'),
    sessionId: z.string(),
    /**
     * The run was accepted as is after a failed review; Apply confirms its red checks and open
     * findings.
     */
    override: z.boolean(),
    applyCommand: z.string(),
    discardCommand: z.string(),
  }),
  z.strictObject({
    type: z.literal('final_review_failed'),
    sessionId: z.string(),
    blocking: z.number().int().nonnegative(),
    /**
     * Who accepted the failed review as is, with their note and the red checks the accept left
     * red; the verdict stays failed.
     */
    accepted: z
      .strictObject({
        by: z.enum(['planner', 'user']),
        note: z.string().optional(),
        redChecks: z.array(RedCheckSchema).optional(),
      })
      .optional(),
  }),
  z.strictObject({
    type: z.literal('final_review_incomplete'),
    sessionId: z.string(),
  }),
  z.strictObject({
    type: z.literal('warning'),
    sessionId: z.string().optional(),
    message: z.string(),
  }),
  z.strictObject({
    type: z.literal('error'),
    message: z.string(),
  }),
]);

export type HeadlessJsonRecord = z.infer<typeof HeadlessJsonRecordSchema>;

interface BoundHeadlessJsonRecordOptions {
  context?: CallConsumerContext | undefined;
}

export function boundHeadlessJsonRecord(
  record: HeadlessJsonRecord,
  opts: BoundHeadlessJsonRecordOptions = {},
): HeadlessJsonRecord {
  const publicRecord = carryPublications(
    record,
    withPublicRecovery(withPublicSessionReference(record)),
  );
  if (record.type === 'event' && publicRecord.type === 'event')
    carryPublications(record.data, publicRecord.data);
  const bounded = boundRecord(publicRecord, opts);
  // A halt that names thousands of files still tells a script how to carry the run on.
  if (bounded.type === 'warning' && publicRecord.type === 'recovery_required') {
    const { files, ...withoutFiles } = publicRecord;
    if (files?.length) return boundRecord(carryPublications(publicRecord, withoutFiles), opts);
  }
  return bounded;
}

function publicCandidate({ readinessState: _, ...candidate }: SeatSwapOfferCandidate) {
  return candidate;
}

function publicSwitchSeat<T extends Pick<SwitchSeatOffer, 'candidates'>>(offer: T): T {
  return { ...offer, candidates: offer.candidates.map(publicCandidate) };
}

function publicFallbackBlock(state: FallbackBlock): string {
  if (state === 'unavailable' || state === 'unchecked') return 'not installed';
  return state === 'route-sign-in' ? 'needs sign-in' : state;
}

function withPublicRecovery(record: HeadlessJsonRecord): HeadlessJsonRecord {
  if (record.type === 'recovery_required') {
    const { switchSeat, recommendedTool } = record;
    return {
      ...record,
      ...(switchSeat !== undefined && { switchSeat: publicSwitchSeat(switchSeat) }),
      ...(recommendedTool !== undefined && { recommendedTool: publicCandidate(recommendedTool) }),
    };
  }
  if (record.type !== 'event' || record.data.type !== 'recovery_prompted') return record;
  const { data } = record;
  const { issue } = data;
  if (issue === undefined) return record;
  const { switchSeat } = issue;
  return {
    ...record,
    data: {
      ...data,
      issue: {
        ...issue,
        details: issue.details.map((detail) =>
          formatFallbackRecoveryDetail(
            detail,
            (block) => `automatic switch unavailable (${publicFallbackBlock(block)})`,
          ),
        ),
        ...(switchSeat !== undefined && { switchSeat: publicSwitchSeat(switchSeat) }),
      },
    },
  };
}

function publicResumeCommand(command: string): string {
  return command.replace(
    /^(splitbrief continue )([A-Za-z0-9._-]+)(?=[ ,]|$)/,
    (_match, prefix: string, sessionId: string) => prefix + publicSessionReference(sessionId),
  );
}

function withPublicSessionReference(record: HeadlessJsonRecord): HeadlessJsonRecord {
  if (
    record.type === 'event' &&
    record.data.type === 'recovery_prompted' &&
    typeof record.data.resumeCommand === 'string'
  ) {
    const { data } = record;
    const resumeCommand = publicResumeCommand(data.resumeCommand).replace(
      /^(splitbrief continue [\w.:-]+)(?:, then choose | --reviewer <tool> ).*$/,
      '$1',
    );
    return { ...record, data: { ...data, resumeCommand } };
  }
  if (!('sessionId' in record) || record.sessionId === undefined) return record;
  const sessionId = publicSessionReference(record.sessionId);
  switch (record.type) {
    case 'input_required':
    case 'recovery_required':
      return { ...record, sessionId, resumeCommand: publicResumeCommand(record.resumeCommand) };
    case 'ready_to_apply':
      return {
        ...record,
        sessionId,
        applyCommand: publicResumeCommand(record.applyCommand),
        discardCommand: publicResumeCommand(record.discardCommand),
      };
    default:
      return { ...record, sessionId };
  }
}

function boundRecord(
  record: HeadlessJsonRecord,
  opts: BoundHeadlessJsonRecordOptions,
): HeadlessJsonRecord {
  const context = opts.context ?? 'stdout-json';
  const boundedRecord =
    record.type === 'event'
      ? { type: 'event' as const, data: boundEngineEventForConsumer(record.data, context) }
      : record;

  const boundedPayload = boundConsumerPayload({ context, payload: boundedRecord });
  if (boundedPayload.oversized) {
    return omissionWarning(
      record,
      context,
      `Omitted oversized ${record.type} record exceeding ${boundedPayload.maxBytes} bytes`,
    );
  }

  const parsed = HeadlessJsonRecordSchema.safeParse(boundedPayload.payload);
  if (parsed.success && isRecord(boundedPayload.payload)) {
    if (parsed.data.type === 'event' && isRecord(boundedPayload.payload.data))
      carryPublications(boundedPayload.payload.data, parsed.data.data);
    return carryPublications(boundedPayload.payload, parsed.data);
  }

  return omissionWarning(record, context, `Omitted invalid ${record.type} record`);
}

function omissionWarning(
  record: HeadlessJsonRecord,
  context: CallConsumerContext,
  message: string,
): HeadlessJsonRecord {
  if (record.type === 'readiness_report' || record.type === 'session') {
    const { payload } = boundConsumerPayload({ context, payload: record.sessionId });
    if (typeof payload === 'string') return { type: 'warning', message, sessionId: payload };
  }
  return { type: 'warning', message };
}

export function writeHeadlessJsonRecord(
  record: HeadlessJsonRecord,
  out: NodeJS.WritableStream = process.stdout,
  opts: BoundHeadlessJsonRecordOptions = {},
  complete?: (error?: Error | null) => void,
): void {
  out.write(JSON.stringify(boundHeadlessJsonRecord(record, opts)) + '\n', complete);
}
