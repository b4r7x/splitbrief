import { error } from '../../utils/error.js';
import { toErrorMessage } from '../../utils/format/errors.js';
import { formatErrorWithHint } from '../error-hints.js';
import { parseUsageLimitReset } from '../runners/seat-failure/reset-time.js';
import { redactSecrets } from '../../utils/redact/secrets.js';
import { isRecord } from '../../utils/type-guards.js';

const FORMATTED_STREAM_ERRORS = {
  connectionRefused: 'stream-connection-refused',
  httpStatus: 'stream-http-status',
  apiError: 'stream-api-error',
  invalidPayload: 'stream-invalid-payload',
} as const;

export function formattedStreamErrorMessage(err: unknown): string | undefined {
  if (!(err instanceof Error) || !isRecord(err)) return undefined;
  if (!Object.values(FORMATTED_STREAM_ERRORS).some((kind) => err.kind === kind)) return undefined;
  return toErrorMessage(err, { preserveLineBreaks: true });
}

export const streamError = {
  connectionRefused: (provider: string, apiBase: string | undefined, cause?: unknown) => {
    const baseURL = apiBase ?? 'unknown endpoint';
    const raw = redactSecrets(
      `Cannot connect to ${provider} at ${baseURL}. ECONNREFUSED ${baseURL}`,
    );
    return error(
      FORMATTED_STREAM_ERRORS.connectionRefused,
      formatErrorWithHint(raw),
      {
        provider,
        apiBase: apiBase === undefined ? undefined : redactSecrets(apiBase),
      },
      cause,
    );
  },
  httpStatus: (provider: string, status: number, detail: string, cause?: unknown) => {
    const safeDetail = redactSecrets(detail);
    const raw = redactSecrets(`API error ${status} from ${provider}: ${safeDetail}`);
    return error(
      FORMATTED_STREAM_ERRORS.httpStatus,
      formatErrorWithHint(raw),
      { provider, status, detail: safeDetail },
      cause,
    );
  },
  apiError: (provider: string, detail: string, cause?: unknown) => {
    const safeDetail = redactSecrets(detail);
    const raw = redactSecrets(`API error from ${provider}: ${safeDetail}`);
    return error(
      FORMATTED_STREAM_ERRORS.apiError,
      formatErrorWithHint(raw),
      { provider, detail: safeDetail },
      cause,
    );
  },
  emptyResponse: (provider: string, cause?: unknown) =>
    error('stream-empty-response', `${provider} response stream was empty`, { provider }, cause),
  invalidPayload: (reason: string, cause?: unknown) => {
    const safeReason = redactSecrets(reason);
    return error(
      FORMATTED_STREAM_ERRORS.invalidPayload,
      formatErrorWithHint(safeReason),
      { reason: safeReason },
      cause,
    );
  },
} as const;

/**
 * The Retry-After a response carried, as the detail spells it: whole seconds
 * as "30s", an HTTP date as sent. OpenAI-compatible SDK errors expose the
 * response headers on the thrown error; appending the value to the diagnostic
 * lets the seat retry wait for it and the usage-limit recovery name the reset
 * moment. A value `parseUsageLimitReset` cannot read is dropped.
 */
export function retryAfterHeader(err: Record<string, unknown>): string | null {
  const headers = err.headers;
  const value =
    headers instanceof Headers
      ? headers.get('retry-after')
      : isRecord(headers)
        ? (headers['retry-after'] ?? headers['Retry-After'])
        : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const kept = /^\d+$/.test(trimmed) ? `${trimmed}s` : trimmed;
  return parseUsageLimitReset(`retry-after: ${kept}`) === null ? null : kept;
}

function hasConnectionRefusedInChain(err: Record<string, unknown>): boolean {
  const seen = new Set<unknown>();
  let node: unknown = err;
  while (isRecord(node) && !seen.has(node)) {
    if (node.code === 'ECONNREFUSED' || node.name === 'APIConnectionError') return true;
    seen.add(node);
    node = node.cause;
  }
  return false;
}

export function throwMappedError(
  err: unknown,
  endpoint?: { provider: string; apiBase?: string | undefined },
): never {
  if (!isRecord(err)) throw err;
  const provider = endpoint?.provider ?? 'provider';
  if (hasConnectionRefusedInChain(err)) {
    throw streamError.connectionRefused(provider, endpoint?.apiBase, err);
  }
  if (typeof err.status === 'number' && err.status >= 400) {
    const retryable = err.status === 408 || err.status === 429 || err.status >= 500;
    const retryAfter = retryable ? retryAfterHeader(err) : null;
    const detail =
      retryAfter === null
        ? toErrorMessage(err)
        : `${toErrorMessage(err)} (retry-after: ${retryAfter})`;
    throw streamError.httpStatus(provider, err.status, detail, err);
  }
  throw err;
}
