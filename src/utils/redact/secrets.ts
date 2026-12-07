import { replaceAssignedSecret, ASSIGNED_SECRET_PATTERN } from './assignment.js';
import { KEY_PATTERNS } from './key-patterns.js';

export const DEFAULT_REDACTION_MARKER = '***REDACTED***';

export interface RedactSecretsOptions {
  marker?: string | undefined;
  /** A transcript wraps each logical line after publication. */
  logicalLineAssignments?: boolean;
  /** Coordinates in the current text after all preceding replacements. */
  onReplacement?: (start: number, removed: number, inserted: number) => void;
}

export interface RedactSecretsResult {
  text: string;
  redacted: boolean;
}

export function redactSecretsWithMetadata(
  msg: string,
  opts: RedactSecretsOptions = {},
): RedactSecretsResult {
  const marker = opts.marker ?? DEFAULT_REDACTION_MARKER;
  let result = msg;
  let redacted = false;
  const previouslyRedactedValues = new Set<string>();
  let shift = 0;
  function replaceAt(offset: number, match: string, replaced: string): string {
    if (opts.onReplacement !== undefined && match !== replaced) {
      opts.onReplacement(offset + shift, match.length, replaced.length);
      shift += replaced.length - match.length;
    }
    return replaced;
  }
  for (const { pattern, replacement } of KEY_PATTERNS) {
    shift = 0;
    const replacementValue = replacement(marker);
    result = result.replace(pattern, (...args) => {
      redacted = true;
      const replacedValue =
        typeof replacementValue === 'string'
          ? replacementValue
          : replacementValue(args[0], ...args.slice(1));
      previouslyRedactedValues.add(replacedValue);
      return replaceAt(args[args.length - 2], args[0], replacedValue);
    });
  }
  shift = 0;
  const assignedSecretReplacement = replaceAssignedSecret(marker, previouslyRedactedValues);
  function maskAssignments(source: string, start: number): string {
    return source.replace(ASSIGNED_SECRET_PATTERN, (match, prefix, value, offset) => {
      const replacement = assignedSecretReplacement(match, prefix, value, offset, source);
      if (replacement !== match) redacted = true;
      return replaceAt(start + offset, match, replacement);
    });
  }
  result = maskAssignments(result, 0);
  // A later line is not trailing prose for a password on this line. Key blocks
  // and cross-line assignments have already been masked with their full context.
  if (opts.logicalLineAssignments && result.includes('\n')) {
    shift = 0;
    result = result.replace(/[^\n]+/g, maskAssignments);
  }
  return { text: result, redacted };
}

export function redactSecrets(msg: string): string {
  return redactSecretsWithMetadata(msg).text;
}
