import {
  oneLineDisplayText,
  sanitizeTerminalDisplayText,
} from '../../utils/display-text/sanitize.js';
import { truncateTerminalDisplayText } from '../../utils/display-text/truncate.js';
import { recoveryFactString } from '../schemas/recovery/facts.js';
import type { RecoveryIssue } from '../schemas/recovery/schemas.js';
import { formatResetAt, stripRecoveryResetClause } from './reset-clock.js';

const REPORTED = ' reported: ';

/** The tool's own words, attributed to the tool, as the panel and the transcript row quote them. */
export function toolReported(tool: string, words: string): string {
  return `${tool}${REPORTED}${words}`;
}

/** The tool's words with the request id the caller parsed out of them. */
export function withRequestId(words: string, requestId: string | undefined): string {
  return requestId === undefined ? words : `${words} (request_id: ${requestId})`;
}

function isAccountHalt(issue: RecoveryIssue): boolean {
  return issue.reason === 'runner-unauthenticated' || issue.reason === 'runner-usage-limit';
}

/** The attributed first detail of a seat-down halt, split where the tool's words start. */
function seatDownQuote(issue: RecoveryIssue): { tool: string; words: string } | undefined {
  const detail = issue.details[0];
  const at = detail?.indexOf(REPORTED) ?? -1;
  if (detail === undefined || at === -1) return undefined;
  return { tool: detail.slice(0, at), words: detail.slice(at + REPORTED.length) };
}

/**
 * The tool's own words of a halt: the saved provider message, else the words an older seat-down
 * halt quotes in its attributed detail.
 */
export function reportedProviderMessage(issue: RecoveryIssue): string | undefined {
  const saved = issue.facts?.providerMessage;
  if (typeof saved === 'string' && saved.trim() !== '') return saved;
  return isAccountHalt(issue) ? seatDownQuote(issue)?.words : undefined;
}

/** The first nonblank line of the tool's diagnostic, fitted to one line of the halt. */
export function reportedDetail(issue: RecoveryIssue, width: number): string | undefined {
  if (!isAccountHalt(issue)) return undefined;
  const quote = seatDownQuote(issue);
  const words = reportedProviderMessage(issue) ?? issue.details[0];
  if (words === undefined) return undefined;
  const first = sanitizeTerminalDisplayText(words, { preserveLineBreaks: true }).match(
    /\S[^\n]*/u,
  )?.[0];
  if (first === undefined) return undefined;
  const line = formatResetAt(issue.resetAt) === undefined ? first : stripRecoveryResetClause(first);
  const requestId = recoveryFactString(issue.facts, 'requestId');
  const attributed = quote === undefined ? line : toolReported(quote.tool, line);
  const detail =
    requestId === undefined || line.includes(`(request_id: ${requestId})`)
      ? attributed
      : withRequestId(attributed, requestId);
  return truncateTerminalDisplayText(oneLineDisplayText(detail), width);
}
