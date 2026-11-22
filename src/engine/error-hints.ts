import chalk from 'chalk';
import { glyph } from '../lib/glyphs.js';
import { sanitizeTerminalDisplayText } from '../utils/display-text/sanitize.js';
import {
  hasRateLimitStatus,
  hasRetryAfter429,
  isUsageLimitDiagnostic,
} from './runners/seat-failure/usage-limit.js';

interface ErrorHint {
  message: string;
  hint: string;
}

const MODEL_ERROR = /model.*not.found|model_not_found|does not exist|couldn't find model/i;
const MISSING_FILE =
  /(?:\bfile(?:\s+(?:"[^"\n]+"|'[^'\n]+'|\S+))?|\.(?:json|yaml|yml|toml|js|ts|md|txt|lock)["']?)\s+(?:does not exist|not found)\b/i;

const ERROR_PATTERNS: Array<[RegExp | ((msg: string) => boolean), ErrorHint]> = [
  [
    (msg) => /ECONNREFUSED/.test(msg) && /:11434\b/.test(msg),
    { message: 'Ollama is not running', hint: 'Start it with: ollama serve' },
  ],
  [
    (msg) => /ECONNREFUSED/.test(msg) && /:1234\b/.test(msg),
    { message: 'LM Studio is not running', hint: 'Start it from the application.' },
  ],
  [
    MODEL_ERROR,
    {
      message: 'Model not available',
      hint: 'Check the model name of this seat, or pick another model.',
    },
  ],
  [
    /context.length.exceeded|context_length_exceeded/i,
    { message: 'Input too long for model', hint: 'Try a model with a larger context window.' },
  ],
  [
    (msg) =>
      /[Uu]nauthorized/.test(msg) ||
      /(?<!\b(?:entry|line|row|item|issue)\s+|#)\b401\b/i.test(msg) ||
      /\b(?:http(?:\/[\d.]+)?|status(?:\s+code)?|api error)\s*[:=]?\s*#401\b/i.test(msg),
    { message: 'Invalid API key', hint: 'Check your PROVIDER_API_KEY environment variable.' },
  ],
  [
    /access token could not be refreshed|log out and sign in again/i,
    {
      message: 'Runner session signed out or expired',
      hint: 'The provider reports this session/key as signed out or expired — check the credential for this runner',
    },
  ],
  [
    /please run \/login|oauth token has expired|oauth token revoked/i,
    {
      message: 'Runner session signed out or expired',
      hint: 'The provider reports this session/key as signed out or expired — check the credential for this runner',
    },
  ],
  [
    (msg) =>
      hasRateLimitStatus(msg) ||
      /too many requests|rate[._\s-]limit/i.test(msg) ||
      (hasRetryAfter429(msg) && isUsageLimitDiagnostic(msg)),
    {
      message: 'Rate limited by provider',
      hint: 'Wait for the limit to reset, switch the seat to another tool, or end the run.',
    },
  ],
  [/ENOTFOUND/, { message: 'Cannot reach host', hint: 'Check your network connection.' }],
  [/ECONNREFUSED/, { message: 'Cannot connect to provider', hint: 'Is the service running?' }],
];

export function getErrorHint(error: string): ErrorHint | undefined {
  for (const [matcher, hint] of ERROR_PATTERNS) {
    if (typeof matcher === 'function' ? matcher(error) : matcher.test(error)) {
      if (
        matcher === MODEL_ERROR &&
        MISSING_FILE.test(error) &&
        !/\bmodel_not_found\b/i.test(error)
      ) {
        return undefined;
      }
      return hint;
    }
  }
  return undefined;
}

function formatHint(hint: ErrorHint): string {
  return `${hint.message}\n  ${glyph('connectorHandoff')} ${hint.hint}`;
}

export function errorHintSummary(error: string): string {
  const lastLine = error.lastIndexOf('\n');
  if (lastLine === -1 || !error.startsWith('  ', lastLine + 1)) return error;
  const summary = error.slice(0, lastLine);
  return ERROR_PATTERNS.some(([, hint]) => summary === formatHint(hint)) ? summary : error;
}

export function formatErrorWithHint(error: string): string {
  const hint = getErrorHint(error);
  if (!hint) return error;
  const diagnostic = sanitizeTerminalDisplayText(error, { preserveLineBreaks: true })
    .replace(/\s+/g, ' ')
    .trim();
  return `${formatHint(hint)}\n  ${chalk.dim(diagnostic)}`;
}
