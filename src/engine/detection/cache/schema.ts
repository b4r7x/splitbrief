import { join } from 'node:path';
import { z } from 'zod';
import { MAX_CLI_CATALOG_READ_MODELS } from '../../../core/discovery/catalog-read-merge.js';
import type { DetectedModel } from '../../../core/discovery/detection/model.js';
import { SPLITBRIEF_DIR } from '../../../core/paths.js';
import type { CliToolId } from '../../../core/runners/cli-tool/types.js';
import { CliToolIdSchema } from '../../../core/schemas/enums.js';

export const CATALOG_CACHE_VERSION = 1;
export const CATALOG_CACHE_PATH = join(SPLITBRIEF_DIR, 'cli-catalogs.json');

export function hasSensitiveCacheValue(value: string): boolean {
  return (
    /(?:^|[^a-z0-9])(?:sk-|gsk_|rk_)/i.test(value) ||
    /(?:^|[^a-z0-9])(?:bearer|api[-_]?key|password|secret|token|sha(?:-?256)?)(?=$|[^a-z0-9])/i.test(
      value,
    ) ||
    /[a-f0-9]{64}/i.test(value)
  );
}

const CachedModelIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[\w.@:/+-]+$/)
  .refine(
    (value) => !hasSensitiveCacheValue(value),
    'Cached model ids must not include credential material or hashes',
  );

/**
 * Sanitized projection of a detected model. Remembered rows carry identity,
 * the tool's own display name and detail, sizing, ordering, the effort ladder
 * and its default and the modality flags, so a cold start can paint the picker
 * before the live refresh lands. The hidden flag is a public catalog value from
 * the tool's own listing, not credential or account material. Capability facts
 * ride along so a cold start drops the embedding rows a live refresh would
 * drop, and the image fact so doctor can describe a text-only model.
 */
export const CachedModelSchema = z
  .object({
    id: CachedModelIdSchema,
    displayName: z.string().min(1).max(256).optional(),
    detail: z.string().min(1).max(512).optional(),
    contextLength: z.number().int().positive().optional(),
    releaseDate: z.iso.date().optional(),
    nativeOrder: z.number().int().nonnegative().optional(),
    nativeDefault: z.boolean().optional(),
    nativeHidden: z.boolean().optional(),
    nativeReasoningEfforts: z.array(z.string().trim().min(1).max(64)).max(32).readonly().optional(),
    nativeDefaultReasoningEffort: z.string().trim().min(1).max(64).optional(),
    supportsToolCalls: z.boolean().optional(),
    supportsImages: z.boolean().optional(),
    outputModalities: z.array(z.string().min(1).max(32)).max(8).readonly().optional(),
    capabilities: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
  })
  .strict()
  .refine(
    (model) =>
      !Object.values(model)
        .flat()
        .some((value) => typeof value === 'string' && hasSensitiveCacheValue(value)),
  );

export type CachedModel = z.infer<typeof CachedModelSchema>;

export const CachedCliCatalogSchema = z
  .object({
    tool: CliToolIdSchema,
    models: z
      .array(CachedModelSchema)
      .max(MAX_CLI_CATALOG_READ_MODELS * 2)
      .readonly(),
    missingOnce: z
      .array(CachedModelIdSchema)
      .max(MAX_CLI_CATALOG_READ_MODELS)
      .readonly()
      .optional(),
    /** Absent on lists read without naming the project. */
    namesProject: z.literal(true).optional(),
    probedAt: z.number().int().nonnegative(),
  })
  .strict();

/** Remembered model catalog for one configured CLI runner. */
export interface RememberedCliCatalog {
  readonly tool: CliToolId;
  readonly models: readonly DetectedModel[];
  readonly missingOnce?: readonly string[] | undefined;
  /** The read named the project, so the list carries the providers the project's own config sets up. */
  readonly namesProject?: boolean | undefined;
  readonly probedAt: number;
}

export const CatalogCacheSchema = z
  .object({
    version: z.literal(CATALOG_CACHE_VERSION),
    catalogs: z.array(CachedCliCatalogSchema).max(CliToolIdSchema.options.length),
  })
  .strict();

export type CatalogCache = z.infer<typeof CatalogCacheSchema>;
