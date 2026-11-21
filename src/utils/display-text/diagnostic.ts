import { sanitizeTerminalDisplayText } from './sanitize.js';
import { ELLIPSIS, truncateByChars } from './truncate.js';

export const DEFAULT_TERMINAL_DIAGNOSTIC_MAX_CHARS = 4000;

export interface TerminalDiagnosticTextOptions {
  maxChars?: number | undefined;
  preserveLineBreaks?: boolean | undefined;
}

export function sanitizeTerminalDiagnosticText(
  text: string,
  opts: TerminalDiagnosticTextOptions = {},
): string {
  const sanitized = sanitizeTerminalDisplayText(text, {
    preserveLineBreaks: opts.preserveLineBreaks,
  });
  const maxChars = Math.floor(opts.maxChars ?? DEFAULT_TERMINAL_DIAGNOSTIC_MAX_CHARS);
  return Number.isNaN(maxChars) ? ELLIPSIS : truncateByChars(sanitized, maxChars);
}
